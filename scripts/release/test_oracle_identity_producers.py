"""Exercise schema selection through actual producers, with no Docker/provider I/O."""

import copy
import hashlib
import json
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

import oracle_ai_runner as r
import oracle_forward_check as forward
import oracle_identity_rollback as rollback
import oracle_twin_restore as restore
from test_oracle_identity_restore import bundle_fixture


class ProducerTests(unittest.TestCase):
    def exercise(self, profile, schema, *, changed_manifest=False):
        binding, plan, operation, bundle = bundle_fixture()
        plan["migration_revision"] = plan["expected_schema_revision"] = schema
        values = {
            "ONESA_DIGITAL_TWINS_ENABLED": str(profile == "twins").lower(),
            "ONESA_CYBERSECURITY_ENABLED": str(profile == "cybersecurity").lower(),
        }
        commands = []
        rows = copy.deepcopy(bundle["tables"])
        data = b"owned synthetic restore file"
        digest = hashlib.sha256(data).hexdigest()
        if profile == "twins":
            bundle["profile"] = profile
            bundle["tables"] = {name: [] for name in restore.TABLES}
            for table in ["users", "shared_identities"]:
                bundle["tables"][table] = rows[table]
            bundle["tables"]["twin_files"] = [
                {"user_id": rows["users"][0]["id"], "sha256": digest, "size": len(data)}
            ]

        def docker(*args, **kwargs):
            commands.append((args, kwargs))
            if args[0] == "run":
                if "alembic" in args:
                    return b"BEGIN;\n-- synthetic offline schema\nCOMMIT;"
                if "python" in args:
                    return r.canonical(
                        {
                            key: "PASS"
                            for key in [
                                "core_ready",
                                "authentication",
                                "owned_conversation_persistence",
                                "twins_disabled",
                                "cybersecurity_disabled",
                            ]
                        }
                    )
                self.assertIn("--network", args)
                self.assertEqual(args[args.index("--network") + 1], "none")
                return b"synthetic-container"
            if args[0] == "inspect":
                return r.canonical(
                    [
                        {
                            "Config": {
                                "Labels": {"org.onesa.release-operation": operation}
                            },
                            "HostConfig": {"NetworkMode": "none", "PortBindings": {}},
                        }
                    ]
                )
            if args[:2] == ("rm", "-f"):
                return b""
            if args[0] == "exec":
                if "pg_dump" in args:
                    return b"PGDMP synthetic fixture dump"
                if "createdb" in args or "pg_restore" in args:
                    return b""
                if "psql" in args:
                    statement = kwargs["data"].decode()
                    database = args[args.index("-d") + 1]
                    if statement.startswith("SELECT encode(sha256"):
                        return (
                            b"changed"
                            if changed_manifest and "restore" in database
                            else b"same"
                        )
                    if statement.startswith("SELECT json_build_object"):
                        table = statement.split("FROM public.")[1].split()[0]
                        original = bundle["tables"][table]
                        observed = {
                            "count": len(original),
                            "sha256": hashlib.sha256(r.canonical(original)).hexdigest(),
                        }
                        if changed_manifest and "restore" in database:
                            observed["sha256"] = "0" * 64
                        return r.canonical(observed)
                    return b"1"
            self.fail(f"Unexpected synthetic Docker operation: {args[:2]}")

        with tempfile.TemporaryDirectory() as temp, ExitStack() as stack:
            folder = Path(temp)
            (folder / "plan.json").write_text(json.dumps(plan))
            (folder / "restore-fixtures.json").write_text(json.dumps(bundle))
            if profile == "twins":
                target = folder / "restore-files" / rows["users"][0]["id"]
                target.mkdir(parents=True)
                (target / digest).write_bytes(data)
            stack.enter_context(
                patch.object(r, "private", side_effect=lambda p, **kw: Path(p))
            )
            stack.enter_context(
                patch.object(r, "plan_path", return_value=folder / "plan.json")
            )
            stack.enter_context(patch.object(r, "runtime_values", return_value=values))
            stack.enter_context(
                patch.object(
                    r,
                    "trusted_toolchain",
                    return_value={"cli_image": "sha256:" + "e" * 64},
                )
            )
            stack.enter_context(patch.object(r, "docker", side_effect=docker))
            stack.enter_context(patch.object(forward.os, "chown"))
            recovery = stack.enter_context(
                patch.object(
                    restore,
                    "recover_encrypted_file",
                    side_effect=lambda content, _image: content,
                )
            )
            retained = stack.enter_context(patch.object(rollback, "check"))
            producer = forward.check if profile == "foundation" else restore.restore
            receipt = folder / (
                "forward-check-receipt.json"
                if profile == "foundation"
                else "restore-receipt.json"
            )
            if changed_manifest:
                with self.assertRaisesRegex(
                    r.Refused,
                    "RESTORE_CONTENT_DIFFERS|RESTORED_DATABASE_MANIFEST_DIFFERS",
                ):
                    producer(folder, binding, operation)
                self.assertFalse(receipt.exists())
                retained.assert_not_called()
            else:
                result = producer(folder, binding, operation)
                self.assertEqual(result["schema_revision"], schema)
                self.assertEqual(result["production_writes"], 0)
                self.assertEqual(json.loads(receipt.read_text()), result)
                retained.assert_called_once_with(folder, binding, operation, plan)
                if profile != "foundation":
                    self.assertTrue(result["database_manifest_matches"])
                    self.assertTrue(result["file_hashes_match"])
                    self.assertTrue(recovery.called)
                if profile == "twins":
                    self.assertEqual(
                        result["file_manifest"], [{"sha256": digest, "size": len(data)}]
                    )
            migrations = [args for args, _ in commands if "alembic" in args]
            self.assertEqual(len(migrations), 1)
            self.assertEqual(
                migrations[0][-4:],
                (binding["artifact_digest"], "upgrade", schema, "--sql"),
            )
            self.assertTrue(any(args[:2] == ("rm", "-f") for args, _ in commands))
            self.assertFalse((folder / "forward-check-socket").exists())
            self.assertFalse((folder / "restored-fixture-files").exists())

    def test_every_declared_identity_schema_reaches_each_producer_and_receipt(self):
        for schema in r.IDENTITY_SCHEMAS:
            for profile in ["foundation", "twins", "cybersecurity"]:
                with self.subTest(schema=schema, profile=profile):
                    self.exercise(profile, schema)

    def test_native_schema_does_not_weaken_restore_preservation(self):
        for profile in ["foundation", "twins", "cybersecurity"]:
            with self.subTest(profile=profile):
                self.exercise(profile, r.NATIVE_SESSION_SCHEMA, changed_manifest=True)

    def test_forward_refuses_unreviewed_schema_or_a_different_bound_workflow(self):
        binding, plan, _, _ = bundle_fixture()
        for migration, expected, values in [
            ("head", "head", {}),
            ("20261201_unreviewed", "20261201_unreviewed", {}),
            (r.NATIVE_SESSION_SCHEMA, r.IDENTITY_SCHEMA, {}),
            (r.IDENTITY_SCHEMA, r.NATIVE_SESSION_SCHEMA, {}),
            (r.NATIVE_SESSION_SCHEMA, r.MAIL_PRESENTATION_SCHEMA, {}),
            (
                r.NATIVE_SESSION_SCHEMA,
                r.NATIVE_SESSION_SCHEMA,
                {"ONESA_DIGITAL_TWINS_ENABLED": "true"},
            ),
            (
                r.NATIVE_SESSION_SCHEMA,
                r.NATIVE_SESSION_SCHEMA,
                {"ONESA_CYBERSECURITY_ENABLED": "true"},
            ),
        ]:
            plan["migration_revision"] = migration
            plan["expected_schema_revision"] = expected
            with (
                tempfile.TemporaryDirectory() as temp,
                patch.object(r, "read", return_value=plan),
                patch.object(r, "runtime_values", return_value=values),
                patch.object(r, "docker") as docker,
                self.subTest(migration=migration, expected=expected, values=values),
                self.assertRaisesRegex(r.Refused, "EXACT_IDENTITY_FOUNDATION_FORWARD"),
            ):
                forward.check(
                    Path(temp), binding, "00000000-0000-4000-8000-000000000001"
                )
            docker.assert_not_called()


if __name__ == "__main__":
    unittest.main()
