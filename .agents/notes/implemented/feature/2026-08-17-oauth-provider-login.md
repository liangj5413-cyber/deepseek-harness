# Agent Note: OAuth provider login through pi-ai's stored-credential machinery

Status: implemented

English | [中文](2026-08-17-oauth-provider-login.zh.md)

## Problem

The harness authenticated provider routes exclusively through API keys. pi-ai ships providers whose only native method is OAuth — `openai-codex` is the one in the installed catalog — but `llm-pi-ai` built its `Models` collection with no credential store and ran no login flow, so every request on such a route failed `Provider is not configured` before it went out. The configurable-provider directory withheld OAuth-only routes entirely ([[2026-08-13-oauth-only-providers-withheld]] superseded), so a user with a paid ChatGPT account could not sign in to Codex through the harness at all, and an `apiKeyEnv` workaround stored a token nothing would refresh.

The plumbing pi-ai needed was already there: `resolveProviderAuth` resolves a stored OAuth credential through a `CredentialStore`, refreshes it under the store's lock, and `createModels` accepts that store. What was missing was the harness-side spine: a store backed by the harness credential seam, a login/logout/status surface on the LLM seam, and a configuration surface that runs the flow and shows its device-code step.

## Decision

**The LLM seam gains an OAuth surface.** `LlmAdapter` gains optional `authStatus(provider)`, `login(provider, interaction)`, and `logout(provider)`; `LlmRuntime` delegates them to the owning adapter (async, so an unregistered route rejects with `NO_ADAPTER` rather than throwing synchronously). The interaction vocabulary — `LlmAuthPrompt` (select/text), `LlmAuthEvent` (device-code, auth-url, progress), cancellable through `signal` — is harness-neutral and mirrors pi-ai's `AuthInteraction` so the pi-ai adapter bridges directly. `LlmConfigurableProvider` gains `auth?: 'api-key' | 'oauth'` so configuration surfaces render the right posture.

**`llm-pi-ai` holds one pi-ai `CredentialStore` per plugin instance, backed by the harness credential-reference seam.** A route's OAuth credential lives as JSON under the fixed reference `OAUTH_<ROUTE>` normalized (`OAUTH_OPENAI_CODEX` for `openai-codex`), never in a profile field. The store serializes mutations per provider with an in-process lock, because pi-ai's token refresh runs inside `modify` and the seam itself has no locking. The adapter passes the store to `createModels`; a stored token then resolves per request and **refreshes automatically** when expired. A profile naming no credential defers to pi-ai's stored-credential resolution, while a profile naming `apiKeyEnv` keeps authenticating with that key (an explicit key is pi-ai's highest-priority override) — for Codex that remains a token nothing refreshes.

**The adapter drives the provider's own login flow.** `login(provider, interaction)` takes the route's `piProvider.auth.oauth` (present for `openai-codex` regardless of whether the profile names a key), bridges the interaction, and persists the returned credential through the store. `authStatus` reports whether a credential is stored and under which account id; `logout` removes it. The directory now offers OAuth-capable catalog routes with `auth: 'oauth'`; a provider offering neither method is still withheld.

**The web surface runs the flow headless.** New BFF methods (`llm.authStatus`, `llm.loginStart`, `llm.loginStatus`, `llm.loginCancel`, `llm.logout`) orchestrate one in-process login per provider route: the background flow answers pi-ai's method select with the device-code method — no localhost callback server, works headless — and relays the device-code step into a polling state. The Models page renders a sign-in panel for `oauth` routes: sign-in (creating the empty profile that activates the route first), verification URI + user code, cancel, failure, and sign-out with account display. OAuth tokens never travel on the wire; the client only ever sees the device-code step and the resulting status.

## Alternatives considered

