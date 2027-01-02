---
description: "Troubleshoot Onesa AI Platform startup failures, mock responses and sign-in errors. Check Docker services, model configuration and session settings."
---

# Troubleshooting

## Application unavailable
Inspect docker compose ps. Database readiness and migrations precede API readiness. Preserve volumes during restart.

## Mock response
Fresh installs default to mock. Model configuration and installed weights must be explicitly qualified; changing UI language does not select a model.

## Unauthorized or CSRF rejected
Use the configured application Origin, valid session and matching CSRF header. Reauthenticate after expiry. Never bypass the checks.

## Empty knowledge result
Use owned document IDs and an indexed embedding version. The current lexical baseline is sensitive to terminology.

## Stream interrupted
Treat missing message_end as incomplete. Read the conversation before you retry: after a lost connection the service may still have finished and saved the answer. Otherwise retry after release of the active generation. An answer that only reached its length limit is saved and marked as shortened; choose Continue below it, or ask a follow-up question, to read on.

## Travel provider unavailable
Live provider integrations are absent. A model itinerary is not verified live inventory.

## Internal portal denied
Only authorized engineering user IDs receive internal access. Contact the local operator; hiding links is not authorization.
