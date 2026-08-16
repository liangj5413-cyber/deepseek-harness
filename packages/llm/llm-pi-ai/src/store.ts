/**
 * pi-ai `CredentialStore` backed by the harness credential-reference seam.
 * OAuth tokens are structured credentials (access/refresh/expires/account),
 * which the seam stores as strings, so each route's credential lives under a
 * fixed reference as JSON. The reference is derived from the provider route —
 * `OAUTH_<ROUTE>` normalized — never user-configurable, so a route's OAuth
 * credential and its api-key reference (`apiKeyEnv`) cannot collide.
 *
 * pi-ai's `Models.getAuth()` runs token refresh inside `modify`, so the
 * per-provider lock here is what prevents concurrent requests from
 * double-refreshing a rotated token; the seam itself has no locking, which is
 * why this store serializes mutations itself.
 *
 * @module dsh-llm-pi-ai/store
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Credential, CredentialInfo, CredentialStore, OAuthCredential } from '@earendil-works/pi-ai'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'

/** One route's OAuth credential reference: `OAUTH_OPENAI_CODEX` for `openai-codex`. */
export function oauthCredentialRef(provider: string): CredentialRef {
  return credentialRef(`OAUTH_${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`)
}

/** Whether a parsed value is a usable pi-ai OAuth credential. */
function isOAuthCredential(value: unknown): value is OAuthCredential {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return candidate.type === 'oauth'
    && typeof candidate.access === 'string' && candidate.access.length > 0
    && typeof candidate.refresh === 'string' && candidate.refresh.length > 0
    && typeof candidate.expires === 'number' && Number.isFinite(candidate.expires)
}

/** The harness credential operations this store needs, named for the seam. */
interface CredentialSeam {
  resolve(ref: CredentialRef): Promise<{ value: string } | undefined>
  set(ref: CredentialRef, value: string): Promise<void>
  unset(ref: CredentialRef): Promise<void>
  describe(ref: CredentialRef): Promise<{ configured: boolean }>
}

/**
 * The harness-side credential seam, or the failure when a mutation needs it.
 * Without the seam there is nowhere to persist a login, so reads answer
 * unconfigured while writes fail loud.
 */
function seam(ctx: Context): CredentialSeam {
  const credentials = ctx.get('credentials')
  if (credentials === undefined) {
    throw new Error('llm-pi-ai: OAuth login needs the credentials service; no provider is mounted')
  }
  return credentials
}

/** One store instance owns every OAuth route the adapter currently serves. */
export class PiAiOAuthCredentialStore implements CredentialStore {
  private readonly refs = new Map<string, CredentialRef>()
  /** Per-provider mutation serialization; `modify` chains onto the last write. */
  private readonly locks = new Map<string, Promise<unknown>>()

  constructor(
    private readonly ctx: Context,
    /** The provider routes this store manages, current at call time. */
    private readonly providers: () => readonly string[],
  ) {}

  private ref(providerId: string): CredentialRef {
    let ref = this.refs.get(providerId)
    if (ref === undefined) {
      ref = oauthCredentialRef(providerId)
      this.refs.set(providerId, ref)
    }
    return ref
  }

  async read(providerId: string): Promise<Credential | undefined> {
    const hit = await this.ctx.get('credentials')?.resolve(this.ref(providerId))
    if (hit === undefined) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(hit.value)
    } catch {
      this.ctx.logger.warn('llm-pi-ai: stored OAuth credential for "%s" is not JSON; treating it as absent', providerId)
      return undefined
    }
    if (!isOAuthCredential(parsed)) {
      this.ctx.logger.warn('llm-pi-ai: stored OAuth credential for "%s" has an invalid shape; treating it as absent', providerId)
      return undefined
    }
    return parsed
  }

  async list(): Promise<readonly CredentialInfo[]> {
    const info: CredentialInfo[] = []
    for (const providerId of this.providers()) {
      const described = await this.ctx.get('credentials')?.describe(this.ref(providerId))
      if (described?.configured) info.push({ providerId, type: 'oauth' })
    }
    return info
  }

  modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>): Promise<Credential | undefined> {
    const previous = this.locks.get(providerId) ?? Promise.resolve()
    const next = previous.then(async () => {
      const current = await this.read(providerId)
      const updated = await fn(current)
      if (updated === undefined) return current
      await seam(this.ctx).set(this.ref(providerId), JSON.stringify(updated))
      return updated
    })
    this.locks.set(providerId, next.catch(() => undefined))
    return next
  }

  async delete(providerId: string): Promise<void> {
    await seam(this.ctx).unset(this.ref(providerId))
  }
}
