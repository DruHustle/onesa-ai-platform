"""Stage only independently approved public bytes for a Documents review."""
import hashlib
import io
import json
import os
import re
import stat
import zipfile
from pathlib import Path

import oracle_docs_build as builds


def candidate(root, revision, approved):
    if not re.fullmatch("[0-9a-f]{40}", revision) or not re.fullmatch(
        "[0-9a-f]{64}", approved
    ):
        raise ValueError("Exact revision and approved manifest digest required")
    if root.is_symlink() or not root.is_dir():
        raise ValueError("Expected public build directory")
    manifest = []
    buffer = io.BytesIO()
    size = 0
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(root.rglob("*")):
            rel = path.relative_to(root)
            mode = path.lstat().st_mode
            if any(
                part.startswith(".") or part.lower() in {"internal", "private", "secrets"}
                for part in rel.parts
            ):
                raise ValueError("Nonpublic path")
            if stat.S_ISDIR(mode):
                continue
            if not stat.S_ISREG(mode) or path.stat().st_nlink != 1:
                raise ValueError("Expected regular public file")
            if path.suffix.lower() in {".pem", ".key", ".env", ".map", ".p12"}:
                raise ValueError("Invalid public asset")
            size += path.stat().st_size
            if size > 256 * 1024**2 or len(manifest) >= 20000:
                raise ValueError("Public build exceeds bounds")
            data = path.read_bytes()
            name = rel.as_posix()
            archive.writestr(name, data)
            manifest.append(
                {"path": name, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}
            )
    raw = buffer.getvalue()
    builds.archive_identity(
        raw,
        {
            "name": "onesa-public-docs-production",
            "digest": "sha256:" + hashlib.sha256(raw).hexdigest(),
            "id": 0,
        },
        revision,
    )
    encoded = json.dumps(
        manifest, sort_keys=True, separators=(",", ":"), ensure_ascii=True
    ).encode()
    if hashlib.sha256(encoded).hexdigest() != approved:
        raise ValueError("Public file list or bytes differ from approved manifest")
    return raw, encoded


if __name__ == "__main__":
    temp = Path(os.environ["RUNNER_TEMP"])
    bundle, files = candidate(
        temp / "docs-production-public",
        os.environ["GITHUB_SHA"],
        os.environ["APPROVED_MANIFEST"],
    )
    output = temp / "docs-review"
    output.mkdir(mode=0o700)
    (output / "public.zip").write_bytes(bundle)
    (output / "manifest.json").write_bytes(files)
