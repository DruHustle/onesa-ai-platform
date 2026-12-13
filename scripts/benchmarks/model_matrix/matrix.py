"""Model matrix: validation, vLLM serve arguments, staging plan and offline cache checks.

Standard library only and Python 3.9 compatible, so it runs on a cluster login or
compute node without the backend environment. It never reads or prints tokens.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
MATRIX = HERE / "models.json"
LOCK = HERE / "models.lock.json"
SHA = re.compile(r"^[0-9a-f]{40}$")
KEY = re.compile(r"^[a-z0-9][a-z0-9.-]{0,63}$")
TIME = re.compile(r"^\d{2}:\d{2}:\d{2}$")
REPO = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$")
GATES = {False, "auto", "manual"}
# The bench client adds request fields; it may never replace the platform payload.
PLATFORM_FIELDS = {
    "model",
    "messages",
    "stream",
    "stream_options",
    "max_tokens",
    "temperature",
    "seed",
}
MAX_GPUS_PER_JOB = 2
# Files a vLLM server needs; README/licence/original consolidated weights are not.
STAGE_IGNORE = ["original/*", "*.pth", "*.gguf", "*.onnx", "*.msgpack", "*.h5"]


class MatrixError(ValueError):
    pass


def load(path: Path = MATRIX) -> dict[str, Any]:
    data = json.loads(path.read_text())
    validate(data)
    return data


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise MatrixError(message)


def validate(data: dict[str, Any]) -> None:
    _require(data.get("schema_version") == 1, "schema_version must be 1")
    _require(
        data.get("status") == "PLAN_ONLY_NO_RESULTS", "matrix must not claim results"
    )
    models = data.get("models", [])
    _require(6 <= len(models) <= 8, "the matrix lists six to eight models")
    seen: set[str] = set()
    for model in models:
        key = model.get("key", "")
        _require(
            bool(KEY.match(key)) and key not in seen, f"bad or duplicate key {key!r}"
        )
        seen.add(key)
        _require(bool(REPO.match(model.get("hf_repo", ""))), f"{key}: hf_repo")
        _require(
            bool(SHA.match(model.get("revision", ""))), f"{key}: revision is not a sha"
        )
        licence = model.get("license") or {}
        _require(bool(licence.get("id") and licence.get("url")), f"{key}: licence")
        access = model.get("access") or {}
        _require(access.get("gated") in GATES, f"{key}: access.gated")
        if access.get("gated"):
            _require(
                "ACCESS REQUEST NEEDED" in access.get("note", ""), f"{key}: gate note"
            )
        extra = set(model.get("request_overrides", {})) & PLATFORM_FIELDS
        _require(not extra, f"{key}: request_overrides may not replace {sorted(extra)}")
        if model.get("trust_remote_code"):
            files = model.get("remote_code_files") or {}
            _require(
                bool(files)
                and all(re.match(r"^[0-9a-f]{64}$", v) for v in files.values()),
                f"{key}: remote code needs pinned sha256 values",
            )
        if model.get("chat_template"):
            _require(
                (HERE / model["chat_template"]).is_file(), f"{key}: chat template file"
            )
        variants = model.get("variants", [])
        _require(len(variants) == 2, f"{key}: two quantisation levels")
        names: set[str] = set()
        for variant in variants:
            name = variant.get("key", "")
            _require(bool(KEY.match(name)) and name not in names, f"{key}: variant key")
            names.add(name)
            _require(
                variant.get("dtype") in {"bfloat16", "float16"}, f"{key}/{name}: dtype"
            )
            _require(
                variant.get("quantization") in {None, "fp8"}, f"{key}/{name}: quant"
            )
            _require(
                variant.get("tensor_parallel") in range(1, MAX_GPUS_PER_JOB + 1),
                f"{key}/{name}: tensor_parallel must be 1 or 2",
            )
            _require(
                isinstance(variant.get("max_model_len"), int)
                and 2048 <= variant["max_model_len"] <= 131072,
                f"{key}/{name}: max_model_len",
            )
            _require(
                bool(TIME.match(variant.get("time_limit", ""))), f"{key}/{name}: time"
            )
            if "hf_repo" in variant or "revision" in variant:
                _require(
                    bool(REPO.match(variant.get("hf_repo", ""))), f"{key}/{name}: repo"
                )
                _require(
                    bool(SHA.match(variant.get("revision", ""))), f"{key}/{name}: sha"
                )
    for embedding in data.get("embedding_models", []):
        _require(bool(SHA.match(embedding.get("revision", ""))), "embedding revision")
        _require(embedding["serve"]["tensor_parallel"] == 1, "embedding uses one GPU")


def model(data: dict[str, Any], key: str) -> dict[str, Any]:
    for row in data["models"]:
        if row["key"] == key:
            return row
    raise MatrixError(f"unknown model {key!r}")


def variant(data: dict[str, Any], key: str, name: str) -> dict[str, Any]:
    for row in model(data, key)["variants"]:
        if row["key"] == name:
            return row
    raise MatrixError(f"unknown variant {key}/{name}")


def embedding(data: dict[str, Any], key: str) -> dict[str, Any]:
    for row in data.get("embedding_models", []):
        if row["key"] == key:
            return row
    raise MatrixError(f"unknown embedding model {key!r}")


def weights(data: dict[str, Any], key: str, name: str) -> tuple[str, str]:
    """The repository and revision a variant actually serves."""
    row, entry = model(data, key), variant(data, key, name)
    return entry.get("hf_repo", row["hf_repo"]), entry.get("revision", row["revision"])


def served_name(key: str, name: str) -> str:
    return f"{key}--{name}"


def serve_args(
    data: dict[str, Any], key: str, name: str, port: int, repo_root: Path | None = None
) -> list[str]:
    """`vllm serve` arguments; the API key comes from VLLM_API_KEY, never argv."""
    row, entry = model(data, key), variant(data, key, name)
    repo, revision = weights(data, key, name)
    serving = data["serving"]
    args = [
        repo,
        "--revision",
        revision,
        "--tokenizer-revision",
        revision,
        "--served-model-name",
        served_name(key, name),
        "--host",
        serving["host"],
        "--port",
        str(port),
        "--dtype",
        entry["dtype"],
        "--tensor-parallel-size",
        str(entry["tensor_parallel"]),
        "--max-model-len",
        str(entry["max_model_len"]),
        "--gpu-memory-utilization",
        str(serving["gpu_memory_utilization"]),
        "--seed",
        str(serving["engine_seed"]),
        "--generation-config",
        serving["generation_config"],
    ]
    if entry.get("quantization"):
        args += ["--quantization", entry["quantization"]]
    if row.get("trust_remote_code"):
        args.append("--trust-remote-code")
    if row.get("chat_template"):
        base = (repo_root / "scripts/benchmarks/model_matrix") if repo_root else HERE
        args += ["--chat-template", str(base / row["chat_template"])]
    return args


def embedding_serve_args(
    data: dict[str, Any], key: str, port: int, repo_root: Path | None = None
) -> list[str]:
    del repo_root  # Symmetric signature; no repository file is needed.
    row = embedding(data, key)
    serve = row["serve"]
    return [
        row["hf_repo"],
        "--revision",
        row["revision"],
        "--tokenizer-revision",
        row["revision"],
        "--served-model-name",
        row["key"],
        "--host",
        data["serving"]["host"],
        "--port",
        str(port),
        "--runner",
        serve["runner"],
        "--dtype",
        serve["dtype"],
        "--max-model-len",
        str(serve["max_model_len"]),
        "--hf-overrides",
        json.dumps(serve["hf_overrides"], separators=(",", ":")),
        "--seed",
        str(data["serving"]["engine_seed"]),
    ]


def jobs(data: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        {
            "model": row["key"],
            "variant": entry["key"],
            "gpus": entry["tensor_parallel"],
            "time_limit": entry["time_limit"],
        }
        for row in data["models"]
        for entry in row["variants"]
    ]


def stage_plan(data: dict[str, Any]) -> list[dict[str, Any]]:
    """Every repository@revision a job needs, once, with its access note."""
    plan: dict[tuple[str, str], dict[str, Any]] = {}
    for row in data["models"]:
        for entry in row["variants"]:
            repo, revision = weights(data, row["key"], entry["key"])
            plan.setdefault(
                (repo, revision),
                {
                    "repo": repo,
                    "revision": revision,
                    "for": [],
                    "gated_upstream": row["access"]["gated"],
                    "licence": row["license"]["id"],
                },
            )["for"].append(f"{row['key']}/{entry['key']}")
    for row in data.get("embedding_models", []):
        plan.setdefault(
            (row["hf_repo"], row["revision"]),
            {
                "repo": row["hf_repo"],
                "revision": row["revision"],
                "for": [f"embedding/{row['key']}"],
                "gated_upstream": row["access"]["gated"],
                "licence": row["license"]["id"],
            },
        )
    return list(plan.values())


def cache_snapshot(hf_home: Path, repo: str, revision: str) -> Path:
    return (
        hf_home
        / "hub"
        / ("models--" + repo.replace("/", "--"))
        / "snapshots"
        / revision
    )


def git_blob_sha1(path: Path) -> str:
    digest = hashlib.sha1(usedforsecurity=False)
    digest.update(b"blob %d\0" % path.stat().st_size)
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1 << 24), b""):
            digest.update(block)
    return digest.hexdigest()


def needed(path: str) -> bool:
    from fnmatch import fnmatch

    return not any(fnmatch(path, pattern) for pattern in STAGE_IGNORE)


def verify_snapshot(
    lock: dict[str, Any], hf_home: Path, repo: str, revision: str, *, full: bool
) -> list[str]:
    """Offline check of a staged snapshot against the committed lock."""
    entry = lock.get("repositories", {}).get(f"{repo}@{revision}")
    if entry is None:
        return [f"{repo}@{revision}: not in models.lock.json"]
    root = cache_snapshot(hf_home, repo, revision)
    if not root.is_dir():
        return [f"{repo}@{revision}: snapshot missing at {root}"]
    problems = []
    for item in entry["files"]:
        if not needed(item["path"]):
            continue
        path = root / item["path"]
        if not path.is_file():
            problems.append(f"{repo}: missing {item['path']}")
            continue
        if path.stat().st_size != item["size"]:
            problems.append(f"{repo}: size differs for {item['path']}")
            continue
        if item.get("sha256") and (full or item["size"] < (64 << 20)):
            if sha256(path) != item["sha256"]:
                problems.append(f"{repo}: sha256 differs for {item['path']}")
        elif item.get("git_oid") and git_blob_sha1(path) != item["git_oid"]:
            problems.append(f"{repo}: git object differs for {item['path']}")
    return problems


def check_context(
    hf_home: Path, repo: str, revision: str, max_model_len: int
) -> list[str]:
    config_path = cache_snapshot(hf_home, repo, revision) / "config.json"
    if not config_path.is_file():
        return [f"{repo}: config.json missing"]
    config = json.loads(config_path.read_text())
    limit = (config.get("text_config") or {}).get(
        "max_position_embeddings"
    ) or config.get("max_position_embeddings")
    if isinstance(limit, int) and max_model_len > limit:
        return [
            f"{repo}: max_model_len {max_model_len} exceeds max_position_embeddings {limit}"
        ]
    return []


def verify_job(
    data: dict[str, Any], hf_home: Path, key: str, name: str, *, full: bool
) -> list[str]:
    lock = json.loads(LOCK.read_text())
    repo, revision = weights(data, key, name)
    problems = verify_snapshot(lock, hf_home, repo, revision, full=full)
    if not problems:
        problems += check_context(
            hf_home, repo, revision, variant(data, key, name)["max_model_len"]
        )
    row = model(data, key)
    for filename, expected in (row.get("remote_code_files") or {}).items():
        path = cache_snapshot(hf_home, repo, revision) / filename
        if not path.is_file() or sha256(path) != expected:
            problems.append(
                f"{repo}: remote code {filename} is missing or not the pinned file"
            )
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--matrix", type=Path, default=MATRIX)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("validate")
    commands.add_parser(
        "jobs", help="one line per model x variant: MODEL VARIANT GPUS TIME"
    )
    commands.add_parser("stage-plan", help="JSON list of repository@revision to stage")
    serve = commands.add_parser("serve-args", help="NUL-separated vllm serve arguments")
    serve.add_argument("model")
    serve.add_argument("variant")
    serve.add_argument("--port", type=int, required=True)
    serve.add_argument("--repo-root", type=Path)
    embed = commands.add_parser("embedding-serve-args")
    embed.add_argument("model")
    embed.add_argument("--port", type=int, required=True)
    get = commands.add_parser(
        "get", help="print one field of a variant (model fields too)"
    )
    get.add_argument("model")
    get.add_argument("variant")
    get.add_argument("field")
    verify = commands.add_parser("verify-cache", help="offline check of staged weights")
    verify.add_argument("--hf-home", type=Path, required=True)
    verify.add_argument("--full", action="store_true", help="hash every weight file")
    group = verify.add_mutually_exclusive_group(required=True)
    group.add_argument("--job", nargs=2, metavar=("MODEL", "VARIANT"))
    group.add_argument("--embedding")
    group.add_argument("--all", action="store_true")
    args = parser.parse_args(argv)
    data = load(args.matrix)
    if args.command == "validate":
        print(f"matrix valid: {len(data['models'])} models, {len(jobs(data))} jobs")
    elif args.command == "jobs":
        for job in jobs(data):
            print(job["model"], job["variant"], job["gpus"], job["time_limit"])
    elif args.command == "stage-plan":
        print(json.dumps(stage_plan(data), indent=2))
    elif args.command == "serve-args":
        sys.stdout.write(
            "\0".join(
                serve_args(data, args.model, args.variant, args.port, args.repo_root)
            )
        )
    elif args.command == "embedding-serve-args":
        sys.stdout.write("\0".join(embedding_serve_args(data, args.model, args.port)))
    elif args.command == "get":
        value = (
            served_name(args.model, args.variant)
            if args.field == "served_name"
            else variant(data, args.model, args.variant).get(
                args.field, model(data, args.model).get(args.field)
            )
        )
        print(value if isinstance(value, str) else json.dumps(value))
    elif args.command == "verify-cache":
        lock = json.loads(LOCK.read_text())
        if args.job:
            problems = verify_job(data, args.hf_home, *args.job, full=args.full)
        elif args.embedding:
            row = embedding(data, args.embedding)
            problems = verify_snapshot(
                lock, args.hf_home, row["hf_repo"], row["revision"], full=args.full
            )
        else:
            problems = []
            for entry in stage_plan(data):
                problems += verify_snapshot(
                    lock, args.hf_home, entry["repo"], entry["revision"], full=args.full
                )
            if not problems:
                for job in jobs(data):
                    problems += verify_job(
                        data, args.hf_home, job["model"], job["variant"], full=False
                    )
        for problem in problems:
            print("FAIL", problem, file=sys.stderr)
        print("verify-cache:", "OK" if not problems else f"{len(problems)} problem(s)")
        return 1 if problems else 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
