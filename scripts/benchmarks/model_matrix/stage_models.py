"""Download every pinned repository@revision into a Hugging Face cache and verify it.

Run where huggingface.co is reachable: the MN5 login node if it has outbound access,
otherwise any workstation, followed by rsync to the transfer node (see README).
Needs `huggingface_hub` (free; `python3 -m pip install --user huggingface_hub`).
Gated repositories need HF_TOKEN in the environment of the account that accepted
their licences; the token is read by huggingface_hub and never printed or stored.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import matrix


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--hf-home", type=Path, required=True, help="cache root (HF_HOME)"
    )
    parser.add_argument("--only", action="append", help="repository id; repeatable")
    parser.add_argument("--dry-run", action="store_true", help="print the plan only")
    parser.add_argument("--workers", type=int, default=8)
    args = parser.parse_args(argv)
    data = matrix.load()
    lock = json.loads(matrix.LOCK.read_text())
    plan = [
        row
        for row in matrix.stage_plan(data)
        if not args.only or row["repo"] in args.only
    ]
    total = sum(
        lock["repositories"][f"{row['repo']}@{row['revision']}"]["staged_bytes"]
        for row in plan
    )
    print(f"{len(plan)} repositories, {total / 1e9:.1f} GB to {args.hf_home / 'hub'}")
    gated = [row for row in plan if row["gated_upstream"]]
    for row in plan:
        mark = " (licence acceptance needed upstream)" if row["gated_upstream"] else ""
        print(
            f"  {row['repo']}@{row['revision'][:12]} for {', '.join(row['for'])}{mark}"
        )
    if args.dry_run:
        return 0
    if gated and not os.environ.get("HF_TOKEN"):
        print(
            "HF_TOKEN is not set; gated repositories will fail. Accept their licences on "
            "huggingface.co, create a read token and export HF_TOKEN in this shell only.",
            file=sys.stderr,
        )
    try:
        from huggingface_hub import snapshot_download
    except ImportError:
        print(
            "Install huggingface_hub first (see the module docstring)", file=sys.stderr
        )
        return 2
    failures = []
    for row in plan:
        try:
            snapshot_download(
                repo_id=row["repo"],
                revision=row["revision"],
                cache_dir=str(args.hf_home / "hub"),
                ignore_patterns=matrix.STAGE_IGNORE,
                max_workers=args.workers,
            )
        except Exception as error:  # noqa: BLE001 - report every repository, then fail
            failures.append(f"{row['repo']}: download failed ({type(error).__name__})")
            continue
        problems = matrix.verify_snapshot(
            lock, args.hf_home, row["repo"], row["revision"], full=True
        )
        failures += problems
        print(("OK   " if not problems else "FAIL ") + row["repo"], flush=True)
    for failure in failures:
        print("FAIL", failure, file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
