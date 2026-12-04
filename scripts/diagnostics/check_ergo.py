"""One explicitly authorized Bedrock Ergo request; no app configuration changes."""

import argparse
import asyncio
import json
import os

import httpx
from app.ergo_trial import evaluate


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--live", action="store_true", help="Allow one billable synthetic request"
    )
    options = parser.parse_args()
    if not options.live:
        parser.error("Use --live only when authorized to run a single paid trial")
    token = os.environ.get("AWS_BEARER_TOKEN_BEDROCK", "")
    if not token:
        print(json.dumps({"status": "blocked", "reason": "missing_bedrock_credential"}))
        return 2
    try:
        receipt = asyncio.run(evaluate(token))
    except (TimeoutError, ValueError, httpx.HTTPError):
        # Provider exception text can contain sensitive request or header data.
        print(json.dumps({"status": "failed", "reason": "bedrock_trial_not_qualified"}))
        return 1
    print(json.dumps(receipt, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
