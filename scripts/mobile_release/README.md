# Internal mobile store pipeline

The repository owns `.github/workflows/mobile-internal-release.yml` and its local
`scripts/mobile_release/` implementation. Pull requests run credential-free native
source and release-contract checks, then generate both native projects and
verify their IDs, callback schemes and transport settings.

Start **Internal mobile store release** on **current main** with the exact reviewed
`source_sha` and a positive `build_number`. Leave **platform** at **validate**
to check the release source, CI results, unit tests and generated projects
without using either store, reserving a build number or accessing signing credentials.
A missing required check blocks validation.

For internal distribution choose an unused counter and start a fresh dispatch
with `android`, `ios` or `both`. Use `android-console` only to prepare a signed
bundle for a first manual Play Console upload. Inspect any prior upload outcome
before a new dispatch. Reruns cannot sign or upload to either store.

For every Android dispatch (`android`, `both` or `android-console`), check this app's
Play Console Publishing overview first: nothing unrelated ready for review and no
other writer. Then set `play_console_reviewed=true`. Without it, or on a re-run, the
Android job stops before any build or signing.

The workflow runs source checks first, then builds, signs, verifies and uploads the
same artifact. Its protected environment is **mobile-internal**, restricted to main.
The committed marketing version and existing app identifiers remain authoritative.
Only the disposable runner checkout receives the supplied native build counter.
Record that counter with the source SHA; the pipeline does not guess a new version
or change the checked-in product version. Existing release, staged acceptance and
hardware gates still apply before dispatch. Internal beta distribution does not
establish public launch or physical-device acceptance.

The source check reads the current `main` reference and check runs with the
workflow's read-only GitHub token on public and private repositories. It leaves
checkout credentials disabled and stops if the reference cannot be confirmed
or has moved since dispatch.

The `requiredChecks` list in `.github/mobile-release.json` names the product CI
checks that must have completed successfully on that exact main SHA. The workflow
reads GitHub check runs with a read-only token before preparation and again before
upload. Only GitHub Actions results from an independent run qualify; a missing,
queued, skipped, cancelled or failed check blocks publication. The release workflow
cannot qualify itself. If path filters omitted a required product workflow on a
new main commit, run that existing qualification workflow for the exact main
commit and inspect its result before dispatching a release.

Packaging snapshots every tracked source file, including backend code, workflows,
lockfiles, file modes and symlinks. Each native preparation step can record changes
only to its named generated project inputs or explicit version counters. All other
tracked changes, staged changes and unexpected untracked source block signing or
upload. The signed receipt binds the prepared-source snapshot digest as well as
the artifact digest; the previous unconditional dirty-tree exception is absent.

## Store identity

Use **Onesa AI** on both stores and both launchers. The Android application ID
and iOS bundle ID must both be `onesa.ai`. Verify the package on the Google Play
draft and the identifier on the Apple distribution profile before uploading.
Keep the `onesaai` sign-in scheme and the existing production API origin.

See `.github/mobile-release.json` for this product's package, Xcode target and app ID.
A mismatched package, version, signing certificate, Apple team or provisioning
profile stops before upload.

## First Google Play upload

Google Play accepts API uploads only after a first bundle has been uploaded in Play
Console. For that first release, dispatch `platform=android-console` with a fresh
Console observation. The job runs the same source, build, signing and recheck gates,
requests no Google credential and uploads nothing. It keeps the verified
`upload.aab` as a direct workflow artifact for seven days. Upload that file to the
internal testing track in Play Console. Later releases use `android` or `both`.

## Protected inputs

Missing values fail preflight with **names only**. Do not place credentials in Git,
workflow inputs, repository variables, command text, artifacts or logs. Configure
values in this repository's protected `mobile-internal` environment.

