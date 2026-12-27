# Shared Onesa account — source candidate, 2026-11-02

## Installed AI app sign-in — source candidate, 2026-11-28

`ONESA_NATIVE_CLIENT_ENABLED=false` is the default. The additive
`20261128_native_sessions` migration and exact-source owner qualification are
required before enabling the installed app. Existing browser deployments keep
their current readiness compatibility when this flag is off. Adding the schema
to the owner migration allowlist does not approve a configuration change: the
existing exact schema, retained-image restore, runtime role, source and owner
release checks still apply.

The Expo app sends `Origin: onesaai://native`, omits cookies, refuses redirects,
and stores a short-lived opaque native bearer in platform secure storage. It
starts `POST /api/v1/auth/native/start` with platform, a random state and an S256
PKCE challenge. Only the canonical web origin's `/auth/native?request=<uuid>`
consent page is returned. Reading consent requires browser session and CSRF
proof and binds the displayed account and exact browser session. Explicit
approval revalidates that same authority and returns a one-use code through the
fixed `onesaai://auth/callback` destination. Pending requests last five minutes;
approved codes last at most sixty seconds. No arbitrary callback is accepted.

`POST /api/v1/auth/native/token` checks the original verifier, revalidates the
approving browser's current local and central authority, and atomically consumes
the code. Concurrent exchanges can issue only one session. The bearer hash is
stored in a separate `native_sessions` row linked to a dedicated `auth_sessions`
authority row whose cookie and CSRF preimages are never issued. The server copies
the encrypted central binding only after validation; native clients receive no
central token or browser cookie. A native session made from a renewable managed
sign-in ends when the approving browser session does; both renew the same sign-in, see
[How long a sign-in lasts](#how-long-a-sign-in-lasts). Any other native session is capped
by the approving browser, the issuer's token and the configured session lifetime. Managed
issuer sessions keep the historical account mapping; remote issuer validation keeps an
unconsumed, unexpired code retryable during a temporary
outage. Explicit rejection revokes the approving authority. An uncertain
successful exchange requires a new sign-in.

Native requests use the existing ownership, eligibility, configured issuer checks,
capacity admission, stream cancellation and final persistence fences. The exact
method/path allowlist covers identity readback and the existing Chat, Knowledge,
Agents and Travel APIs. Account administration, browser refresh, shared identity
management, industrial, digital twin, cybersecurity and documentation APIs are
excluded. Native origin alone grants no access; browser and native credentials
cannot substitute for or accompany each other. No CORS exception is introduced.
The native Agents endpoint uses only the default local computation tool registry;
crafted requests cannot invoke optional Knowledge, industrial or cybersecurity
evidence tools through an otherwise permitted route. Existing browser tool policy
remains intact; native Knowledge remains available through its own reviewed APIs.

`POST /api/v1/auth/native/logout` revokes only that native authority and remains
available during an issuer outage. The refresh token it shared with the browser is ended
at the issuer only when no other session of that person still uses it. Existing browser
session controls revoke its
linked authority too. Native logout does not claim central sign-out or revoke a
different device. Native feature activation, signing, physical-device acceptance
and store distribution remain separate exact-source release gates.

This source adds one Company Portal identity for Onesa AI, Drone and Robot.
It is disabled by default. A source merge is not a hosted activation record: the
existing owner-controlled dev → staging → main release, current deployment
receipts and exact-source acceptance remain required. Oracle hosting stays in
place; this change provisions no paid identity service or extra application.

## Managed issuer pilot

`ONESA_IDENTITY_AUDIENCE` opts the existing web entry and API into managed Auth0 code/PKCE. Configure the exact issuer including trailing slash, client ID and secret, registered callback, account UI URL, and verified current/next public JWKS under `ONESA_IDENTITY_PUBLIC_JWKS`. Configure `ONESA_IDENTITY_MAPPING_ISSUER` as the exact historical Portal issuer namespace already holding this installation’s UUID mappings. This field is for database lookups only. The cryptographic issuer remains the managed IdP. The old account map, user IDs, per-user data, disabled-account checks and local credential proof for existing unlinked accounts stay in force.

APIs validate the RS256 resource token for the AI API plus a same-provider, same-subject signed confidential-client ID token. The resource token names the AI API alone, or the AI API and the provider's own UserInfo endpoint, which Auth0 adds to every token requested with `openid` and names after the tenant, also behind a custom domain. A token that names any other API is refused. Issue, code and sign-in times may be up to five seconds ahead of this server; an expiry has no tolerance. The browser flow verifies the stored nonce once. Emails and names come from the signed verified profile. The stable Onesa UUID, explicit `ai` access and scoped role come from the resource token. Administrator access requires a security code from the last eight hours, and sensitive actions a confirmation from the last five minutes. Credentials and the code verifier stay server-side. API restarts can validate still-live sessions using the provisioned JWKS without contacting Identity, until their access token ends. Access tokens longer than five minutes are rejected. Rotate JWKS to include both keys before switching the issuer's signing key. Removing the local host session does not assert global Auth0 logout. Provider tenant setup, actual client enrollment, and release evidence remain environment-specific.

### How long a sign-in lasts

Access tokens last five minutes. The authorization request includes `offline_access`, so
Auth0 may return a rotating refresh token with them. If it does, the server renews the
sign-in by itself; if it does not, the session ends with its first access token, as before.

| Sign-in | Ends |
| --- | --- |
| With a refresh token | `ONESA_IDENTITY_SESSION_DAYS` after sign-in, 30 days by default |
| Administrator, with a refresh token | The same, but at most eight hours after the security code. After about four minutes if Identity does not remember the code, see [before a release](#before-a-release) |
| Without a refresh token | With the access token, and at most after `ONESA_SESSION_HOURS` |

The end is fixed at sign-in. Neither a renewal, a new session cookie from
`/api/v1/auth/refresh` nor a phone session moves it. Cookies end at the same time.

`app/identity_renewal.py` renews inside the normal session check once 60 seconds or less of
the access token are left. Auth0 runs Onesa's sign-in rules again each time, and those ask
Onesa Identity. A removed grant or a blocked account ends the session at the next renewal.

- **Refused:** 401 or 403 with an OAuth error, `invalid_grant`, `access_denied`, a missing or
  unchanged successor, or tokens for another person. Every session of that sign-in ends.
- **Temporary:** a timeout, 429, 5xx, a malformed answer, or a fault in our own client
  registration. The current token is used while it lasts. After that requests answer 503
  `identity_unavailable`, the session stays, and a later request tries again.

An outage of Auth0 or of the network is therefore temporary. An outage of **Onesa Identity**
is not: the sign-in rules then answer `access_denied`, exactly as for a person without
access, and this application cannot tell the two apart. People whose sign-in needs a renewal
in that time are signed out and sign in again afterwards. Keeping them needs a separate
answer from the sign-in rules in the Identity repository. Never treat `access_denied` as
temporary here: it is also how removed access arrives.

Auth0 ends a whole sign-in when a used refresh token is presented again. All sessions of a
person that hold the same refresh token, such as a browser and the phone it approved, are
therefore one family. One renewal runs at a time for each person: requests in a process take
turns, and a PostgreSQL advisory lock covers other processes. After the lock the row is read
again, and the new tokens are written to the whole family and committed at once. Renewals use
their own pool of five connections in each API process, because a waiting request may hold a
connection or a row lock. Take user and session row locks before the family lock, never after.
If the provider's answer to a renewal is lost, that sign-in may end at the next attempt.

A renewal that fails is logged as `identity_renewal` with one fixed `outcome` and no personal
data. `renewals_busy` means that more people renewed at once than there are connections; it
is a temporary problem like the others.

A session check may wait for a renewal, so never call it on the event loop. In an `async`
endpoint use `run_in_threadpool`, and do not keep a row lock while awaiting it.

The refresh token is stored only inside the encrypted `identity_sessions` value. It never
reaches a browser, the app, an error or a log. Sign-out, signing out other sessions, account
deletion and a refused session first end the local session, then delete the stored value, then
end the refresh token at Auth0 if no live session of that person still holds it. The last
step is best effort: an outage never blocks a local sign-out. No database connection or lock
is held while Auth0 is asked. Sign-out does not wait for a running renewal; if that renewal
then finds no session left, it ends its own new token.

A new sign-in or confirmation does the same for the session it replaces and for that person's
ended sessions. A sign-in that waits for an older account to be connected, and never is, ends
when anyone next starts a sign-in after its five minutes.

### Before a release

The order matters. Until step 1 is live, step 2 signs administrators out about four minutes
after they sign in, because their first renewal is refused.

1. In Onesa Identity, set `"factorSession": true` for this product in `RESOURCE_CLIENTS_JSON`.
   Identity then keeps an administrator's security code for eight hours in the same Auth0
   session. Do not set `platformAdmin` on this entry: Identity never keeps the code of a
   person it admits through that setting, so their session here would end after about four
   minutes. Without it, a platform administrator is admitted through their Onesa AI role like
   everyone else.
2. At Auth0, allow offline access for the AI API. Until then every sign-in ends with its first
   access token, as before. Check that refresh tokens rotate, and that the tenant setting
   **Refresh Token Revocation Deletes Grant** is off. If it is on, ending one refresh token
   ends all of that person's: signing out on one device ends the others, and signing in again
   or confirming in the same browser ends the new session about four minutes later.
3. On staging, sign in as an administrator, wait more than five minutes, and use the page
   again. You must still be signed in, and the Auth0 log must show
   `onesa refresh: session named, factor kept`. `session absent` or `factor missing` means that
   administrators will be signed out at every first renewal. Then confirm the sign-in in the
   same browser, wait more than five minutes again, and check that you are still signed in.
4. Do the same as an ordinary user. Then remove that person's access and check that the
   session ends within five minutes.

### Rollback

The stored data stays compatible, but the previous release cannot accept the provider's
current tokens. After a rollback nobody can sign in with a Onesa account until the
application is rolled forward. Prefer a forward fix.

## Account and administration experience

When enabled, the AI entry point offers **Continue with Onesa**, account creation
at the Portal's `/account/register`, and account/access management at `/account`.
The Portal determines which applications an ordinary account may open. A central
global administrator can administer the products after MFA. The AI interface links
administrators to `/account?tab=access`; AI content remains owned by its existing
native user UUID. Administrator status does not expose another user's private
conversations, documents, exports or activity.

The first server render resolves the public sign-in method through the configured
API proxy, without forwarding browser credentials, and with a bounded timeout.
The browser rechecks that method before accepting credential submissions. Native
email/password drafts remain editable during this check. Only an explicit missing
configuration route selects the older native flow; an unavailable or malformed
response keeps sign-in unavailable instead of guessing an authentication mode.

Profile, password, recovery, MFA and product access are managed at the central
account. AI's separate native registration/login/profile/password/recovery paths
refuse credential changes while shared identity is enabled. The settings page
keeps AI export, session controls and AI workspace deletion, with explicit fresh
central confirmation instead of a second application password. Deleting AI
workspace data does not delete the central account or the other products.

An expired workspace opens ordinary sign-in in a separate window and keeps an
unfinished draft in the original window's memory. It polls the local authenticated
identity, without sharing cookies or tokens with window messaging. A different
account clears the old private workspace. Sensitive reauthentication is distinct:
it binds the pending flow to the existing local session and immutable central
subject, requires a password or, for administrators, a security code entered after the
confirmation was started, and rejects account switching or a local session revoked while
confirmation was open.

## Identity and permission boundary

The configured issuer is the existing Company Portal at
`https://<portal-origin>/api/v1/identity`. The independently maintained product
client uses these fixed endpoints:

| Endpoint | Purpose |
| --- | --- |
| `/auth` | Authorization code request with browser state and S256 PKCE |
| `/token` | Confidential code exchange with `client_secret_basic` |
| `/session` | Authenticated current account, entitlement, role and revocation assertion |
| `/revoke` | Token revocation or explicit same-account global sign-out |

The scope is `openid email profile onesa`. Basic client ID and secret are form
encoded before the HTTP Basic envelope, including reserved characters. No discovery
URL or provider redirect is followed. Server calls have a five-second timeout and
64-KiB response limit. Responses are schema checked, including exact issuer/client,
canonical immutable subject UUID, verified email, expiry and actual authentication
time. Unvalidated ID tokens are discarded and never confer identity or roles.

The central opaque token stays on the server. Every authenticated AI request asks
`/session` for current account and application access, with no role cache. Central
account disable, grant/session revocation and entitlement removal therefore deny
subsequent requests. Local session/user state is reread after the provider call, so
an in-flight check does not overlook a concurrent local logout or disable. Existing
origin, session-bound CSRF, disabled-account and object-ownership checks remain.

An active generation also rechecks local user/session authority with its lease.
A bounded server check revalidates the central identity every five seconds,
including while the upstream stream is quiet. Provider generation stays in one
task, with a single-item queue and cancellation-safe cleanup. A final central
check and local user/session locks precede assistant persistence. Revoked,
expired or disabled sessions cannot save a partial assistant response. The
existing output-capacity checks remain in addition to these generation checks.

An MFA-authenticated central `global_admin`, or central AI `admin`, can use AI
administrative capabilities. Existing explicit native user-ID engineering and
cybersecurity grants remain recognized only for a live linked identity with AI
access. These grants never arise from an email match. Privileged engineering and
cybersecurity access additionally requires MFA and actual authentication within
five minutes. Central revocation still denies all application access, including
an otherwise allowlisted local user. Existing central and product rights do not
remove per-record ownership filters.

Sensitive actions require the explicit confirmation flow within the last five minutes, for an
administrator with a security code. That flow requests `prompt=login` and `max_age=0`. It asks for a security code (`acr_values`) only from administrators and,
with the older issuer, from people on the operator lists, because an ordinary account has
no code. The requirement and the start time are kept in the encrypted flow. The callback
accepts only a password or code entered after that start, and never accepts an administrator
without a code, even if the role changed in between.

With managed Auth0 the callback records the confirmation inside the encrypted stored sign-in:
when the password or code was entered, and which of the two it was. Only this record opens a
sensitive action. A renewal and a new session cookie copy it unchanged. A newer `mfa_time`
in a token is not enough, because Identity also reports one for a trusted browser in which
nobody typed a code, and for a sign-in to another product. An ordinary sign-in is not a
confirmation either. The older issuer keeps no such record; there the live `auth_time` of its
own session decides, and a refresh does not move it.

These routes ask for it, through `prove_password`, `require_confirmation` or `require_recent`:

| Route | Why |
| --- | --- |
| `POST /account/export`, `POST /account/delete` | All personal data leaves or is deleted |
| `POST /auth/sessions/revoke-others` | Ends other devices |
| `POST /admin/invitations`, `/admin/invitations/{id}/revoke`, `/admin/access/{id}/revoke` | Access of other people; always with a code |
| `GET /cybersecurity/export` | Security records leave |
| `POST /cybersecurity/sources`, `/sources/{id}/revoke` | Issues or ends a collector credential |
| `POST /cybersecurity/sources/{id}/mappings`, `/policies`, `/baselines` | Changes what is reported as a problem |
| `POST /twins/assets/{id}/sources`, `DELETE /twins/sources/{id}` | Issues or ends a measurement credential |

Operator access to restricted security records needs a confirmation with a code as well. All
other routes work on the person's own content and need only a live session. Until this release
the short session itself was the only protection of the security and equipment routes, so a new
route that hands out credentials, exports records or changes a security setting must be added
here and to `test_security_records_and_credentials_need_a_confirmation`. With AI passwords
instead of Onesa sign-in, the security and equipment routes keep their earlier rules.

## Existing account migration

The `shared_identities` mapping is unique on `(issuer, subject)` and on native user
ID. A first central sign-in with no existing native account creates an AI-owned
user with no usable local password. If verified central email matches an existing
native account, sign-in pauses at **Connect your existing AI account**. The user
must prove that account's existing AI password in a browser-bound, five-minute,
encrypted pending flow. Matching email by itself never links records.

Successful linking preserves the native UUID, password hash, conversations, files,
explicit user-ID grants and ownership. The subject mapping then identifies the
account on later sign-ins independently of an email change. Authenticated UI,
refresh and export metadata use the live central name/email, while existing native
credential records remain intact. Conflicting links,
concurrent code redemption, replay and expired transactions fail closed. There is
no bulk email-based migration and no automatic administrative account creation.
An owner-assisted exceptional recovery policy must be agreed before enabling the
feature for users who cannot prove their old account; do not fabricate an email
ownership shortcut.

## Private configuration and storage

All keys below are server-only. Public browser configuration contains only
`enabled` and the central account URL.

| Key | Default / requirement |
| --- | --- |
| `ONESA_IDENTITY_ENABLED` | `false`; activation requires all remaining values |
| `ONESA_IDENTITY_ISSUER` | Empty; exact HTTPS Portal issuer, no trailing slash |
| `ONESA_IDENTITY_CLIENT_ID` | Empty; dedicated registered AI confidential client |
| `ONESA_IDENTITY_CLIENT_SECRET` | Empty; private client secret, never browser configuration |
| `ONESA_IDENTITY_CALLBACK_URL` | Empty; exact `ONESA_PUBLIC_ORIGIN` plus `/api/v1/auth/onesa/callback` |
| `ONESA_IDENTITY_ENCRYPTION_KEY` | Empty; private Fernet key generated and retained by the owner |
| `ONESA_IDENTITY_SESSION_DAYS` | `30`; 1 to 30. How long a managed sign-in can be renewed; it has no effect without a refresh token |

HTTP issuer/callback URLs are accepted only for explicitly configured loopback
local development/test. Hosted secure-cookie requirements remain unchanged.
Client secrets and encryption keys are excluded from settings representations.

`identity_transactions` stores hashed state/browser proof and encrypted PKCE/link
payloads with expiry. A callback consumes its state before exchanging a code; an
ambiguous network failure cannot retry that code. `identity_sessions` stores the
opaque central token, or the managed token pair with its optional refresh token, encrypted
with Fernet and attaches it to the existing local session. Cookies hold only native
opaque session/CSRF values and a separate
HttpOnly flow binding, with host-only scope. No access token enters browser
storage, redirects, application responses or logs.

Keep the encryption key in the existing approved private secret store and preserve
it with an access-controlled recovery plan. Losing or replacing it invalidates
existing encrypted sessions and pending flows; it does not prove central logout.
Do not print/decrypt tokens while diagnosing a failed session. Local sign-out
remains available if central validation is unavailable: it verifies local Origin
and CSRF, revokes the local row first and clears browser cookies. **Sign out of
Onesa** is confirmed only when the issuer explicitly returns
`all_sessions_revoked: true`. Provider outage, stale token or missing confirmation
shows that local sign-out completed but central sign-out could not be confirmed.

## Additive migration and controlled activation

Revision `20261102_shared_identity` follows `20261026_cybersecurity` and adds only
`shared_identities`, `identity_sessions` and `identity_transactions`. Existing
users and `auth_sessions` columns are unchanged. Readiness requires the new head
when the feature is enabled. The flag-off source accepts preceding supported
schema heads, permitting a separate additive migration before activation.

The embedded owner migration program understands this exact forward revision and
its three DML grants (24 optional-table grants in total). The standalone observer
includes identity mappings/sessions through their owner foreign keys and hashes
all pending transaction rows without fixture exclusions. Backup inspection knows
the new head. Existing outer release profiles and their commissioned target
restrictions are unchanged: an identity activation requires a separately reviewed,
source-bound owner migration/configuration plan, not an old capability-profile
workaround.

Before activation, qualify the Portal issuer and dedicated callback/client, secure
key custody, migration and narrow runtime DML permissions, cross-product account
and entitlement journeys, MFA/reauthentication, explicit linking, central/global
logout and unavailable-provider behavior on staging. Keep the existing source CI,
private hosted checks and production release receipts. Do not access a denied
staging origin by changing request identity or bypassing its access policy.

The migration refuses destructive downgrade. A rollback must be a reviewed forward
plan retaining subject mappings and owned data. Disabling the feature restores
native flows and genuine legacy sessions for accounts that still have native
credentials. Centrally bound sessions return 401 while shared sign-in is disabled,
including when an account has a valid native invitation; a flag rollback never
converts those sessions into unchecked native authority. Newly created
shared-only accounts have no native password. Their access and recovery must be
addressed explicitly before a flag rollback. Do not delete mappings or downgrade
the database as an automatic recovery step.

## Dependency and verification provenance

The only new direct backend dependency is `cryptography==50.0.2`, for authenticated
encryption of server-side token/PKCE material. Its Apache-2.0 OR BSD-3-Clause license
and distribution provenance are published by the [project on PyPI](https://pypi.org/project/cryptography/50.0.2/)
and the [upstream documentation](https://cryptography.io/en/stable/). Existing
`cffi==2.1.1` and `pycparser==3.1` are reused. The hash-locked runtime/development
files preserve all earlier version pins; only cryptography is added. They were
regenerated for Python 3.11 with `uv pip compile` after this environment's Python
3.11 pip-compile network requests failed. Installation and backend validation use
Python 3.11.17; the normal Python/Node native CI remains mandatory.

`tests/test_onesa_identity.py` tests the protocol using an isolated HTTP transport.
`tests/test_shared_identity.py` uses a disposable real PostgreSQL database for
browser binding, linking/ownership, one-use races, central/local revocation,
same-account reauthentication, explicit grants, CSRF and partial sign-out. The
usual migration and standalone observer tests cover the additive revision.
`tests/test_managed_oidc.py` covers the managed tokens. `tests/test_session_renewal.py` runs
sign-in, renewal, sign-out, confirmation and the routes above against the disposable database and
`tests/auth0.py`, a local stand-in with Auth0's token shape, rotation and reuse detection. It
includes two application instances renewing at once. The real Auth0 tenant is not part of
these tests.
`tests/shared-identity.spec.ts` covers localized mobile/keyboard entry, code-flow
start, failure retry, explicit account linking, administration/settings and
in-memory draft recovery. Synthetic local browser results and native hosted
qualification are recorded separately in the build/test guide.
