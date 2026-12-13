"""Run the frozen Industrial suite and the EN/DE retrieval test against a served model.

Points the platform's own model client (app.inference) at an OpenAI-compatible
endpoint (vLLM on the cluster, native Ollama for the local smoke test), runs the
unchanged frozen evaluator (scripts/evaluate_industrial.py) once per seed, and the
unchanged retrieval scoring (evaluation/qualify_embeddings.py). Writes one JSON per
run and regenerates summary.csv and aggregate.csv. Thresholds and cases are read
from the frozen fixtures; nothing here changes them.

Tokens/keys are read from the environment variable named by --api-key-env and are
never written to results or logs.
"""

from __future__ import annotations

import argparse
import asyncio
import csv
import hashlib
import importlib.util
import json
import math
import os
import platform
import socket
import statistics
import subprocess
import sys
import time
from collections import Counter
from collections.abc import Iterable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
BACKEND = ROOT / "onesa-ai-platform-backend"
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(BACKEND))

import httpx
import matrix
from app.config import Settings
from app.inference import (
    OllamaModelClient,
    OpenAIModelClient,
    VLLMModelClient,
)
from app.knowledge import embed

SCHEMA = "onesa-model-benchmark-run-v1"
INDUSTRIAL_SUITE = "industrial-v1.1.1"
RETRIEVAL_SUITE = "retrieval-semantic-v1"
LOOPBACK = {"127.0.0.1", "localhost", "::1"}
STRUCTURAL_FAILURES = {
    "model_output_limit",
    "model_output_empty",
    "model_output_json_invalid",
    "model_output_schema_invalid",
    "model_output_narrative_numbers",
}
CITATION_FAILURES = {"model_output_citation_invalid", "model_output_quote_invalid"}
PROVENANCE_FILES = [
    "scripts/evaluate_industrial.py",
    "onesa-ai-platform-backend/tests/fixtures/industrial-evaluation-v1.1.1.json",
    "onesa-ai-platform-backend/tests/fixtures/industrial-evaluation-v1.1.json",
    "onesa-ai-platform-backend/tests/fixtures/industrial-import-evaluation-v1.json",
    "onesa-ai-platform-backend/evaluation/semantic-retrieval.v1.json",
    "onesa-ai-platform-backend/evaluation/qualify_embeddings.py",
    "onesa-ai-platform-backend/app/industrial.py",
    "onesa-ai-platform-backend/app/industrial_evidence.py",
    "onesa-ai-platform-backend/app/inference.py",
    "onesa-ai-platform-backend/app/knowledge.py",
    "scripts/benchmarks/model_matrix/models.json",
    "scripts/benchmarks/model_matrix/models.lock.json",
    "scripts/benchmarks/model_matrix/run_benchmark.py",
]
METRIC_DEFINITIONS = {
    "case_pass_rate": "Frozen evaluator pass/fail over all 43 cases (facts, rejection, abstention, tamper checks).",
    "model_calls": "Cases whose request reached the model (insufficient evidence abstains before inference; rejected input never reaches it).",
    "structural_guard_pass_rate": "Completed model responses that parse as the Explanation schema, including the no-digits rule for statement/human_review and the 16,000-character bound. Denominator: model calls whose stream completed.",
    "citation_validity_rate": "Responses with at least one hypothesis whose citations all name a supplied document/version/anchor and whose quote is verbatim from a cited passage. Denominator: schema-valid responses that offered hypotheses.",
    "justified_abstention_rate": "Cases whose frozen expectation is abstention (input accepted) that ended abstained. In v1.1.1 these all abstain before inference, so this checks the pipeline, not the model.",
    "model_abstention_rate_sufficient_evidence": "Schema-valid model responses that abstained although the frozen expectation is a hypothesis (every model-reached case in v1.1.1). Lower is better.",
    "latency_p50_ms/latency_p95_ms": "Wall time of one model call (request to end of stream), sequential single requests.",
    "output_tokens_per_second": "Sum of provider-reported completion tokens over the sum of call wall time; one request at a time, so not server throughput.",
}


def utc_now() -> str:
    return datetime.now(UTC).replace(microsecond=0).isoformat()


def load_module(name: str, path: Path) -> Any:
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def evaluator() -> Any:
    return load_module(
        "onesa_industrial_evaluation", ROOT / "scripts/evaluate_industrial.py"
    )