| Android secret | Purpose |
| --- | --- |
| `ANDROID_PLAY_UPLOAD_KEYSTORE_BASE64` | Base64 bytes of the existing Google Play upload keystore |
| `ANDROID_PLAY_UPLOAD_STORE_PASSWORD` | Its keystore password |
| `ANDROID_PLAY_UPLOAD_KEY_PASSWORD` | The independently confirmed upload-key password |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` | Only for `GOOGLE_PLAY_AUTH_MODE=service_account_json`: service-account key with access to this Play app |

| Android variable | Purpose |
| --- | --- |
| `ANDROID_PLAY_UPLOAD_ALIAS` | Existing upload-key alias |
| `ANDROID_PLAY_UPLOAD_CERT_SHA256` | SHA-256 fingerprint independently read from Play Console |
| `GOOGLE_PLAY_AUTH_MODE` | `workload_identity_federation` (keyless, preferred) or `service_account_json` (default fallback) |
| `GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER` | Federation only: full provider resource, `projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>` |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL` | Federation only: the dedicated Play publisher, `<name>@<project>.iam.gserviceaccount.com` |

With keyless publishing, only the Android job has `id-token: write`. After build,
signing and a second source check, the pinned `google-github-actions/auth` step
exchanges this run's GitHub OIDC token for a 10-minute access token. The token is
scoped to `androidpublisher` for the configured service account, and the step
writes no credential file or environment export. The upload step receives it as
`GOOGLE_PLAY_ACCESS_TOKEN`.

A federation route never falls back to a JSON key: a missing or malformed token
stops the upload. Selecting JSON while federation variables are set, or the
reverse, stops preflight. The build script unsets the OIDC request variables
before running dependency scripts or compilers.

Set up the Google side as follows:
- Restrict the provider's attribute condition to
  `assertion.repository == 'DruHustle/onesa-ai-platform'` and the `main` ref.
- Grant that provider `roles/iam.workloadIdentityUser` on this publisher only.
- Give the publisher access to this Play app only, with release permissions.

The key password is not assumed to equal the store password. An existing direct APK
`android-distribution` key is not automatically the Play upload key. No replacement
key, reset request, certificate or new store record is generated. The unsigned AAB
must have no signer; the signed output must match the pinned upload certificate and
pass strict signature and bundle validation. React Native ARM64 libraries must meet
16 KB load alignment. CI-only Gradle limits are 4 GiB and two workers; normal project
settings are unchanged.

For Capacitor, both the AAB and exported IPA must contain the existing app ID,
the pinned customer API origin, a nonempty bundled index and every JavaScript
entry that index references. Missing or stale assets, a different origin and a
remote WebView URL stop before upload. Expo IPA validation still requires its
nonempty standalone JavaScript bundle.

| Apple secret | Purpose |
| --- | --- |
| `APPLE_DISTRIBUTION_P12_BASE64` | Existing Apple Distribution certificate with its private key |
| `APPLE_DISTRIBUTION_P12_PASSWORD` | Password protecting that P12 |
| `APPLE_PROVISIONING_PROFILE_BASE64` | Existing exact-app App Store distribution profile |
| `APP_STORE_CONNECT_PRIVATE_KEY` | Existing App Store Connect API private key in PEM/P8 form |

| Apple variable | Purpose |
| --- | --- |
| `APPLE_TEAM_ID` | Existing enrolled team identifier |
| `APPLE_DISTRIBUTION_CERT_SHA256` | Independently verified distribution certificate fingerprint |
| `APP_STORE_CONNECT_KEY_ID` | Existing API key identifier |
| `APP_STORE_CONNECT_ISSUER_ID` | Existing API issuer UUID |
| `APP_STORE_CONNECT_APP_ID` | Existing numeric app record ID |
| `APP_STORE_CONNECT_INTERNAL_GROUP_ID` | Existing internal TestFlight group for that app |

The Apple profile must be unexpired, name the exact bundle ID, contain the pinned
certificate, forbid development debugging and have no device/ad-hoc or enterprise
scope. App ID prefixes can differ from team IDs. Manual signing applies only to the
app target; Pods retain their own build configuration. No automatic provisioning,
new certificate issuance or signing-key export occurs. An ephemeral keychain and
profile are removed in `finally`, including handled interruption, and the hosted
runner's temporary release material is removed after artifact retention.

