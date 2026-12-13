# Industrial Investigation — jury and design-partner demonstration access

This procedure gives a named external evaluator (for example the AI Champions BW 2027
jury, through Baden-Württemberg International) a working Industrial Investigation
demonstration on normal production without a Vercel SSO wall, without a shared owner
session and without any customer data. It applies the per-account allowlist
`ONESA_INDUSTRIAL_DEMO_USER_IDS` added alongside the existing global switch
`ONESA_INDUSTRIAL_DEMO_ENABLED`.

## What the evaluator sees

- Entry: `https://platform.onesa.eu/industrial` after signing in with their own Onesa
  account. The navigation shows Industrial only for allowlisted accounts; every other
  account receives the same `industrial_demo_disabled` 404 as a disabled deployment.
- Data: the versioned synthetic fixture `onesa-industrial-synthetic-v1` (two
  demonstration assets, seven scenarios: `reference`, `no_stops`, `overlap`,
  `boundary`, `open_event`, `stale`, `conflict`). No machine, PLC, MES, ERP or CMMS
  connection exists; the synthetic label is shown in the workspace.
- Workflow: deterministic facts and coverage, then model hypotheses that must cite an
  admissible reference inside the selected asset and window, abstention with the next
  evidence step when evidence is insufficient, an editable internal draft and a logged
  review decision. Nothing is sent to a maintenance system and nothing actuates.
- Generation: the production provider and its per-account daily allowance
  (`ONESA_CLOUDFLARE_DAILY_NEURON_LIMIT`) apply. A timeout, quota refusal or invalid
  citation is recorded as a failed attempt, never shown as an explanation.

The five-minute walkthrough in [INDUSTRIAL_EVALUATION](INDUSTRIAL_EVALUATION.md) is the
suggested order: reference scenario 09:00–10:00 UTC on 20 October 2026 (three stops,
twelve minutes), then `open_event` (incomplete duration as a lower bound, abstention).

## Operator procedure

1. **Account.** The evaluator creates their own account through *Create account* on
   `platform.onesa.eu` (Onesa Identity), or receives an invitation through the existing
   invitation flow when `ONESA_REGISTRATION_MODE=invitation`. Never create a password for
   someone else and never share an existing session.
2. **User id.** Read the account's UUID from the signed-in `GET /api/v1/auth/me`
   response or from the `users` table by e-mail. Record who requested access, for which
   purpose and until when, as for any access grant.
3. **Configuration.** In the production API environment set
   `ONESA_INDUSTRIAL_DEMO_ENABLED=true` and `ONESA_INDUSTRIAL_DEMO_USER_IDS=["<uuid>"]`
   (JSON list, at most 20 entries). Leave `ONESA_INDUSTRIAL_IMPORT_ENABLED=false`; the
   jury evaluates the bundled fixture, not uploads. Roll out through the normal API
   release path (the schema revision already contains the Industrial tables, so no
   migration runs); a plain container recreate with the new environment is enough when
   the image is unchanged.
4. **Verification.** Signed in as the allowlisted account,
   `GET /api/v1/industrial/assets` answers 200 with `"synthetic": true` and two items; as
   any other account it answers 404 `industrial_demo_disabled`. Open `/industrial`,
   select *Demonstration press*, `reference`, 09:00–10:00 UTC on 2026-10-20, and confirm
   facts show three stops and 720 seconds before any generation.
5. **Hand-over.** Send the evaluator the entry address and the walkthrough; do not send
   credentials. Note the end date of the evaluation.
6. **Removal.** Remove the UUID from `ONESA_INDUSTRIAL_DEMO_USER_IDS` (or set
   `ONESA_INDUSTRIAL_DEMO_ENABLED=false`) and recreate the API container. Saved
   investigations stay owned by the account and are covered by the normal account export
   and deletion flows.

## Boundaries that stay in force

- Synthetic data only. Customer or partner data needs its own rights, processor and
  retention decisions before anything is imported.
- No write path to machinery or maintenance systems exists in this product, and the
  allowlist grants none.
- The protected isolated demo at `industrial-demo.onesa.eu` keeps its own identity and
  acceptance record; this procedure does not replace or reopen it.
