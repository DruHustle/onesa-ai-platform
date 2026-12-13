"""Credential-free checks for the AI app's store workflow."""

import json
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import release


class NativePipelineTests(unittest.TestCase):
    def test_approved_identity_is_pinned_on_both_clients(self):
        config = release.load_config()
        self.assertEqual(config["appId"], "eu.onesa.ai")
        self.assertEqual(config["scheme"], "OnesaAI")
        self.assertEqual(config["xcodeContainer"], "ios/OnesaAI.xcworkspace")
        for folder in (config["mobilePath"], "onesa-ai-platform-frontend/mobile"):
            expo = json.loads((release.ROOT / folder / "app.json").read_text())["expo"]
            self.assertEqual(expo["name"], "Onesa AI")
            self.assertEqual(expo["android"]["package"], config["appId"])
            self.assertEqual(expo["ios"]["bundleIdentifier"], config["appId"])
            self.assertEqual(expo["scheme"], "onesaai")
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / ".github/mobile-release.json"
            path.parent.mkdir()
            for bad in ("onesa", "onesa.other", "eu.onesa.other", "onesa.ai", "eu.onesa.ai.debug"):
                path.write_text(json.dumps({**config, "appId": bad}))
                with self.assertRaisesRegex(ValueError, "Expected the Onesa AI"):
                    release.load_config(Path(temp))

    def test_validation_cannot_reach_either_store_job(self):
        workflow = (
            release.ROOT / ".github/workflows/mobile-internal-release.yml"
        ).read_text()
        qualify, publish_jobs = workflow.split("\n  android:\n")
        self.assertNotIn("secrets.", qualify)
        self.assertNotIn("environment: mobile-internal", qualify)
        self.assertIn("release.py source --source-sha", qualify)
        self.assertIn("node scripts/check-native-projects.mjs", qualify)
        for job in publish_jobs.split("\n  ios:\n"):
            condition = next(
                line for line in job.splitlines() if line.startswith("    if:")
            )
            for required in (
                "github.event_name == 'workflow_dispatch'",
                "github.repository == 'DruHustle/onesa-ai-platform'",
                "github.ref == 'refs/heads/main'",
            ):
                self.assertIn(required, condition)
            self.assertIn("needs: qualify", job)
            self.assertIn("environment: mobile-internal", job)
            self.assertLess(
                job.index('test "$GITHUB_RUN_ATTEMPT" = 1'), job.index("secrets.")
            )
            self.assertLess(job.index("release.py source"), job.index("secrets."))

    def test_native_and_release_jobs_run_on_the_same_source_changes(self):
        for name in ("native-projects", "mobile-internal-release"):
            workflow = (release.ROOT / f".github/workflows/{name}.yml").read_text()
            for source in (
                "onesa-ai-platform-frontend/apps/mobile/**",
                "onesa-ai-platform-frontend/packages/api-client/**",
                "docs/api/openapi.json",
                ".github/workflows/native-projects.yml",
                ".github/workflows/mobile-internal-release.yml",
                ".github/mobile-release.json",
                "scripts/mobile_release/**",
            ):
                self.assertEqual(workflow.count(f"- '{source}'"), 2, (name, source))

    def test_android_signing_is_configured_before_variant_creation(self):
        script = (release.ROOT / "scripts/mobile_release/build.sh").read_text()
        hook = script.split("<<'GRADLE'\n")[1].split("\nGRADLE")[0]
        self.assertIn("gradle.parent == null", hook)
        self.assertIn("p.path == ':app'", hook)
        self.assertIn("withPlugin('com.android.application')", hook)
        self.assertLess(hook.index(".finalizeDsl"), hook.index("signingConfig = null"))
        self.assertLess(
            hook.index("signingConfig = null"), hook.index("projectsEvaluated")
        )

    def test_empty_android_javascript_is_not_a_standalone_app(self):
        config = release.load_config()
        record = {"version": "1.2.3", "buildNumber": "17"}
        manifest = f"""<manifest xmlns:android="http://schemas.android.com/apk/res/android"
            package="{config["appId"]}" android:versionName="1.2.3" android:versionCode="17">
            <uses-sdk android:targetSdkVersion="37"/><application/></manifest>"""
        with (
            tempfile.TemporaryDirectory() as folder,
            patch.dict(os.environ, {"BUNDLETOOL_JAR": "fixture.jar"}),
            patch("release.command", return_value=manifest.encode()),
        ):
            bundle = Path(folder) / "fixture.aab"
            for payload in (None, b"", b"synthetic Hermes"):
                with zipfile.ZipFile(bundle, "w") as archive:
                    if payload is not None:
                        archive.writestr("base/assets/index.android.bundle", payload)
                # Only a nonempty payload can reach the independent native library check.
                reason = (
                    "ARM64 native payload missing"
                    if payload
                    else "JavaScript missing or empty"
                )
                with (
                    self.subTest(payload=payload),
                    self.assertRaisesRegex(ValueError, reason),
                ):
                    release.inspect_aab(bundle, config, record, unsigned=True)
