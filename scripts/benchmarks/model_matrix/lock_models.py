"""Regenerate models.lock.json: every file of each pinned repository@revision.

Needs network access to huggingface.co. Reads an optional token from HF_TOKEN for
gated repositories and never prints or stores it. Re-run only when the matrix is
re-pinned; the committed lock is what staged weights are verified against offline.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import matrix

API = "https://huggingface.co/api/models/{repo}/tree/{revision}?recursive=true"


def tree(repo: str, revision: str) -> list[dict]:
    url = API.format(repo=repo, revision=urllib.parse.quote(revision, safe=""))
    headers = {"Accept": "application/json", "User-Agent": "onesa-model-matrix-lock/1"}
    token = os.environ.get("HF_TOKEN")
    if token:
        headers["Authorization"] = "Bearer " + token
    request = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(request, timeout=60) as response:
        rows = json.load(response)
    files = []
    for row in rows:
        if row.get("type") != "file":
            continue
        lfs = row.get("lfs") or {}
        item = {"path": row["path"], "size": row["size"]}
        if lfs.get("oid"):
            item["sha256"] = lfs["oid"]
        else:
            item["git_oid"] = row["oid"]
        files.append(item)
    return sorted(files, key=lambda item: item["path"])


def main() -> int:
    data = matrix.load()
    repositories = {}
    for entry in matrix.stage_plan(data):
        files = tree(entry["repo"], entry["revision"])
        staged = [item for item in files if matrix.needed(item["path"])]
        repositories[f"{entry['repo']}@{entry['revision']}"] = {
            "staged_bytes": sum(item["size"] for item in staged),
            "files": files,
        }
        print(
            entry["repo"],
            round(
                repositories[f"{entry['repo']}@{entry['revision']}"]["staged_bytes"]
                / 1e9,
                2,
            ),
            "GB",
        )
    lock = {
        "schema_version": 1,
        "generated_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat(),
        "source": "Hugging Face tree API (LFS sha256, git blob sha1 for small files)",
        "stage_ignore": matrix.STAGE_IGNORE,
        "total_staged_bytes": sum(row["staged_bytes"] for row in repositories.values()),
        "repositories": repositories,
    }
    matrix.LOCK.write_text(json.dumps(lock, indent=1) + "\n")
    print("total", round(lock["total_staged_bytes"] / 1e9, 1), "GB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
