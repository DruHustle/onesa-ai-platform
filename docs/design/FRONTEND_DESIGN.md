# Frontend design

One Next.js App Router application provides `/`, `/knowledge`, `/agents`, `/travel`
and the protected, feature-flagged synthetic `/industrial` workspace.
The Chat page owns session discovery, auth form, conversation selection/history,
streaming state, abort controller, document selection, and error/retry UI. FeatureShell
shares navigation for document/tool/trip screens. lib/api reads the CSRF cookie and uses
same-origin requests; credentials are never stored in localStorage.

SSE parsing incrementally decodes UTF-8, buffers complete event frames and requires
message_end for success. Interrupted output is labelled, and persisted history is
reloaded to reconcile state. A question without an answer is sent again only after the saved
chat was read and still has none; with another selection of documents it is a new question.
An answer that reached its length limit says so and, as the newest answer, offers Continue.
The documents behind an answer open their passages in place, as plain text. Responses use
ReactMarkdown/GFM, highlighted code blocks and no raw HTML plugin. Copy uses the browser clipboard
with a visible failure path.

Global design tokens control color/type/spacing. Responsive navigation supports a
close button, backdrop, Escape, focus containment and inert background. Message entry
supports Enter to send, Shift+Enter for a newline, and IME composition handling. Loading,
empty, disabled and alert states are explicit. Browser flows cover core desktop,
feature and mobile behavior across the pinned Chromium, Firefox and WebKit engines;
comprehensive assistive-technology auditing is still pending.

## Workspace navigation and feedback

Chat follows new messages inside its message viewport. Opening saved history or
returning focus to the composer must not scroll the document and move navigation
off screen. Users can scroll back through a response without a system-appearance
change moving their reading position. The composer retains its unsent text; its
Send control stays on one line and the keyboard shortcuts are visible.

Primary workspace links have full-height touch targets. Everything around the
account is behind one button with the person's initials: at the end of the Chat
sidebar and at the right of every other page's header. Both open the same menu
(`src/components/account-menu.tsx`) in the same order: settings and language;
documentation and Onesa applications; administration, for administrators only;
sign out. Chat, Knowledge, Agents, Travel and available industrial capabilities
remain directly accessible. The menu closes after a choice, on a click outside it
and when the focus leaves it. Escape closes it and returns focus to its button; it
does not clear the current task or close the phone sidebar.
In a low window the menu scrolls and Sign out stays in view. In the sidebar the menu
and its applications list open upwards, so the row someone clicked stays under the
pointer.

Knowledge separates adding a document, finding a passage and managing documents.
Upload confirmation follows the successful completion response. Pending actions,
empty lists, confirmed zero matches and failed requests have distinct messages.
Search results name the submitted query even when the input contains a later
draft. Document changes invalidate prior search and preview requests so late
responses cannot restore stale material. Dependency failures preserve input and
do not imply that an authenticated user needs to sign in again; session renewal
remains the responsibility of the existing session boundary.

The focused navigation and Knowledge feedback browser regressions use explicit
synthetic API fixtures against the actual local frontend. They verify interface
behavior only and do not replace backend, real-model or hosted acceptance.

## Interface internationalization

English remains default. Shared auth/navigation copy is externalized in lib/i18n.tsx with
English/German catalogs and typed keys; language selection persists in a non-sensitive cookie.
Page copy keeps both languages side by side at each call site (`useText()`, or `pageText()` in
effects and handlers that outlive a render), and German uses the formal "Sie" throughout.
Server layout validates cookie and ONESA_UI_LOCALE against installed catalogs, renders html.lang
and initializes context. Invalid preferences fall back to the configured catalog; invalid
operator configuration fails explicitly. The shared company footer consumes this context,
so its contact and legal link labels and Portal destinations follow language changes
immediately while retaining the server-selected locale on first render.
Chat, Knowledge, Work, Plugins, Agents, Travel, Settings, Industrial, sign-in, recovery and
the 404 page are translated, including browser tab titles, dates (de-DE) and the AI allowance.
API error messages are shown in German through `lib/api-messages.ts`, keyed by the exact
English text; a unit test fails when a customer-facing backend message has no German entry,
and an unknown message is shown unchanged in English. Digital Twins and Cybersecurity, which
are operator-only and switched off in production, stay English and are marked `lang="en"`,
as are model output, synthetic fixture text and Industrial reference passages. The German
copy has not had an independent linguistic review; that review is not claimed.
Add French/Spanish/other catalogs and migrate remaining strings incrementally; retain model output
verbatim and never infer language performance from interface availability. No official tagline
or geographic identity is embedded in model routing. Draft translation needs linguistic review.

## Independent deployment boundary

Sources live in `onesa-ai-platform-frontend/apps/chat`; documentation lives alongside
in `apps/docs`. `packages/api-client` holds shared browser transport and types derived
from unchanged OpenAPI via `make api-client`, with drift enforcement in CI. Responses
that previously exposed arbitrary dictionaries remain `Record<string, unknown>`;
fully typed backend response envelopes remain incremental contract work. Authentication
uses the generated typed client. The raw Response path preserves SSE and upload support.

App Router server routes read private `ONESA_API_URL` at runtime, forwarding streaming
request/response bodies, cookies and Origin/CSRF. They restrict destinations to the
configured operator origin and allow only `/api/v1/*`, health and readiness. Metrics
and inference addresses have no browser route. Server fetch handles disconnect signals;
real browser stop/reload acceptance is recorded in PLATFORM_SPLIT_REPORT.md. Production
Caddy may proxy API routes directly to FastAPI using the same public origin.


## Shared interface contract

Read [Onesa Design System](../architecture/ONESA_DESIGN_SYSTEM.md) and the pinned consumer manifest before frontend changes. AI and Docs retain distinct product shells over shared semantic tokens. Browser/OS preference controls appearance without selectors, clock timers or stored overrides. Verify drafts, focus, streams, forced colors, reduced motion and affected routes in both modes; local verification does not prove deployed acceptance.


## Industrial Investigation V1

The existing session-renewal wrapper and in-memory draft guard protect the synthetic
workspace. Users inspect coverage, calculated facts and cited hypotheses before explicitly
creating an internal draft. Pending mutations lock selection; failed saves keep text.
Same-account renewal preserves mounted work; another account remounts it. No draft browser
storage is used. Named timeline scroll regions support keyboard focus. Critical controls
and errors have EN/DE labels; original references and generated narrative remain English.

### V1.1 feedback and evidence

Asset catalog and saved-list loading are independent. A failed catalog cannot hide
available saved records. A late initial list merges missing IDs while retaining
records already accepted during the request; it does not replace the editor.
Initial list loading, failed loading, confirmed empty and populated results are
separate states. Only `industrial_demo_disabled` identifies a disabled demo;
a resource 404 says missing or unavailable to this account, without revealing
ownership. Errors preserve entries and never claim that an unavailable list is empty.

A source-received, owned investigation can be downloaded using the existing Blob/
download pattern. The export allowlists the synthetic label, selection and snapshot/
source versions, computed facts, coverage, explanation/citations, model/outcome,
draft, review and limitations. It excludes account/session identities, secrets,
provider request IDs and raw logs. Pending mutation/generation disables export.
A qualified engineer still reviews factual support and each hypothesis; a recorded
owner self-review is not independent industrial acceptance or equipment authority.