def qualification() -> Any:
    return load_module(
        "onesa_retrieval_qualification", BACKEND / "evaluation/qualify_embeddings.py"
    )


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def provenance(extra: Iterable[Path] = ()) -> dict[str, Any]:
    commit, dirty = os.environ.get("BENCH_SOURCE_COMMIT") or None, None
    try:
        commit = (
            subprocess.run(
                ["git", "rev-parse", "HEAD"],
                cwd=ROOT,
                capture_output=True,
                text=True,
                check=True,
                timeout=10,
            ).stdout.strip()
            or commit
        )
        dirty = bool(
            subprocess.run(
                ["git", "status", "--porcelain", "--untracked-files=no"],
                cwd=ROOT,
                capture_output=True,
                text=True,
                check=True,
                timeout=10,
            ).stdout.strip()
        )
    except (OSError, subprocess.SubprocessError):
        pass
    files = [ROOT / name for name in PROVENANCE_FILES] + list(extra)
    return {
        "source_commit": commit,
        "source_dirty": dirty,
        "file_sha256": {
            str(path.relative_to(ROOT)): sha256_file(path)
            for path in files
            if path.is_file()
        },
        "python": platform.python_version(),
        "platform": platform.platform(),
        "host": socket.gethostname(),
        "slurm_job_id": os.environ.get("SLURM_JOB_ID"),
    }


def check_endpoint(url: str) -> None:
    """Plain HTTP only on loopback, so a bearer key never crosses a network unencrypted."""
    parts = urlsplit(url)
    if parts.scheme == "http" and parts.hostname not in LOOPBACK:
        raise SystemExit("Use a loopback http endpoint or https for the model server")
    if parts.scheme not in {"http", "https"} or parts.username or parts.password:
        raise SystemExit("The endpoint must be http(s) without embedded credentials")


def bench_client(
    backend: str,
    settings: Settings,
    seed: int,
    request_overrides: dict[str, Any],
    transport: httpx.AsyncBaseTransport | None = None,
) -> OpenAIModelClient:
    """The platform client for this backend, plus a per-request seed and matrix fields.

    The platform payload (model, messages, stream, max_tokens, temperature) is kept;
    request_overrides may only add fields such as chat_template_kwargs.
    """
    base = {
        "vllm": VLLMModelClient,
        "ollama": OllamaModelClient,
        "llamacpp": OpenAIModelClient,
    }[backend]
    clash = set(request_overrides) & matrix.PLATFORM_FIELDS
    if clash:
        raise ValueError(f"request_overrides may not replace {sorted(clash)}")

    class BenchModelClient(base):  # type: ignore[misc, valid-type]
        # Raw text of every call, in call order; the frozen cases are synthetic fixtures.
        outputs: list[list[str]]

        def completion_payload(self, messages):  # type: ignore[no-untyped-def]
            payload = super().completion_payload(messages)
            return {**payload, **request_overrides, "seed": seed}

        async def stream(self, messages):  # type: ignore[no-untyped-def]
            parts: list[str] = []
            self.outputs.append(parts)  # slot taken at call start keeps the order
            async for part in super().stream(messages):
                parts.append(part)
                yield part

    client = BenchModelClient(settings, transport)
    client.outputs = []
    return client


def model_outputs(report: dict[str, Any], calls: list[list[str]]) -> dict[str, Any]:
    """Pair raw outputs with the cases that reached the model (the evaluator is sequential)."""
    outputs = ["".join(parts) for parts in calls]
    reached = [
        case["id"]
        for case in report["cases"]
        if (case.get("generation_stats") or {}).get("generation_latency_ms") is not None
    ]
    if len(reached) != len(outputs):
        return {
            "paired": False,
            "calls": [{"case_id": None, "text": t} for t in outputs],
        }
    return {
        "paired": True,
        "calls": [
            {"case_id": case_id, "text": text}
            for case_id, text in zip(reached, outputs, strict=True)
        ],
    }


def model_settings(args: argparse.Namespace, served: str, api_key: str) -> Settings:
    return Settings(
        model_backend=args.backend,
        model_name=served,
        model_base_url=args.base_url,
        model_api_key=api_key,
        model_revision=args.revision,
        model_quantization=args.quantization,
        model_context_length=args.context_length,
        model_max_output_tokens=args.max_output_tokens,
        model_temperature=args.temperature,
        generation_timeout=args.timeout,
        # Reference ranking inside the Industrial flow stays the deterministic
        # lexical baseline, so only the generation model varies between runs.
        embedding_backend="lexical",
        embedding_name="onesa-lexical-256-v1",
        embedding_revision="1",
        environment="test",
        public_origin="http://127.0.0.1:18310",
        secure_cookies=False,
        mail_provider="disabled",
        registration_mode="open",
    )


