"""Gate current Trivy JSON results; do not suppress unfixed vendor findings."""

import argparse
import json
import re
from collections import Counter
from pathlib import Path


def public_advisory(vulnerability):
    advisory = vulnerability.get("VulnerabilityID")
    if not isinstance(advisory, str) or not re.fullmatch(
        r"CVE-[0-9]{4}-[0-9]{4,10}|GHSA-(?:[a-z0-9]{4}-){2}[a-z0-9]{4}", advisory
    ):
        return None
    summary = {"advisory": advisory, "severity": vulnerability["Severity"]}
    for key, field, pattern in (
        (
            "package",
            "PkgName",
            r"(?:@[a-z0-9][a-z0-9._-]{0,40}/)?[A-Za-z0-9][A-Za-z0-9._+-]{0,79}",
        ),
        ("installed", "InstalledVersion", r"[0-9][A-Za-z0-9.:+~_-]{0,63}"),
        ("fixed", "FixedVersion", r"[0-9][A-Za-z0-9.:+~_-]{0,63}"),
    ):
        value = vulnerability.get(field)
        if isinstance(value, str) and re.fullmatch(pattern, value):
            summary[key] = value
    return summary


parser = argparse.ArgumentParser()
parser.add_argument("reports", nargs="+", type=Path)
args = parser.parse_args()
failed = False
for path in args.reports:
    report = json.loads(path.read_text())
    if not report.get("Results") or not report.get("ArtifactName"):
        raise SystemExit("Incomplete scanner report: " + str(path))
    vulnerabilities = [
        vulnerability
        for result in report["Results"]
        for vulnerability in result.get("Vulnerabilities", [])
    ]
    counts = Counter(vulnerability["Severity"] for vulnerability in vulnerabilities)
    secret_count = sum(len(r.get("Secrets", [])) for r in report["Results"])
    print(path.name, json.dumps(dict(counts)), "secret_findings=" + str(secret_count))
    for vulnerability in vulnerabilities:
        if vulnerability["Severity"] in {"HIGH", "CRITICAL"}:
            summary = public_advisory(vulnerability)
            if summary is not None:
                print("blocking_advisory", json.dumps(summary, sort_keys=True))
    failed |= bool(counts["HIGH"] or counts["CRITICAL"] or secret_count)
raise SystemExit(1 if failed else 0)
