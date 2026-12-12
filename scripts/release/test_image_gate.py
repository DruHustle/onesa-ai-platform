"""Check which release image scan metadata can enter the job log."""

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

GATE = Path(__file__).with_name("image_gate.py")


class ImageGateTests(unittest.TestCase):
    def run_report(self, vulnerabilities=(), secrets=()):
        with tempfile.TemporaryDirectory() as work:
            report = Path(work) / "runtime.json"
            report.write_text(
                json.dumps(
                    {
                        "ArtifactName": "synthetic-image",
                        "Results": [
                            {"Vulnerabilities": vulnerabilities, "Secrets": secrets}
                        ],
                    }
                )
            )
            return subprocess.run(
                [sys.executable, str(GATE), str(report)],
                capture_output=True,
                text=True,
                check=False,
            )

    def test_blocker_reports_only_public_advisory_fields(self):
        result = self.run_report(
            vulnerabilities=[
                {
                    "Severity": "HIGH",
                    "VulnerabilityID": "CVE-2026-123456",
                    "PkgName": "example-package",
                    "InstalledVersion": "1.2.3-r0",
                    "FixedVersion": "1.2.3-r1",
                    "Title": "fixture-description-must-stay-out",
                    "PkgPath": "/private/fixture-path-must-stay-out",
                }
            ]
        )
        self.assertEqual(result.returncode, 1)
        record = next(
            json.loads(line.removeprefix("blocking_advisory "))
            for line in result.stdout.splitlines()
            if line.startswith("blocking_advisory ")
        )
        self.assertEqual(
            record,
            {
                "advisory": "CVE-2026-123456",
                "severity": "HIGH",
                "package": "example-package",
                "installed": "1.2.3-r0",
                "fixed": "1.2.3-r1",
            },
        )
        self.assertNotIn("fixture-description-must-stay-out", result.stdout)
        self.assertNotIn("fixture-path-must-stay-out", result.stdout)

    def test_secret_values_and_unrecognized_advisory_ids_stay_out(self):
        result = self.run_report(
            vulnerabilities=[
                {"Severity": "CRITICAL", "VulnerabilityID": "private-fixture-id"}
            ],
            secrets=[{"Match": "synthetic-secret-report-value"}],
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn("secret_findings=1", result.stdout)
        self.assertNotIn("private-fixture-id", result.stdout)
        self.assertNotIn("synthetic-secret-report-value", result.stdout)
        self.assertEqual(self.run_report(secrets=[{}]).returncode, 1)

    def test_nonpackage_metadata_cannot_enter_an_advisory_record(self):
        result = self.run_report(
            vulnerabilities=[
                {
                    "Severity": "CRITICAL",
                    "VulnerabilityID": "GHSA-2m24-2v4r-2m24",
                    "PkgName": "/private/fixture-package-field",
                    "InstalledVersion": "https://example.invalid/fixture-version-field",
                }
            ]
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn("GHSA-2m24-2v4r-2m24", result.stdout)
        self.assertNotIn("fixture-package-field", result.stdout)
        self.assertNotIn("fixture-version-field", result.stdout)

    def test_nonblocking_severity_preserves_pass(self):
        result = self.run_report(
            vulnerabilities=[
                {"Severity": "MEDIUM", "VulnerabilityID": "CVE-2026-123456"}
            ]
        )
        self.assertEqual(result.returncode, 0)
        self.assertNotIn("blocking_advisory", result.stdout)


if __name__ == "__main__":
    unittest.main()