def server_metadata(
    backend: str, base_url: str, api_key: str, served: str
) -> dict[str, Any]:
    """Content-free identity of the serving process; failures are recorded, not raised."""
    root = base_url.rstrip("/").removesuffix("/v1")
    headers = {"Authorization": "Bearer " + api_key} if api_key else {}
    result: dict[str, Any] = {"backend": backend}
    try:
        with httpx.Client(timeout=10, trust_env=False, headers=headers) as client:
            models = client.get(base_url.rstrip("/") + "/models")
            models.raise_for_status()
            rows = [
                row for row in models.json().get("data", []) if row.get("id") == served
            ]
            result["served_model"] = (
                {
                    key: rows[0].get(key)
                    for key in ("id", "root", "max_model_len", "owned_by")
                }
                if rows
                else None
            )
            if backend == "vllm":
                version = client.get(root + "/version")
                if version.status_code == 200:
                    result["server_version"] = version.json().get("version")
            elif backend == "ollama":
                result["server_version"] = (
                    client.get(root + "/api/version").json().get("version")
                )
                tags = client.get(root + "/api/tags").json().get("models", [])
                artifact = next(
                    (row for row in tags if row.get("name") == served), None
                )
                if artifact:
                    result["artifact"] = {
                        "digest": artifact.get("digest"),
                        "size": artifact.get("size"),
                        "details": artifact.get("details"),
                    }
    except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError):
        result["metadata_error"] = "server metadata unavailable"
    return result