The macOS runner requires Xcode 26+, CocoaPods and its `xcodeproj` Ruby dependency,
and an altool version supporting `--p8-file-path`; missing tooling fails closed.
Only the IPA/AAB and a sanitized source/version/hash receipt are retained for seven
days. Provisioning/keychain files, P12/P8/keystore files, passwords and provider
responses are never added to artifacts.

## Provider behavior and recovery

Google Play requires its existing app record, initial console setup, Play App
Signing/upload certificate and internal track. The helper creates one edit, checks
existing tracks, uploads the hash-bound bundle, changes **only internal**, validates,
and commits with `changesInReviewBehavior=ERROR_IF_IN_REVIEW`. It does not replace
production/closed tracks, cancel another review, retry a failed commit, or fall back
to a public track. A known precommit failure attempts to delete only its owned edit.
A commit with an unknown response stays explicitly unknown for console inspection.

An edit commit can also submit unrelated Console changes that are ready for review.
Before every Android or `both` dispatch, inspect this app's Publishing overview and
confirm there are no unrelated ready-for-review changes and no concurrent Console
or API writer. Set the false-default `play_console_reviewed` input to true only
after that fresh observation. The helper checks it before OAuth, provider calls,
or receipt changes and does not save the acknowledgement in a receipt or reuse a
repository variable. It also requires `GITHUB_RUN_ATTEMPT=1`: inspect any previous
outcome and start a new dispatch with a fresh Console observation instead of
rerunning release jobs. The existing `ERROR_IF_IN_REVIEW` commit behavior remains
required; the Console observation also covers changes still ready for review.
These Play checks do not apply to an iOS-only dispatch.

Apple requires approved API access, the existing app and an existing **internal**
TestFlight group. The helper checks the app's bundle ID and group ownership before
upload. It validates/uploads with Apple's CLI, waits up to 30 minutes for the exact
marketing/build version to process, and assigns that build to the verified internal
group. It creates no groups/testers/invitations and makes no public App Review
submission. Apple export-compliance/account-policy requirements may still block
processing or assignment and must be resolved in the owner's account.

A group with TestFlight's **automatic distribution** already receives every processed
build. The helper reads that setting, sends no assignment for such a group and records
`internal-testflight-automatic`. For other groups it sends the assignment once and
records `internal-testflight-assigned`. If Apple refuses it, the release passes only when
Apple lists the group on that exact build. Otherwise the build is already uploaded:
add it to the group in TestFlight and do not upload it again.

A duplicate version or uncertain upload is not an instruction to choose another
counter and retry blindly. Inspect the recorded artifact digest and exact build in
the provider console first. `upload-started-outcome-unknown` is a failure state, not
proof of publication. Preserve the receipt and complete observation before starting
another upload. Store-side processing, tester eligibility and installation are
separate from a successful upload/track commit.

An Apple upload CLI nonzero exit, timeout or handled interruption is explicitly an
unknown provider outcome. Its receipt remains unknown, temporary API-key files are
removed, and the helper makes no second upload attempt. Generic tool failures do
not claim that no upload occurred.

## Verification

Run `python3 -m unittest discover -s scripts/mobile_release -p 'test_*.py'` and
`python3 scripts/mobile_release/release.py contract` at the root. Tests use synthetic
provider fixtures, temporary signing keys and real OpenSSL signature verification;
they never contact stores or use account credentials. The workflow additionally
installs the native package's committed lockfile, runs its tests/typecheck, and
compiles the actual release for the selected platform before signature validation.

The workflow source and credential-free regressions do **not** establish a signed
or store-accepted release. A successful run must supply the signed artifact digest,
provider receipt, processed internal build/track and installed-device acceptance.
Keep payment wallets, physical controllers, carrier services and other product
capabilities under their existing commissioning gates.

References: [Apple upload guidance](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/),
[Google edits](https://developers.google.com/android-publisher/edits),
[Google bundle upload](https://developers.google.com/android-publisher/api-ref/rest/v3/edits.bundles/upload),
[Google commit review behavior](https://developers.google.com/android-publisher/api-ref/rest/v3/edits/commit).
