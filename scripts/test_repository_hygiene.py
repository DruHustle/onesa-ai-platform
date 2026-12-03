"""Guard the narrow public fixture exception in the publication scanner."""

import unittest

from scripts import repository_hygiene as hygiene


class PublicationFixtureTests(unittest.TestCase):
    PATH = "onesa-ai-platform-backend/tests/test_embedding_service.py"
    FIXTURE = b'        embedding_api_key="synthetic-embedding-key",\n'

    def test_historical_public_synthetic_value_is_not_a_secret(self):
        self.assertEqual(hygiene.secrets(self.FIXTURE, self.PATH), [])

    def test_changed_fixture_still_requires_review(self):
        changed = b'embedding_api_key="synthetic-embedding-key-not-approved"\n'
        self.assertIn("credential-assignment", hygiene.secrets(changed, self.PATH))

    def test_fixture_prefix_with_other_data_still_requires_review(self):
        changed = b'embedding_api_key="synthetic-embedding-key:unexpected-tail",\n'
        self.assertIn("credential-assignment", hygiene.secrets(changed, self.PATH))

    def test_fixture_literal_in_other_source_still_requires_review(self):
        other_path = "onesa-ai-platform-backend/app/config.py"
        self.assertIn(
            "credential-assignment", hygiene.secrets(self.FIXTURE, other_path)
        )

    def test_historical_bedrock_fixture_is_scoped_to_its_complete_assignment(self):
        path = "onesa-ai-platform-backend/tests/test_bedrock_ergo_trial.py"
        fixture = b'TOKEN = "fixture-only-ergo-token"\n'
        self.assertEqual(hygiene.secrets(fixture, path), [])

        for label, name, data in (
            ("other path", self.PATH, fixture),
            ("changed value", path, fixture.replace(b"ergo-token", b"ergo-token-tail")),
            ("modified line", path, fixture.rstrip() + b" # other assignment\n"),
            ("another value", path, fixture + b'TOKEN = "unapprovedValue81726354"\n'),
        ):
            with self.subTest(label=label):
                self.assertIn("credential-assignment", hygiene.secrets(data, name))

    def test_realistic_long_credential_still_requires_review(self):
        actual = b'embedding_api_key="actualValue1234567890ABCDEFG"\n'
        self.assertIn("credential-assignment", hygiene.secrets(actual, self.PATH))


if __name__ == "__main__":
    unittest.main()
