/**
 * llm domain contract: host-scoped provider topology for configuration
 * surfaces. `llm.providers` merges the configurable-provider directory
 * (which providers CAN be configured, and where their settings live) with the
 * live route registry; `llm.models` is the session-independent model catalog
 * (the same groups as `session.models`, without a per-session selection).
 * Clients invalidate from the forwarded `llm/adapters-updated` and
 * `settings/document-updated` owner events.
 */

import type { RpcRequest, RpcResponse } from './rpc.ts'
import type { ModelCatalogFailure, ModelProviderGroup } from './sessions.ts'

/** Wire view of one configurable provider. */
export interface ConfigurableProviderView {
  /** Provider route key (`deepseek-official`, `openai`, …). */
  provider: string
  /** Human-readable name for configuration surfaces. */
  displayName: string
  /** Settings namespace whose section configures this provider. */
  settingsNs: string
  /** Path from that section's root to the provider's profile object (empty = whole section). */
  settingsPath: string[]
  /** Whether the route is currently registered (its models are requestable). */
  active: boolean
  /**
   * Whether the owning adapter knows this route only because configuration
   * declared it. Absent when the adapter draws no such distinction, so a
   * surface must treat absence as "unknown", not as "shipped".
   */
  declared?: boolean
  /**
   * How the route authenticates; absent means the api-key posture. The
   * `oauth` posture renders a sign-in action instead of a key field.
   */
  auth?: 'api-key' | 'oauth'
}

/** Live authentication state for one provider route. */
export interface LlmProviderAuthStatusView {
  /** Provider route key. */
  provider: string
  /** The route's authentication posture. */
  method: 'api-key' | 'oauth'
  /** Whether a credential is currently stored; absent when unknown. */
  configured?: boolean
  /** OAuth account identity (e.g. the ChatGPT account id). */
  account?: string
}

/** The device-code step of an OAuth login, as shown to the user. */
export interface LlmDeviceCodeView {
  /** Page the user opens to authorize the login. */
  verificationUri: string
  /** Code the user enters on that page. */
  userCode: string
  /** How often the flow polls the provider. */
  intervalSeconds?: number
  /** How long the code stays valid. */
  expiresInSeconds?: number
}

/** One provider's login-flow state, for the polling surface. */
export interface LlmLoginStatusView {
  /**
   * `idle` — no login running; `waiting` — a login is in flight (the device
   * code may not have arrived yet); `completed` — the credential was stored;
   * `failed` — the flow rejected.
   */
  phase: 'idle' | 'waiting' | 'completed' | 'failed'
  /** The device-code step, once the flow issued one. */
  deviceCode?: LlmDeviceCodeView
  /** Account identity once the login completed. */
  account?: string
  /** Human-readable failure once the flow rejected. */
  error?: string
}

/** Llm-domain unary methods (the map keys llm.* of RpcMethodMap). */
export interface LlmApi {
  /**
   * List every configurable provider with its live/dormant state, in
   * directory declaration order. Routes registered outside the directory
   * (an adapter that never declared configurability) are appended with their
   * registration identity and no settings address.
   */
  providers(request: RpcRequest<{}>): Promise<RpcResponse<{ providers: ConfigurableProviderView[] }>>

  /**
   * Host-scoped model catalog over every registered provider route: the
   * settings surface's models view, needing no session. Per-provider listing
   * failures ride `failures` without failing the sound groups.
   */
  models(request: RpcRequest<{}>): Promise<RpcResponse<{ groups: ModelProviderGroup[]; failures: ModelCatalogFailure[] }>>

  /**
   * Interrogate a provider endpoint the configuration surface is still
   * drafting, and return the models it advertises for the user to adopt.
   *
   * The payload is the draft, not a stored route: `settingsNs` selects the
   * adapter family that answers, and the rest comes from the form. `provider`
   * names the route being edited when there is one — an adapter that already
   * describes that route answers from its own registry, with better metadata
   * and no network call, and needs no endpoint. A route it does not describe is
   * asked over the wire, which is what `baseURL`, `api`, and `apiKey` are for.
   *
   * Nothing is written — the reply is candidates, and only a later
   * `settings.mutate` decides what a route serves. `apiKey` is accepted here
   * but never stored or returned; a provider whose key is already stored omits
   * it and the endpoint answers unauthenticated or refuses.
   */
  discoverModels(
    request: RpcRequest<{
      settingsNs: string
      provider?: string
      baseURL?: string
      api?: string
      apiKey?: string
    }>,
    signal?: AbortSignal,
  ): Promise<RpcResponse<{ models: DiscoveredModelView[] }>>

  /**
   * Live authentication state for every configurable provider route, as the
   * owning adapters report it. Api-key routes report their posture alone —
   * their configured state already lives in the credentials domain — while
   * OAuth routes report whether a credential is stored and under which
   * account.
   */
  authStatus(request: RpcRequest<{}>): Promise<RpcResponse<{ providers: LlmProviderAuthStatusView[] }>>

  /**
   * Start the OAuth login flow for one provider route. The flow runs in the
   * background: the reply is immediate, the device-code step arrives through
   * {@link loginStatus} polling, and completion stores the credential through
   * the credentials service. A login already waiting for the same route is
   * left running.
   */
  loginStart(request: RpcRequest<{ provider: string }>): Promise<RpcResponse<{}>>

  /**
   * Read one provider's login-flow state for the polling surface.
   */
  loginStatus(request: RpcRequest<{ provider: string }>): Promise<RpcResponse<LlmLoginStatusView>>

  /**
   * Cancel a waiting login flow for one provider route.
   */
  loginCancel(request: RpcRequest<{ provider: string }>): Promise<RpcResponse<{}>>

  /**
   * Remove one provider route's stored OAuth credential (sign out).
   */
  logout(request: RpcRequest<{ provider: string }>): Promise<RpcResponse<{}>>
}

/** Wire view of one model an interrogated endpoint advertises. */
export interface DiscoveredModelView {
  /** Model id the endpoint accepts. */
  id: string
  /** Human-readable name when the endpoint supplies one. */
  name?: string
  /** Maximum combined request and response context, when disclosed. */
  contextWindow?: number
  /** Maximum output tokens, when disclosed. */
  maxTokens?: number
}
