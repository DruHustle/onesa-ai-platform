"""Model-matrix benchmark harness: matrix rules, serve arguments, metrics and a
network-free run of the real-backend path through the unchanged frozen evaluator."""

import asyncio
import copy
import csv
import hashlib
import importlib.util
import json
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from app.config import Settings

ROOT = Path(__file__).resolve().parents[2]
HARNESS = ROOT / "scripts/benchmarks/model_matrix"


def load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


@pytest.fixture(scope="module")
def matrix():
    return load("bench_matrix_under_test", HARNESS / "matrix.py")


@pytest.fixture(scope="module")
def runner():
    return load("bench_runner_under_test", HARNESS / "run_benchmark.py")


def test_matrix_pins_six_to_eight_models_with_licence_and_access_notes(matrix):
    data = matrix.load()
    assert data["status"] == "PLAN_ONLY_NO_RESULTS"
    assert 6 <= len(data["models"]) <= 8
    lock = json.loads(matrix.LOCK.read_text())["repositories"]
    for entry in matrix.stage_plan(data):
        assert f"{entry['repo']}@{entry['revision']}" in lock
    for row in data["models"]:
        assert len(row["variants"]) == 2
        if row["access"]["gated"]:
            assert "ACCESS REQUEST NEEDED" in row["access"]["note"]
    assert {job["gpus"] for job in matrix.jobs(data)} == {1, 2}


def test_matrix_rejects_unpinned_revisions_and_payload_overrides(matrix):
    data = matrix.load()
    for change, message in [
        (lambda d: d["models"][0].update(revision="main"), "revision is not a sha"),
        (
            lambda d: d["models"][0].update(request_overrides={"temperature": 0}),
            "may not replace",
        ),
        (lambda d: d.update(status="RESULTS"), "must not claim results"),
        (lambda d: d["models"][0]["variants"][0].update(tensor_parallel=4), "1 or 2"),
    ]:
        broken = copy.deepcopy(data)
        change(broken)
        with pytest.raises(matrix.MatrixError, match=message):
            matrix.validate(broken)


def test_serve_arguments_pin_revisions_and_keep_the_key_out_of_argv(matrix):
    data = matrix.load()
    for job in matrix.jobs(data):
        args = matrix.serve_args(data, job["model"], job["variant"], 23456)
        repo, revision = matrix.weights(data, job["model"], job["variant"])
        assert args[0] == repo
        assert args[args.index("--revision") + 1] == revision
        assert args[args.index("--tokenizer-revision") + 1] == revision
        assert args[args.index("--host") + 1] == "127.0.0.1"
        assert args[args.index("--tensor-parallel-size") + 1] == str(job["gpus"])
        assert not any("api-key" in arg for arg in args)
    teuken = matrix.serve_args(data, "teuken-7b-instruct-commercial-v0.4", "fp8", 1, Path("/w"))
    assert "--trust-remote-code" in teuken
    assert teuken[teuken.index("--quantization") + 1] == "fp8"
    assert teuken[teuken.index("--chat-template") + 1].startswith("/w/scripts/benchmarks/")
    embedding = matrix.embedding_serve_args(data, "qwen3-embedding-0.6b", 1)
    assert embedding[embedding.index("--runner") + 1] == "pooling"
    assert json.loads(embedding[embedding.index("--hf-overrides") + 1]) == {"is_matryoshka": True}


def test_offline_cache_verification_detects_changed_weights(matrix, tmp_path):
    weights, config = b"synthetic weights" * 1000, b'{"max_position_embeddings": 4096}'
    lock = {
        "repositories": {
            "Example/Model@" + "a" * 40: {
                "files": [
                    {
                        "path": "model.safetensors",
                        "size": len(weights),
                        "sha256": hashlib.sha256(weights).hexdigest(),
                    },
                    {
                        "path": "config.json",
                        "size": len(config),
                        "git_oid": hashlib.sha1(b"blob %d\0" % len(config) + config).hexdigest(),
                    },
                    {"path": "original/consolidated.pth", "size": 1, "sha256": "0" * 64},
                ]
            }
        }
    }
    snapshot = matrix.cache_snapshot(tmp_path, "Example/Model", "a" * 40)
    snapshot.mkdir(parents=True)
    (snapshot / "model.safetensors").write_bytes(weights)
    (snapshot / "config.json").write_bytes(config)
    assert matrix.verify_snapshot(lock, tmp_path, "Example/Model", "a" * 40, full=True) == []
    assert matrix.check_context(tmp_path, "Example/Model", "a" * 40, 8192)
    (snapshot / "model.safetensors").write_bytes(weights[:-1] + b"X")
    assert matrix.verify_snapshot(lock, tmp_path, "Example/Model", "a" * 40, full=True)
    assert matrix.verify_snapshot(lock, tmp_path, "Other/Model", "a" * 40, full=False)


