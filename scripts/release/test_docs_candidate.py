import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from docs_candidate import candidate
from oracle_owner import Rejected


class CandidateTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.sha = "1" * 40
        for i in range(100):
            (self.root / f"{i}.html").write_text("sample")
        (self.root / "index.html").write_text(
            '<div class="docs-audience">Public developer documentation</div>'
        )
        (self.root / "generated").mkdir()
        (self.root / "generated/provenance.json").write_text(
            json.dumps(
                dict(
                    revision=self.sha,
                    classification="public",
                    policy_schema_version=1,
                    code_sha256="2" * 64,
                    sources={"guide": "3" * 64},
                    snapshot_sources={},
                    protected_document_sources=None,
                )
            )
        )

    def digest(self):
        rows = [
            dict(
                path=file.relative_to(self.root).as_posix(),
                size=file.stat().st_size,
                sha256=hashlib.sha256(file.read_bytes()).hexdigest(),
            )
            for file in sorted(self.root.rglob("*"))
            if file.is_file()
        ]
        return hashlib.sha256(
            json.dumps(rows, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()

    def test_only_approved_bytes_and_source(self):
        approved = self.digest()
        _, manifest = candidate(self.root, self.sha, approved)
        self.assertEqual(hashlib.sha256(manifest).hexdigest(), approved)
        with self.assertRaises(Rejected):
            candidate(self.root, "a" * 40, approved)
        (self.root / "1.html").write_text("changed")
        with self.assertRaises(ValueError):
            candidate(self.root, self.sha, approved)

    def test_hidden_links_and_wrong_context_fail_even_with_matching_digest(self):
        for file in [".env", "internal", "private.pem"]:
            path = self.root / file
            path.write_text("fixture")
            with self.assertRaises(ValueError):
                candidate(self.root, self.sha, self.digest())
            path.unlink()
        link = self.root / "linked"
        link.symlink_to(self.root / "index.html")
        with self.assertRaises(ValueError):
            candidate(self.root, self.sha, self.digest())
        link.unlink()
        (self.root / "index.html").write_text("staging")
        with self.assertRaises(Rejected):
            candidate(self.root, self.sha, self.digest())
