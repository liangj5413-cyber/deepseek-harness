import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { CredentialInfo, CredentialRef, ResolvedCredential } from '@deepseek-ai/dsh-credentials'
import { oauthCredentialRef, PiAiOAuthCredentialStore } from '../src/store.ts'

/** In-memory credentials provider, mirroring the seam contract (empty = absent). */
class MemoryCredentials extends CredentialProvider {
  private readonly store = new Map<string, string>()

  override resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    const value = this.store.get(ref)
    return Promise.resolve(value === undefined || value.length === 0
      ? undefined
      : { value, source: 'memory' })
  }

  override describe(ref: CredentialRef): Promise<CredentialInfo> {
    const configured = (this.store.get(ref) ?? '').length > 0
    return Promise.resolve({
      configured,
      ...configured ? { source: 'memory' } : {},
      writable: true,
    })
  }

  override set(ref: CredentialRef, value: string): Promise<void> {
    if (value.length === 0) return Promise.reject(new Error('empty value'))
    this.store.set(ref, value)
    return Promise.resolve()
  }

  override unset(ref: CredentialRef): Promise<void> {
    this.store.delete(ref)
    return Promise.resolve()
  }
}

/** A usable stored OAuth credential, as the pi-ai flows produce one. */
function credential(accountId = 'acc-1') {
  return {
    type: 'oauth' as const,
    access: 'access-token',
    refresh: 'refresh-token',
    expires: Date.now() + 60_000,
    accountId,
  }
}

async function harness(): Promise<{ ctx: Context; store: PiAiOAuthCredentialStore }> {
  const ctx = new Context()
  await ctx.plugin(MemoryCredentials)
  const store = new PiAiOAuthCredentialStore(ctx, () => ['openai-codex'])
  return { ctx, store }
}

describe('oauthCredentialRef', () => {
  it('derives a stable, writable reference from the provider route', () => {
    expect(oauthCredentialRef('openai-codex')).toBe('OAUTH_OPENAI_CODEX')
    expect(oauthCredentialRef('openai')).toBe('OAUTH_OPENAI')
  })
})

describe('PiAiOAuthCredentialStore', () => {
  it('reads absent as unconfigured', async () => {
    const { store } = await harness()
    await expect(store.read('openai-codex')).resolves.toBeUndefined()
  })

  it('round-trips a credential through modify and read', async () => {
    const { store } = await harness()
    const expected = credential()
    const stored = await store.modify('openai-codex', async () => expected)
    expect(stored).toEqual(expected)
    await expect(store.read('openai-codex')).resolves.toEqual(expected)
  })

  it('lists only providers with a configured credential', async () => {
    const { store } = await harness()
    await expect(store.list()).resolves.toEqual([])
    await store.modify('openai-codex', async () => credential())
    await expect(store.list()).resolves.toEqual([{ providerId: 'openai-codex', type: 'oauth' }])
  })

  it('serializes concurrent modifies per provider', async () => {
    const { store } = await harness()
    const first = store.modify('openai-codex', async current => ({
      ...(current ?? credential('none')),
      accountId: 'first',
    }))
    const second = store.modify('openai-codex', async current => ({
      ...(current ?? credential('none')),
      accountId: 'second',
    }))
    await Promise.all([first, second])
    // Both writes landed in order; the second read sees the final value.
    const final = await store.read('openai-codex')
    expect(final).toMatchObject({ type: 'oauth', accountId: 'second' })
  })

  it('leaves the entry unchanged when the modifier returns undefined', async () => {
    const { store } = await harness()
    await store.modify('openai-codex', async () => credential('keep'))
    const stored = await store.modify('openai-codex', async () => undefined)
    expect(stored).toMatchObject({ accountId: 'keep' })
    await expect(store.read('openai-codex')).resolves.toMatchObject({ accountId: 'keep' })
  })

  it('deletes a stored credential', async () => {
    const { store } = await harness()
    await store.modify('openai-codex', async () => credential())
    await store.delete('openai-codex')
    await expect(store.read('openai-codex')).resolves.toBeUndefined()
  })

  it('treats a corrupt stored value as absent', async () => {
    const { ctx, store } = await harness()
    await ctx.get('credentials')!.set(oauthCredentialRef('openai-codex'), 'not-json')
    await expect(store.read('openai-codex')).resolves.toBeUndefined()
  })

  it('treats a well-formed but wrong-shaped value as absent', async () => {
    const { ctx, store } = await harness()
    await ctx.get('credentials')!.set(oauthCredentialRef('openai-codex'), JSON.stringify({ type: 'oauth' }))
    await expect(store.read('openai-codex')).resolves.toBeUndefined()
  })

  it('fails loud on a mutation without the credentials service', async () => {
    const ctx = new Context()
    const store = new PiAiOAuthCredentialStore(ctx, () => ['openai-codex'])
    await expect(store.modify('openai-codex', async () => credential()))
      .rejects.toThrow(/credentials service/)
    await expect(store.delete('openai-codex')).rejects.toThrow(/credentials service/)
  })
})