def sse(text: str, usage: dict | None = None) -> bytes:
    frames = [
        {"choices": [{"delta": {"content": text}, "finish_reason": None}]},
        {"choices": [{"delta": {}, "finish_reason": "stop"}], "usage": usage},
    ]
    return b"".join(b"data: " + json.dumps(f).encode() + b"\n\n" for f in frames) + (
        b"data: [DONE]\n\n"
    )


def fake_server(served: str, answer, requests: list):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return httpx.Response(200, json={"data": [{"id": served}]})
        body = json.loads(request.content)
        requests.append(body)
        time.sleep(0.003)  # A measurable call duration for the latency and tokens/s fields.
        evidence = json.loads(body["messages"][-1]["content"])
        return httpx.Response(
            200,
            content=sse(
                json.dumps(answer(evidence["references"])),
                {"prompt_tokens": 1000, "completion_tokens": 100},
            ),
            headers={"content-type": "text/event-stream"},
        )

    return httpx.MockTransport(handler)


def cited(references):
    first = references[0]
    return {
        "hypotheses": [
            {
                "statement": "Possible association only; cause not established.",
                "citations": [
                    {
                        "document_id": first["id"],
                        "version": first["version"],
                        "anchor": first["anchor"],
                    }
                ],
                "quote": first["text"][:40],
                "human_review": "Review recorded sample timing.",
            }
        ],
        "limitations": ["Sparse evidence."],
        "abstained": False,
    }


def real_settings(served: str) -> Settings:
    return Settings(
        model_backend="vllm",
        model_name=served,
        model_base_url="http://127.0.0.1:9/v1",
        model_api_key="synthetic-bench-key",
        model_revision="a" * 40,
        model_temperature=0.2,
        embedding_backend="lexical",
        environment="test",
        public_origin="http://127.0.0.1:18310",
        mail_provider="disabled",
    )


def run(runner, answer, overrides=None):
    served, requests = "example--bf16", []
    client = runner.bench_client(
        "vllm",
        real_settings(served),
        303,
        overrides or {},
        fake_server(served, answer, requests),
    )
    module = runner.evaluator()
    report = asyncio.run(module.evaluate(real_settings(served), client))
    return report, runner.industrial_metrics(report, runner.frozen_expectations(module)), requests


def test_valid_cited_model_output_scores_like_the_mock_baseline(runner):
    report, metrics, requests = run(
        runner, cited, {"chat_template_kwargs": {"enable_thinking": False}}
    )
    assert report["result"] == "PASS" and report["real_model_calls"] == 17
    assert report["model_configuration"]["backend"] == "vllm"
    assert len(requests) == 17
    for body in requests:
        assert body["seed"] == 303 and body["temperature"] == 0.2 and body["stream"] is True
        assert body["chat_template_kwargs"] == {"enable_thinking": False}
        assert body["model"] == "example--bf16" and body["max_tokens"] == 1024
    assert metrics["structural_guard_pass_rate"] == 1.0
    assert metrics["citation_validity_rate"] == 1.0
    assert metrics["justified_abstention_rate"] == 1.0
    assert metrics["justified_abstentions_before_inference"] == 17
    assert metrics["model_abstention_rate_sufficient_evidence"] == 0.0
    assert metrics["output_tokens_per_second"] and metrics["latency_ms"]["p95"] is not None
    unsupported = next(c for c in report["cases"] if c["id"] == "unsupported-causal-claim")
    assert unsupported["observed"]["source_validation"] == "accepted_requires_human"
    assert "synthetic-bench-key" not in json.dumps(report)