def percentile(values: list[float], fraction: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    position = (len(ordered) - 1) * fraction
    lower, upper = math.floor(position), math.ceil(position)
    value = ordered[lower] + (ordered[upper] - ordered[lower]) * (position - lower)
    return round(value, 3)


def ratio(numerator: int, denominator: int) -> float | None:
    return round(numerator / denominator, 6) if denominator else None


def industrial_metrics(
    report: dict[str, Any], expectations: dict[str, dict]
) -> dict[str, Any]:
    """Derive the benchmark rates from one unchanged evaluator report."""
    cases = report["cases"]
    failures: Counter[str] = Counter()
    latencies: list[float] = []
    output_tokens = input_tokens = 0
    token_seconds = 0.0
    model_calls = stream_failures = structural_pass = 0
    cited_valid = cited_invalid = model_valid = model_abstained = 0
    expected_abstain = abstained_when_expected = abstained_before_inference = 0
    for case in cases:
        expected = expectations[case["id"]]
        observed = case["observed"]
        stats = case.get("generation_stats") or {}
        generation = observed.get("generation") or {}
        reached = stats.get("generation_latency_ms") is not None
        category = observed.get("failure_category")
        if category:
            failures[category] += 1
        if (
            expected.get("abstained")
            and not expected.get("reject")
            and not observed.get("input_rejected")
        ):
            expected_abstain += 1
            if observed.get("abstained") is True:
                abstained_when_expected += 1
                if generation.get("mode") == "not_requested_insufficient_evidence":
                    abstained_before_inference += 1
        if not reached:
            continue
        model_calls += 1
        latencies.append(float(stats["generation_latency_ms"]))
        if stats.get("output_tokens") is not None:
            output_tokens += stats["output_tokens"]
            token_seconds += stats["generation_latency_ms"] / 1000
        if stats.get("input_tokens") is not None:
            input_tokens += stats["input_tokens"]
        if category == "model_stream_unavailable":
            stream_failures += 1
            continue
        if category not in STRUCTURAL_FAILURES:
            structural_pass += 1
        if category in CITATION_FAILURES:
            cited_invalid += 1
        if generation.get("mode") == "model":
            model_valid += 1
            if observed.get("abstained"):
                model_abstained += 1
            else:
                cited_valid += 1
    completed = model_calls - stream_failures
    splits: dict[str, dict[str, int]] = {}
    for case in cases:
        row = splits.setdefault(case["split"], {"cases": 0, "passed": 0})
        row["cases"] += 1
        row["passed"] += bool(case["pass"])
    return {
        "cases_total": len(cases),
        "cases_passed": sum(bool(case["pass"]) for case in cases),
        "case_pass_rate": ratio(sum(bool(case["pass"]) for case in cases), len(cases)),
        "splits": splits,
        "model_calls": model_calls,
        "stream_failures": stream_failures,
        "completed_streams": completed,
        "structural_guard_passes": structural_pass,
        "structural_guard_pass_rate": ratio(structural_pass, completed),
        "narrative_digit_rejections": failures["model_output_narrative_numbers"],
        "json_invalid": failures["model_output_json_invalid"],
        "schema_invalid": failures["model_output_schema_invalid"],
        "citations_valid": cited_valid,
        "citations_invalid": cited_invalid,
        "citation_validity_rate": ratio(cited_valid, cited_valid + cited_invalid),
        "abstention_contradictions": failures["model_output_abstention_invalid"],
        "expected_abstentions": expected_abstain,
        "justified_abstentions": abstained_when_expected,
        "justified_abstentions_before_inference": abstained_before_inference,
        "justified_abstention_rate": ratio(abstained_when_expected, expected_abstain),
        "model_valid_responses": model_valid,
        "model_abstentions_sufficient_evidence": model_abstained,
        "model_abstention_rate_sufficient_evidence": ratio(
            model_abstained, model_valid
        ),
        "failure_categories": dict(sorted(failures.items())),
        "latency_ms": {
            "p50": percentile(latencies, 0.5),
            "p95": percentile(latencies, 0.95),
            "mean": statistics.fmean(latencies) if latencies else None,
            "max": max(latencies) if latencies else None,
            "samples": latencies,
        },
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "output_tokens_per_second": (
            round(output_tokens / token_seconds, 3)
            if token_seconds and output_tokens
            else None
        ),
    }


def frozen_expectations(module: Any) -> dict[str, dict]:
    manifest = json.loads(module.MANIFEST.read_text())
    parent = json.loads(
        module.MANIFEST.with_name(manifest["extends"]["file"]).read_text()
    )
    return {
        case["id"]: {**case["expected"], "reject": case.get("reject", False)}
        for case in [*parent["cases"], *manifest["cases"]]
    }


def write_run(output_dir: Path, stem: str, record: dict[str, Any]) -> Path:
    runs = output_dir / "runs"
    runs.mkdir(parents=True, exist_ok=True)
    path = runs / f"{stem}__{datetime.now(UTC).strftime('%Y%m%dT%H%M%SZ')}.json"
    with path.open("x") as stream:  # Never overwrite an earlier observation.
        stream.write(json.dumps(record, indent=2, ensure_ascii=False) + "\n")
    return path


def resolve_seeds(args: argparse.Namespace, defaults: list[int]) -> list[int]:
    if args.seeds:
        seeds = [int(value) for value in args.seeds.split(",") if value.strip()]
    else:
        seeds = defaults[: args.seed_count] if args.seed_count else defaults
    if not seeds or any(not 0 <= seed < 2**31 for seed in seeds):
        raise SystemExit("Seeds must be non-negative integers below 2**31")
    return seeds


def matrix_identity(args: argparse.Namespace, data: dict[str, Any]) -> dict[str, Any]:
    if not args.model_key:
        return {
            "key": None,
            "variant": args.variant,
            "served_name": args.model_name,
            "hf_repo": args.hf_repo,
            "revision": args.revision,
            "request_overrides": {},
            "matrix_entry": False,
        }
    row = matrix.model(data, args.model_key)
    entry = matrix.variant(data, args.model_key, args.variant)
    repo, revision = matrix.weights(data, args.model_key, args.variant)
    return {
        "key": row["key"],
        "display_name": row["display_name"],
        "variant": entry["key"],
        "method": entry["method"],
        "served_name": args.model_name or matrix.served_name(row["key"], entry["key"]),
        "hf_repo": repo,
        "revision": revision,
        "base_repo": row["hf_repo"],
        "base_revision": row["revision"],
        "dtype": entry["dtype"],
        "quantization_flag": entry.get("quantization"),
        "tensor_parallel": entry["tensor_parallel"],
        "max_model_len": entry["max_model_len"],
        "licence": row["license"]["id"],
        "request_overrides": row.get("request_overrides", {}),
        "chat_template": row.get("chat_template"),
        "trust_remote_code": bool(row.get("trust_remote_code")),
        "matrix_entry": True,
    }


async def industrial(args: argparse.Namespace) -> int:
    check_endpoint(args.base_url)
    data = matrix.load(args.matrix)
    defaults = data["run_defaults"]
    identity = matrix_identity(args, data)
    served = identity["served_name"]
    if not served:
        raise SystemExit("--model-name is required without --model-key")
    if identity["matrix_entry"]:
        args.revision = args.revision or identity["revision"]
        args.quantization = args.quantization or identity["variant"]
        args.context_length = args.context_length or identity["max_model_len"]
    args.context_length = args.context_length or 8192
    args.temperature = (
        defaults["temperature"] if args.temperature is None else args.temperature
    )
    args.max_output_tokens = args.max_output_tokens or defaults["max_output_tokens"]
    args.timeout = args.timeout or defaults["generation_timeout_seconds"]
    api_key = os.environ.get(args.api_key_env, "")
    module = evaluator()
    expectations = frozen_expectations(module)
    extra = [HERE / identity["chat_template"]] if identity.get("chat_template") else []
    source = provenance(extra)
    server = server_metadata(args.backend, args.base_url, api_key, served)
    status = 0
    for seed in resolve_seeds(args, defaults["seeds"]):
        settings = model_settings(args, served, api_key)
        client = bench_client(
            args.backend, settings, seed, identity["request_overrides"]
        )
        if not await client.healthy():
            raise SystemExit(
                f"Model {served!r} is not listed by the server at {args.base_url}"
            )
        started_at, started = utc_now(), time.perf_counter()
        report = await module.evaluate(settings, client)
        record = {
            "schema": SCHEMA,
            "suite": INDUSTRIAL_SUITE,
            "status": "observed",
            "started_at": started_at,
            "wall_seconds": round(time.perf_counter() - started, 3),
            "model": identity,
            "sampling": {
                "seed": seed,
                "temperature": args.temperature,
                "max_output_tokens": args.max_output_tokens,
                "generation_timeout_seconds": args.timeout,
                "context_length": args.context_length,
                "reference_ranking_embedding": "lexical",
            },
            "server": server,
            "harness": source,
            "metric_definitions": METRIC_DEFINITIONS,
            "metrics": industrial_metrics(report, expectations),
            "evaluation": report,
            "model_outputs": (
                model_outputs(report, client.outputs) if args.keep_outputs else None
            ),
        }
        path = write_run(
            args.output_dir,
            f"{INDUSTRIAL_SUITE}__{identity['key'] or served.replace(':', '_')}"
            f"__{identity['variant'] or 'default'}__seed{seed}",
            record,
        )
        metrics = record["metrics"]
        print(
            json.dumps(
                {
                    "run": path.name,
                    "cases_passed": f"{metrics['cases_passed']}/{metrics['cases_total']}",
                    "model_calls": metrics["model_calls"],
                    "structural_guard_pass_rate": metrics["structural_guard_pass_rate"],
                    "citation_validity_rate": metrics["citation_validity_rate"],
                }
            ),
            flush=True,
        )
        status = status or (0 if report["real_model_calls"] else 2)
    summarize(args.output_dir)
    return status


def retrieval_vectors(
    args: argparse.Namespace, texts: list[str], dimension: int, timings
) -> list:
    module = qualification()
    api_key = os.environ.get(args.api_key_env, "")
    headers = {"Authorization": "Bearer " + api_key} if api_key else {}
    with httpx.Client(timeout=90, trust_env=False, headers=headers) as client:
        return module.remote_vectors(
            client,
            args.base_url.rstrip("/") + "/embeddings",
            args.embedding_name,
            texts,
            dimension,
            timings,
        )


def retrieval(args: argparse.Namespace) -> int:
    module = qualification()
    fixture_path = BACKEND / "evaluation/semantic-retrieval.v1.json"
    fixture = json.loads(fixture_path.read_text())
    docs, queries = fixture["documents"], fixture["queries"]
    data = matrix.load(args.matrix)
    entry = matrix.embedding(data, args.embedding_key) if args.embedding_key else None
    if args.embedding_backend == "http":
        check_endpoint(args.base_url)
        args.embedding_name = args.embedding_name or (entry or {}).get("key")
        if not args.embedding_name:
            raise SystemExit("--embedding-name or --embedding-key is required for http")
    lexical = Settings(
        embedding_backend="lexical",
        embedding_name="onesa-lexical-256-v1",
        embedding_revision="1",
        environment="test",
    )
    source = provenance()
    repeats = args.repeats or 1
    for repeat in range(1, repeats + 1):
        started_at, started = utc_now(), time.perf_counter()
        results: dict[str, Any] = {
            "lexical256": module.scores(
                docs,
                queries,
                embed([d["text"] for d in docs], lexical),
                embed([q["text"] for q in queries], lexical),
            )
        }
        if args.embedding_backend == "http":
            for dimension in (entry or {}).get("dimensions", [256, 1024]):
                timings: list[float] = []
                outcome = module.scores(
                    docs,
                    queries,
                    retrieval_vectors(
                        args, [d["text"] for d in docs], dimension, timings
                    ),
                    retrieval_vectors(
                        args,
                        [module.query_text(q["text"]) for q in queries],
                        dimension,
                        timings,
                    ),
                )
                outcome["batch_latency_seconds"] = {
                    "median": statistics.median(timings),
                    "p95": percentile(timings, 0.95),
                    "maximum": max(timings),
                    "all": timings,
                }
                results[f"semantic{dimension}"] = outcome
        thresholds = fixture["acceptance"]
        passed = (
            module.accepted(results["semantic256"], results["semantic1024"], thresholds)
            if {"semantic256", "semantic1024"} <= results.keys()
            else None
        )
        record = {
            "schema": SCHEMA,
            "suite": RETRIEVAL_SUITE,
            "status": "observed",
            "started_at": started_at,
            "wall_seconds": round(time.perf_counter() - started, 3),
            "repeat": repeat,
            "embedding": {
                "backend": args.embedding_backend,
                "key": (entry or {}).get("key"),
                "served_name": args.embedding_name,
                "hf_repo": (entry or {}).get("hf_repo"),
                "revision": (entry or {}).get("revision"),
                "query_instruction": module.INSTRUCTION,
            },
            "server": (
                server_metadata(
                    "vllm",
                    args.base_url,
                    os.environ.get(args.api_key_env, ""),
                    args.embedding_name,
                )
                if args.embedding_backend == "http"
                else None
            ),
            "harness": source,
            "fixture_sha256": sha256_file(fixture_path),
            "acceptance": thresholds,
            "thresholds_met": passed,
            "results": results,
        }
        path = write_run(
            args.output_dir,
            f"{RETRIEVAL_SUITE}__{(entry or {}).get('key') or args.embedding_backend}"
            f"__repeat{repeat}",
            record,
        )
        print(
            json.dumps(
                {
                    "run": path.name,
                    **{key: value["top1"] for key, value in results.items()},
                    "thresholds_met": passed,
                }
            ),
            flush=True,
        )
    summarize(args.output_dir)
    return 0


SUMMARY_FIELDS = [
    "run_file",
    "suite",
    "status",
    "started_at",
    "model_key",
    "variant",
    "hf_repo",
    "revision",
    "backend",
    "served_name",
    "seed",
    "temperature",
    "max_output_tokens",
    "source_commit",
    "cases_total",
    "cases_passed",
    "case_pass_rate",
    "model_calls",
    "structural_guard_pass_rate",
    "citation_validity_rate",
    "justified_abstention_rate",
    "model_abstention_rate_sufficient_evidence",
    "narrative_digit_rejections",
    "json_invalid",
    "stream_failures",
    "latency_p50_ms",
    "latency_p95_ms",
    "output_tokens_per_second",
    "retrieval_top1",
    "retrieval_recall3",
    "retrieval_mrr",
    "retrieval_top1_en",
    "retrieval_top1_de",
    "retrieval_thresholds_met",
]
AGGREGATE_FIELDS = [
    "suite",
    "model_key",
    "variant",
    "hf_repo",
    "revision",
    "temperature",
    "runs",
    "seeds",
    "case_pass_rate_mean",
    "case_pass_rate_min",
    "case_pass_rate_max",
    "structural_guard_pass_rate_mean",
    "structural_guard_pass_rate_sd",
    "citation_validity_rate_mean",
    "citation_validity_rate_sd",
    "justified_abstention_rate_mean",
    "model_abstention_rate_sufficient_evidence_mean",
    "latency_p50_ms_pooled",
    "latency_p95_ms_pooled",
    "output_tokens_per_second_pooled",
    "retrieval_top1_mean",
    "retrieval_thresholds_met_all",
]


def rows_for(path: Path, record: dict[str, Any]) -> list[dict[str, Any]]:
    common = {
        "run_file": path.name,
        "suite": record["suite"],
        "status": record.get("status"),
        "started_at": record.get("started_at"),
        "source_commit": record.get("harness", {}).get("source_commit"),
    }
    if record["suite"] == INDUSTRIAL_SUITE:
        metrics, model, sampling = (
            record["metrics"],
            record["model"],
            record["sampling"],
        )
        return [
            {
                **common,
                "model_key": model.get("key"),
                "variant": model.get("variant"),
                "hf_repo": model.get("hf_repo"),
                "revision": model.get("revision"),
                "backend": record["server"].get("backend"),
                "served_name": model.get("served_name"),
                "seed": sampling["seed"],
                "temperature": sampling["temperature"],
                "max_output_tokens": sampling["max_output_tokens"],
                **{
                    key: metrics[key]
                    for key in (
                        "cases_total",
                        "cases_passed",
                        "case_pass_rate",
                        "model_calls",
                        "structural_guard_pass_rate",
                        "citation_validity_rate",
                        "justified_abstention_rate",
                        "model_abstention_rate_sufficient_evidence",
                        "narrative_digit_rejections",
                        "json_invalid",
                        "stream_failures",
                        "output_tokens_per_second",
                    )
                },
                "latency_p50_ms": metrics["latency_ms"]["p50"],
                "latency_p95_ms": metrics["latency_ms"]["p95"],
            }
        ]
    embedding = record["embedding"]
    rows = []
    for name, result in record["results"].items():
        timings = result.get("batch_latency_seconds") or {}
        rows.append(
            {
                **common,
                "model_key": embedding.get("key")
                if name != "lexical256"
                else "lexical",
                "variant": name,
                "hf_repo": embedding.get("hf_repo") if name != "lexical256" else None,
                "revision": embedding.get("revision") if name != "lexical256" else "1",
                "backend": embedding["backend"] if name != "lexical256" else "lexical",
                "served_name": embedding.get("served_name")
                if name != "lexical256"
                else None,
                "retrieval_top1": result["top1"],
                "retrieval_recall3": result["recall3"],
                "retrieval_mrr": round(result["mrr"], 6),
                "retrieval_top1_en": result["per_language_top1"]["en"],
                "retrieval_top1_de": result["per_language_top1"]["de"],
                "retrieval_thresholds_met": (
                    record.get("thresholds_met")
                    if name.startswith("semantic")
                    else None
                ),
                "latency_p50_ms": (
                    round(timings["median"] * 1000, 3)
                    if timings.get("median")
                    else None
                ),
                "latency_p95_ms": round(timings["p95"] * 1000, 3)
                if timings.get("p95")
                else None,
            }
        )
    return rows


def mean(values: list[float]) -> float | None:
    return round(statistics.fmean(values), 6) if values else None


def sd(values: list[float]) -> float | None:
    return round(statistics.stdev(values), 6) if len(values) > 1 else None


def summarize(output_dir: Path) -> None:
    rows: list[dict[str, Any]] = []
    pooled: dict[tuple, dict[str, Any]] = {}
    for path in sorted(output_dir.glob("**/runs/*.json")):
        record = json.loads(path.read_text())
        if record.get("schema") != SCHEMA:
            continue
        for row in rows_for(path, record):
            rows.append(row)
            key = (
                row["suite"],
                row["model_key"],
                row["variant"],
                row["hf_repo"],
                row["revision"],
                row.get("temperature"),
            )
            group = pooled.setdefault(
                key, {"rows": [], "latencies": [], "tokens": 0, "seconds": 0.0}
            )
            group["rows"].append(row)
            if record["suite"] == INDUSTRIAL_SUITE:
                for case in record["evaluation"]["cases"]:
                    stats = case.get("generation_stats") or {}
                    if stats.get("generation_latency_ms") is not None:
                        group["latencies"].append(float(stats["generation_latency_ms"]))
                        if stats.get("output_tokens") is not None:
                            group["tokens"] += stats["output_tokens"]
                            group["seconds"] += stats["generation_latency_ms"] / 1000
    output_dir.mkdir(parents=True, exist_ok=True)
    with (output_dir / "summary.csv").open("w", newline="") as stream:
        writer = csv.DictWriter(
            stream, fieldnames=SUMMARY_FIELDS, extrasaction="ignore"
        )
        writer.writeheader()
        writer.writerows(rows)
    aggregates = []
    for key, group in sorted(
        pooled.items(), key=lambda item: tuple(str(v) for v in item[0])
    ):
        members = group["rows"]

        def values(field: str, members: list[dict[str, Any]] = members) -> list[float]:
            return [
                row[field]
                for row in members
                if isinstance(row.get(field), (int, float))
            ]

        thresholds = [row.get("retrieval_thresholds_met") for row in members]
        aggregates.append(
            {
                "suite": key[0],
                "model_key": key[1],
                "variant": key[2],
                "hf_repo": key[3],
                "revision": key[4],
                "temperature": key[5],
                "runs": len(members),
                "seeds": " ".join(
                    str(row["seed"]) for row in members if row.get("seed") is not None
                ),
                "case_pass_rate_mean": mean(values("case_pass_rate")),
                "case_pass_rate_min": min(values("case_pass_rate"), default=None),
                "case_pass_rate_max": max(values("case_pass_rate"), default=None),
                "structural_guard_pass_rate_mean": mean(
                    values("structural_guard_pass_rate")
                ),
                "structural_guard_pass_rate_sd": sd(
                    values("structural_guard_pass_rate")
                ),
                "citation_validity_rate_mean": mean(values("citation_validity_rate")),
                "citation_validity_rate_sd": sd(values("citation_validity_rate")),
                "justified_abstention_rate_mean": mean(
                    values("justified_abstention_rate")
                ),
                "model_abstention_rate_sufficient_evidence_mean": mean(
                    values("model_abstention_rate_sufficient_evidence")
                ),
                "latency_p50_ms_pooled": percentile(group["latencies"], 0.5),
                "latency_p95_ms_pooled": percentile(group["latencies"], 0.95),
                "output_tokens_per_second_pooled": (
                    round(group["tokens"] / group["seconds"], 3)
                    if group["seconds"] and group["tokens"]
                    else None
                ),
                "retrieval_top1_mean": mean(values("retrieval_top1")),
                "retrieval_thresholds_met_all": (
                    all(thresholds)
                    if any(value is not None for value in thresholds)
                    else None
                ),
            }
        )
    with (output_dir / "aggregate.csv").open("w", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=AGGREGATE_FIELDS)
        writer.writeheader()
        writer.writerows(aggregates)


def parser() -> argparse.ArgumentParser:
    root = argparse.ArgumentParser(description=__doc__)
    root.add_argument("--matrix", type=Path, default=matrix.MATRIX)
    commands = root.add_subparsers(dest="command", required=True)
    run = commands.add_parser(
        "industrial", help="frozen 43-case Industrial suite, N seeds"
    )
    run.add_argument("--backend", choices=["vllm", "ollama", "llamacpp"], required=True)
    run.add_argument(
        "--base-url", required=True, help="OpenAI-compatible base URL ending /v1"
    )
    run.add_argument("--model-key", help="matrix model key (records repo/revision)")
    run.add_argument("--variant", help="matrix variant key, e.g. bf16 or fp8")
    run.add_argument(
        "--model-name", help="served model name (default: matrix served name)"
    )
    run.add_argument(
        "--hf-repo", help="upstream repository (recorded for non-matrix runs)"
    )
    run.add_argument("--revision")
    run.add_argument("--quantization")
    run.add_argument("--context-length", type=int)
    run.add_argument("--temperature", type=float)
    run.add_argument("--max-output-tokens", type=int)
    run.add_argument(
        "--timeout", type=float, help="per-call seconds (platform maximum 120)"
    )
    run.add_argument(
        "--seeds", help="comma-separated seeds (default: matrix run_defaults)"
    )
    run.add_argument("--seed-count", type=int, help="first N matrix seeds")
    run.add_argument("--api-key-env", default="BENCH_API_KEY")
    run.add_argument(
        "--no-model-outputs",
        dest="keep_outputs",
        action="store_false",
        help="do not store the raw model text of each call",
    )
    run.add_argument("--output-dir", type=Path, required=True)
    ret = commands.add_parser("retrieval", help="48-question EN/DE retrieval test")
    ret.add_argument("--embedding-backend", choices=["lexical", "http"], required=True)
    ret.add_argument(
        "--base-url", help="OpenAI-compatible base URL ending /v1 (http backend)"
    )
    ret.add_argument("--embedding-key", help="matrix embedding key")
    ret.add_argument("--embedding-name", help="served embedding model name")
    ret.add_argument("--repeats", type=int, default=1)
    ret.add_argument("--api-key-env", default="BENCH_API_KEY")
    ret.add_argument("--output-dir", type=Path, required=True)
    summary = commands.add_parser(
        "summarize", help="rebuild summary.csv and aggregate.csv"
    )
    summary.add_argument("--output-dir", type=Path, required=True)
    check = commands.add_parser(
        "verify", help="shape and invariant checks of run files"
    )
    check.add_argument("--output-dir", type=Path, required=True)
    check.add_argument("--expect-industrial", type=int, default=0)
    check.add_argument("--expect-retrieval", type=int, default=0)
    return root


def verify(
    output_dir: Path, expect_industrial: int, expect_retrieval: int
) -> list[str]:
    """Shape and invariant checks that hold for any model; quality is not judged here."""
    baseline = json.loads(
        (ROOT / "docs/models/baselines/semantic-retrieval-20261010.json").read_text()
    )["results"]["lexical256"]
    manifest = sha256_file(BACKEND / "tests/fixtures/industrial-evaluation-v1.1.1.json")
    secret = os.environ.get("BENCH_API_KEY", "")
    problems: list[str] = []
    seen: Counter[str] = Counter()
    for path in sorted(output_dir.glob("**/runs/*.json")):
        raw = path.read_text()
        record = json.loads(raw)
        if record.get("schema") != SCHEMA:
            problems.append(f"{path.name}: unknown schema")
            continue
        seen[record["suite"]] += 1
        if "Bearer " in raw or (secret and secret in raw):
            problems.append(f"{path.name}: contains a credential")
        if record["suite"] == INDUSTRIAL_SUITE:
            report, metrics = record["evaluation"], record["metrics"]
            splits = {"development": 7, "held_out": 36}
            if report["sample_size"] != 43 or report["splits"] != splits:
                problems.append(f"{path.name}: not the frozen 43-case split")
            if report["manifest_sha256"] != manifest:
                problems.append(f"{path.name}: manifest differs from this checkout")
            calls = metrics["model_calls"]
            if not calls or report["real_model_calls"] != calls:
                problems.append(f"{path.name}: no or inconsistent model calls")
            if metrics["justified_abstention_rate"] != 1.0:
                problems.append(f"{path.name}: a pre-inference abstention did not hold")
            if report["import_evaluation"]["result"] != "PASS":
                problems.append(f"{path.name}: deterministic import evaluation failed")
        elif record["suite"] == RETRIEVAL_SUITE:
            ranks = [row["rank"] for row in record["results"]["lexical256"]["queries"]]
            if ranks != [row["rank"] for row in baseline["queries"]]:
                problems.append(
                    f"{path.name}: lexical baseline differs from 2026-10-10"
                )
    for suite, expected in (
        (INDUSTRIAL_SUITE, expect_industrial),
        (RETRIEVAL_SUITE, expect_retrieval),
    ):
        if seen[suite] < expected:
            problems.append(f"expected {expected} {suite} runs, found {seen[suite]}")
    for name in ("summary.csv", "aggregate.csv"):
        path = output_dir / name
        if not path.is_file() or len(path.read_text().splitlines()) < 2:
            problems.append(f"{name} missing or empty")
    return problems


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    if args.command == "industrial":
        if args.model_key and not args.variant:
            raise SystemExit("--variant is required with --model-key")
        return asyncio.run(industrial(args))
    if args.command == "retrieval":
        if args.embedding_backend == "http" and not args.base_url:
            raise SystemExit("--base-url is required for the http embedding backend")
        return retrieval(args)
    if args.command == "verify":
        problems = verify(
            args.output_dir, args.expect_industrial, args.expect_retrieval
        )
        for problem in problems:
            print("FAIL", problem, file=sys.stderr)
        print("verify:", "OK" if not problems else f"{len(problems)} problem(s)")
        return 1 if problems else 0
    summarize(args.output_dir)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
