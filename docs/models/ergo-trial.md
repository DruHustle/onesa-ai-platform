# Amazon Ergo 1.0 — isolated provider trial

This experimental client exercises the existing Onesa stream and usage parser
against Bedrock's documented OpenAI-compatible runtime endpoint. It does **not**
select Ergo in the running API, change model metadata, touch any database, change
credentials, or claim production readiness.

- Profile: global.amazon.ergo-1.0 (global cross-region; not EU-only).
- Source endpoint: eu-central-1; text in/text out.
- One synthetic prompt; max completion 8,192 tokens, low reasoning, 90-second total deadline, no retries.
- Compare exact JSON, including integer and boolean types and leading-zero text.
- Require terminal stop, usage and complete stream before emitting a pass.
- No production user content or credential values are emitted or sent from the application.

AWS docs: https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html
and https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions.html .
The runtime does not support GET /models. This trial is not a paid health check.
Before production use, review the following separately:

- Renewable authentication using the approved credential store.
- Region, privacy, budget and quota requirements.
- End-to-end application testing and release approval.

## Run

From the repository root, with the backend dependencies installed (the existing
development environment), run the local protocol tests:

```sh
PYTHONPATH=onesa-ai-platform-backend python -m pytest -q onesa-ai-platform-backend/tests/test_bedrock_ergo_trial.py
```

With a short-lived Bedrock API key already set securely in the local environment
as AWS_BEARER_TOKEN_BEDROCK, and authorization for one small billed request:

```sh
PYTHONPATH=onesa-ai-platform-backend python scripts/diagnostics/check_ergo.py --live
```

Do not paste tokens into chat, commit them, or place them in a command-line
argument. The output is a fixed metrics receipt and estimated uncached cost.
A mocked-transport test is not a live result. The ordinary production provider
and health check remain unchanged.