- **A dedicated OAuth credential store instead of JSON under the string-valued seam** — the harness credential seam stores strings, and a new provider shape would have touched the seam contract, its local implementation, and every configuration surface for one route family. JSON under a fixed reference keeps the seam unchanged and the redacted `describe()` reports the reference as a configured secret without exposing the token.
- **Implementing the device-code flow in the harness instead of driving pi-ai's** — pi-ai ships `openaiCodexOAuth` with device auth, polling, PKCE, and refresh already implemented and exercised; reimplementing would duplicate protocol knowledge pi-ai owns and update as OpenAI changes endpoints.
- **Browser-redirect login in the web UI** — pi-ai's browser flow binds a localhost callback server on port 1455; the device-code flow is strictly more portable (no callback port, works for a remote GUI) and the method select is answered headless. The browser method remains reachable through pi-ai for a future CLI.
- **CLI-first, web later** — the user-facing surface is the web Models page; shipping the CLI alone would have left the capability invisible where the user works.
- **Keeping the OAuth route key-authenticated through `apiKeyEnv`** — the pre-existing workaround; it stores a token with no refresh and fails the moment the token expires.
- **Rejecting a keyless OAuth-only route in `resolveProfiles`** — where the repo normally enforces a decision, and the directory filter is a surface a `cordis.yml` entry bypasses. Refused even for the withholding: an existing stored profile would take down every other route in the namespace at boot, trading a one-provider defect for a total one. The directory posture remains the enforcement point; a hand-written profile can still name `apiKeyEnv` on an OAuth route and keep key authentication.
- **Reading `~/.codex/auth.json` into a pi-ai `CredentialStore`** — makes Codex work without a login flow and reuses pi-ai's refresh, but binds the harness to another tool's private file format for one provider. The harness runs its own login flow instead.

## Consequences

A paid ChatGPT user can sign in to official Codex from the Models page and the harness refreshes the token for as long as the refresh token is valid; the 503-prone third-party relay path is bypassed entirely because requests go to official OpenAI endpoints through the access token.

The seam grows by three optional adapter methods and one directory field; every other adapter keeps its defaults (api-key posture, no status, `UNSUPPORTED` login/logout), so nothing else changes behavior. The six providers that offer OAuth *beside* an api-key method (`anthropic`, `github-copilot`, `kimi-coding`, `openrouter`, `radius`, `xai`) keep their api-key entries and their key path, unchanged. Login state is in-memory and process-local: an in-flight login does not survive a host restart (the stored credential does), and two clients share one login per provider route — starting a second login while one waits is a no-op.

OAuth tokens are stored as JSON under `OAUTH_<ROUTE>` credential references. The redactor hides the value like any secret; the reference name itself is fixed and documented, not user-configurable, so it cannot collide with an `apiKeyEnv` reference. The device-code flow is OpenAI's 15-minute window; the panel shows the code and verification URI until the flow settles or the user cancels.

## Testing

`packages/llm/llm-pi-ai/tests/store.spec.ts` covers the store: reference derivation, round-trip, per-provider mutation serialization, unchanged-entry semantics, delete, list, corrupt and wrong-shaped stored values treated as absent, and fail-loud without the credentials service. `packages/llm/llm-pi-ai/tests/oauth.spec.ts` covers the adapter: the interaction bridge (device-code event and method-select prompt), credential persistence, auth status before/after login, logout, `UNSUPPORTED` without an OAuth method, `MISSING_CREDENTIAL` without a store, and `NO_ADAPTER` for unknown routes. `packages/llm/llm/tests/topology.spec.ts` covers the runtime passthroughs (delegation, `NO_ADAPTER`, `UNSUPPORTED`). The directory-posture change updated the catalog and dynamic-config suites (`auth: 'oauth'` on `openai-codex`, `auth: 'api-key'` elsewhere). The BFF suites pass with the five new methods, and the Models-page login panel is covered by component tests driving the fake client through sign-in, device-code display, completion, failure, and sign-out.

No keyless snapshot lane exercises the OAuth login: the flow needs OpenAI's live authorization endpoints, which a static replay cannot stand in for. The BFF orchestration and panel polling are covered by unit/component tests with a scripted fake.