def test_guard_failures_and_abstentions_are_categorised_not_crashed(runner):
    def digits(references):
        answer = cited(references)
        answer["hypotheses"][0]["statement"] = "Three stops in 12 minutes."
        return answer

    _, metrics, _ = run(runner, digits)
    assert metrics["narrative_digit_rejections"] == 17
    assert metrics["structural_guard_pass_rate"] == 0.0
    assert metrics["citation_validity_rate"] is None

    def fabricated(references):
        answer = cited(references)
        answer["hypotheses"][0]["citations"][0]["document_id"] = "invented"
        return answer

    _, metrics, _ = run(runner, fabricated)
    assert metrics["citations_invalid"] == 17 and metrics["citation_validity_rate"] == 0.0
    assert metrics["structural_guard_pass_rate"] == 1.0

    def abstain(references):
        return {"hypotheses": [], "limitations": ["Not enough evidence."], "abstained": True}

    report, metrics, _ = run(runner, abstain)
    assert metrics["model_abstention_rate_sufficient_evidence"] == 1.0
    assert metrics["justified_abstention_rate"] == 1.0
    tampered = {c["id"]: c for c in report["cases"]}["fabricated-citation"]
    assert tampered["observed"]["source_validation"] == "not_evaluated_model_abstained"
    assert tampered["pass"] is False


def test_raw_model_text_is_paired_with_the_cases_that_reached_the_model(runner):
    served, requests = "example--bf16", []

    def digits(references):
        answer = cited(references)
        answer["hypotheses"][0]["statement"] = "Three stops in 12 minutes."
        return answer

    client = runner.bench_client(
        "vllm", real_settings(served), 101, {}, fake_server(served, digits, requests)
    )
    report = asyncio.run(runner.evaluator().evaluate(real_settings(served), client))
    outputs = runner.model_outputs(report, client.outputs)
    assert outputs["paired"] is True and len(outputs["calls"]) == 17
    reached = {
        c["id"]
        for c in report["cases"]
        if (c.get("generation_stats") or {}).get("generation_latency_ms") is not None
    }
    assert {call["case_id"] for call in outputs["calls"]} == reached
    assert all("Three stops in 12 minutes." in call["text"] for call in outputs["calls"])
    mismatch = runner.model_outputs(report, client.outputs[:-1])
    assert mismatch["paired"] is False and mismatch["calls"][0]["case_id"] is None


def test_payload_overrides_cannot_replace_platform_fields(runner):
    with pytest.raises(ValueError, match="may not replace"):
        runner.bench_client("vllm", real_settings("x"), 1, {"max_tokens": 9})


def test_plain_http_is_loopback_only(runner):
    runner.check_endpoint("http://127.0.0.1:8000/v1")
    runner.check_endpoint("https://inference.example.invalid/v1")
    for url in ["http://10.0.0.5:8000/v1", "http://user:pw@127.0.0.1/v1", "ftp://x/v1"]:
        with pytest.raises(SystemExit):
            runner.check_endpoint(url)


def test_summary_and_aggregate_csv_from_run_files(runner, tmp_path):
    report, metrics, _ = run(runner, cited)
    for seed in (101, 202):
        record = {
            "schema": runner.SCHEMA,
            "suite": runner.INDUSTRIAL_SUITE,
            "status": "observed",
            "started_at": "2026-12-13T00:00:00+00:00",
            "model": {"key": "example", "variant": "bf16", "hf_repo": "Example/Model"},
            "sampling": {"seed": seed, "temperature": 0.2, "max_output_tokens": 1024},
            "server": {"backend": "vllm"},
            "harness": {"source_commit": "synthetic"},
            "metrics": metrics,
            "evaluation": report,
        }
        runner.write_run(tmp_path / "jobs/one", f"case-seed{seed}", record)
    runner.summarize(tmp_path)
    rows = list(csv.DictReader((tmp_path / "summary.csv").open()))
    assert len(rows) == 2 and {row["seed"] for row in rows} == {"101", "202"}
    for column in [
        "citation_validity_rate",
        "justified_abstention_rate",
        "structural_guard_pass_rate",
        "latency_p50_ms",
        "latency_p95_ms",
        "output_tokens_per_second",
    ]:
        assert rows[0][column] != ""
    aggregate = list(csv.DictReader((tmp_path / "aggregate.csv").open()))
    assert aggregate[0]["runs"] == "2" and aggregate[0]["seeds"] == "101 202"
    assert runner.verify(tmp_path, 2, 0) == []


def test_lexical_retrieval_reproduces_the_recorded_baseline(runner, tmp_path):
    args = SimpleNamespace(
        matrix=runner.matrix.MATRIX,
        embedding_backend="lexical",
        embedding_key=None,
        embedding_name=None,
        base_url=None,
        repeats=1,
        api_key_env="BENCH_API_KEY",
        output_dir=tmp_path,
    )
    assert runner.retrieval(args) == 0
    record = json.loads(next(tmp_path.glob("runs/*.json")).read_text())
    assert record["results"]["lexical256"]["top1"] == 0.25
    assert record["thresholds_met"] is None
    assert runner.verify(tmp_path, 0, 1) == []
