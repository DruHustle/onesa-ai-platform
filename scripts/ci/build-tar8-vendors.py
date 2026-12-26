"""Reproduce the patched owner tool packages from pinned upstream archives.

Covers the six tar-8 consumers and the separately recorded security patches.

This never installs or executes a dependency. Supply the original npm archives
in --upstream-dir as <slug>.tgz. Default mode verifies the checked-in outputs;
--write explicitly regenerates them and their output hashes for source review.
"""

import argparse
import base64
import gzip
import hashlib
import io
import json
import subprocess
import tarfile
import tempfile
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[2]
MANIFESTS = (
    ROOT / "infra/oracle/tar8-patches/UPSTREAM.json",
    ROOT / "infra/oracle/security-patches/UPSTREAM.json",
)


def archive_bytes(directory):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.PAX_FORMAT) as archive:
        for path in sorted(p for p in directory.rglob("*") if p.is_file()):
            data = path.read_bytes()
            entry = tarfile.TarInfo("package/" + path.relative_to(directory).as_posix())
            entry.size = len(data)
            entry.mode = path.stat().st_mode & 0o777
            entry.mtime = 0
            entry.uid = entry.gid = 0
            archive.addfile(entry, io.BytesIO(data))
    result = io.BytesIO()
    # GzipFile fixes the OS byte too, unlike older gzip.compress(mtime=0).
    with gzip.GzipFile(
        filename="", fileobj=result, mode="wb", mtime=0, compresslevel=9
    ) as output:
        output.write(raw.getvalue())
    return result.getvalue()


def reproduce(spec, upstream, tar):
    data = (upstream / (spec["slug"] + ".tgz")).read_bytes()
    assert len(data) == spec["archive_bytes"]
    assert hashlib.sha256(data).hexdigest() == spec["archive_sha256"]
    assert (
        "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode()
        == spec["integrity"]
    )
    patch = ROOT / spec["patch"]
    assert hashlib.sha256(patch.read_bytes()).hexdigest() == spec["patch_sha256"]
    with tempfile.TemporaryDirectory(prefix="onesa-tar8-reproduce-") as temporary:
        directory = Path(temporary)
        count = size = 0
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
            for entry in archive:
                path = PurePosixPath(entry.name)
                assert path.parts[0] == "package" and not path.is_absolute()
                assert ".." not in path.parts
                if entry.isdir():
                    continue
                assert entry.isfile() and entry.size <= 16 * 1024 * 1024
                count += 1
                size += entry.size
                assert count <= 5000 and size <= 80 * 1024 * 1024
                target = directory / Path(*path.parts[1:])
                assert not target.exists()
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(archive.extractfile(entry).read())
                target.chmod(entry.mode & 0o777)
        assert count == spec["files"] and size == spec["expanded_bytes"]
        for entry in spec["licenses"]:
            assert (
                hashlib.sha256((directory / entry["path"]).read_bytes()).hexdigest()
                == entry["sha256"]
            )
        # The source patch is explicit, reviewed, and itself hash-bound.
        subprocess.run(
            ["git", "apply", "--unidiff-zero", "--check", str(patch)],
            cwd=directory,
            check=True,
        )
        subprocess.run(
            ["git", "apply", "--unidiff-zero", str(patch)], cwd=directory, check=True
        )
        package = json.loads((directory / "package.json").read_text())
        assert package["name"] == spec["name"]
        assert package["version"] == spec["version_patched"]
        assert package["dependencies"].get("tar") == tar
        for entry in spec["licenses"]:
            assert (
                hashlib.sha256((directory / entry["path"]).read_bytes()).hexdigest()
                == entry["sha256"]
            )
        return archive_bytes(directory)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--upstream-dir", type=Path, required=True)
    parser.add_argument("--write", action="store_true")
    args = parser.parse_args()
    for source in MANIFESTS:
        manifest = json.loads(source.read_text())
        tar = manifest.get("tar", {}).get("version")
        for spec in manifest["packages"]:
            data = reproduce(spec, args.upstream_dir.resolve(), tar)
            output = ROOT / spec["output"]
            sha = hashlib.sha256(data).hexdigest()
            integrity = (
                "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode()
            )
            if args.write:
                output.write_bytes(data)
                spec.update(
                    output_sha256=sha,
                    output_integrity=integrity,
                    output_bytes=len(data),
                )
            else:
                assert data == output.read_bytes(), spec["name"]
                assert sha == spec["output_sha256"]
                assert integrity == spec["output_integrity"]
            print(f"{spec['name']}: {sha}")
        if args.write:
            source.write_text(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    main()
