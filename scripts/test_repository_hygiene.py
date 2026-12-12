"""Regression checks for the publication scanner’s exact fixture rules."""

import unittest

from repository_hygiene import secrets


class RepositoryHygieneTests(unittest.TestCase):
    def test_exact_ergo_mock_token_is_path_scoped(self):
        path = "onesa-ai-platform-backend/tests/test_bedrock_ergo_trial.py"
        fixture = b'TOKEN = "fixture-only-ergo-token"\n'
        self.assertNotIn("credential-assignment", secrets(fixture, path))
        self.assertIn("credential-assignment", secrets(fixture, "app/config.py"))

    def test_changed_ergo_mock_token_is_not_exempt(self):
        path = "onesa-ai-platform-backend/tests/test_bedrock_ergo_trial.py"
        for value in (
            b"fixture-only-ergo-token-extra",
            b"fixture-only-ergo-token:tail",
        ):
            with self.subTest(length=len(value)):
                assignment = b'TOKEN = "' + value + b'"\n'
                self.assertIn("credential-assignment", secrets(assignment, path))

    def test_exact_historical_synthetic_fixture_is_path_scoped(self):
        path = "onesa-ai-platform-backend/tests/test_embedding_service.py"
        fixture = b'        embedding_api_key="synthetic-embedding-key",\n'
        self.assertNotIn("credential-assignment", secrets(fixture, path))
        self.assertIn("credential-assignment", secrets(fixture, "app/config.py"))

    def test_a_changed_embedding_fixture_is_checked_as_a_credential(self):
        path = "onesa-ai-platform-backend/tests/test_embedding_service.py"
        for value in (
            b"synthetic-embedding-key-not-approved",
            b"synthetic-embedding-key:unexpected-tail",
        ):
            with self.subTest(length=len(value)):
                assignment = b'embedding_api_key="' + value + b'",\n'
                self.assertIn("credential-assignment", secrets(assignment, path))

    def test_other_long_credentials_remain_detected_in_test_paths(self):
        credentials = [
            b'embedding_api_key="real-looking-value-that-is-not-a-test-fixture"',
            b'embedding_api_key="test-looking-value-that-is-not-a-placeholder"',
            b'embedding_api_key="example-looking-value-that-is-not-an-example"',
            b'embedding_api_key="real-value-with-replace-in-the-middle"',
        ]
        for credential in credentials:
            with self.subTest(credential_length=len(credential)):
                self.assertIn(
                    "credential-assignment",
                    secrets(
                        credential,
                        "onesa-ai-platform-backend/tests/test_embedding_service.py",
                    ),
                )

    def test_high_entropy_credentials_remain_detected_in_test_paths(self):
        token = bytes(
            (
                82,
                52,
                110,
                100,
                48,
                109,
                75,
                57,
                86,
                55,
                109,
                50,
                81,
                56,
                112,
                53,
                76,
                49,
                120,
                54,
                67,
                51,
                122,
                48,
                66,
                52,
                110,
                56,
                83,
                50,
                119,
                54,
                89,
                57,
            )
        )
        credential = b'embedding_api_key="' + token + b'"'
        self.assertIn(
            "credential-assignment",
            secrets(
                credential, "onesa-ai-platform-backend/tests/test_embedding_service.py"
            ),
        )

    def test_historical_bedrock_fixture_is_scoped_to_its_complete_assignment(self):
        path = "onesa-ai-platform-backend/tests/test_bedrock_ergo_trial.py"
        fixture = b'TOKEN = "fixture-only-ergo-token"\n'
        self.assertEqual(secrets(fixture, path), [])

        for label, name, data in (
            ("other path", "app/config.py", fixture),
            ("changed value", path, fixture.replace(b"ergo-token", b"ergo-token-tail")),
            ("modified line", path, fixture.rstrip() + b" # other assignment\n"),
            ("another value", path, fixture + b'TOKEN = "unapprovedValue81726354"\n'),
        ):
            with self.subTest(label=label):
                self.assertIn("credential-assignment", secrets(data, name))

    def test_explicit_replacement_prefixes_remain_ignored(self):
        for value in (
            b"replace-with-a-provider-key",
            b"replace_with_a_random_token",
            b"replace-if-provider-requires-it",
            b"replace_if_provider_requires_it",
        ):
            credential = b'embedding_api_key="' + value + b'"'
            with self.subTest(prefix=value[:12]):
                self.assertNotIn(
                    "credential-assignment",
                    secrets(credential, ".env.example"),
                )


if __name__ == "__main__":
    unittest.main()
