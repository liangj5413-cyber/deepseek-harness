import { describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { LlmAuthInteraction, LlmAuthPrompt } from '@deepseek-ai/dsh-llm'
import FileSettingsProvider from '@deepseek-ai/dsh-settings-file'
import { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { CredentialInfo, CredentialRef, ResolvedCredential } from '@deepseek-ai/dsh-credentials'
import type { Api, Credential, CredentialStore, OAuthAuth, Provider } from '@earendil-works/pi-ai'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { PiAiAdapter } from '../src/adapter.ts'
import type { ResolvedPiAiProviderProfile } from '../src/config.ts'

/** A stored OAuth credential as the pi-ai flows produce one. */
const credential = {
  type: 'oauth' as const,
  access: 'access-token',
  refresh: 'refresh-token',
  expires: Date.now() + 60_000,
  accountId: 'acc-1',
}

/** In-memory pi-ai credential store for adapter tests. */
class InMemoryStore implements CredentialStore {
  private stored = new Map<string, Credential>()

  read(providerId: string): Promise<Credential | undefined> {
    return Promise.resolve(this.stored.get(providerId))
  }

  list(): Promise<readonly { providerId: string; type: Credential['type'] }[]> {
    return Promise.resolve([...this.stored.entries()].map(([providerId, value]) => ({ providerId, type: value.type })))
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    const current = this.stored.get(providerId)
    const updated = await fn(current)
    if (updated === undefined) return current
    this.stored.set(providerId, updated)
    return updated
  }

  async delete(providerId: string): Promise<void> {
    this.stored.delete(providerId)
  }
}

/** The minimal provider shape the adapter reads: identity plus an OAuth method. */
function provider(oauth?: OAuthAuth): Provider<Api> {
  return {
    id: 'oauth-fake',
    name: 'OAuth Fake',
    auth: oauth === undefined ? { apiKey: undefined as never } : { oauth },
    getModels: () => [],
    stream: (): never => { throw new Error('unused') },
    streamSimple: (): never => { throw new Error('unused') },
  }
}

function profile(piProvider: Provider<Api>): ResolvedPiAiProviderProfile {
  return {
    provider: piProvider.id,
    displayName: piProvider.name,
    streamIdleTimeoutMs: 300_000,
    retryPolicy: resolveRetryPolicy(undefined, 'test'),
    configuredMaxTokens: new Map(),
    piProvider,
  }
}

/** An interaction recorder: answers selects with `device_code`, records events. */
function recorder(): { interaction: LlmAuthInteraction; events: unknown[]; prompts: LlmAuthPrompt[] } {
  const events: unknown[] = []
  const prompts: LlmAuthPrompt[] = []
  return {
    prompts,
    events,
    interaction: {
      prompt: async (prompt) => {
        prompts.push(prompt)
        if (prompt.kind === 'select') return 'device_code'
        throw new Error(`unexpected prompt ${prompt.kind}`)
      },
      notify: (event) => { events.push(event) },
    },
  }
}

function adapterWith(store?: CredentialStore): PiAiAdapter {
  const piProvider = provider({
    name: 'Fake OAuth',
    login: async (interaction) => {
      interaction.notify({
        type: 'device_code',
        userCode: 'ABCD-EFGH',
        verificationUri: 'https://auth.openai.com/codex/device',
      })
      const method = await interaction.prompt({
        type: 'select',
        message: 'method?',
        options: [{ id: 'browser', label: 'Browser' }, { id: 'device_code', label: 'Device' }],
      })
      if (method !== 'device_code') throw new Error(`unexpected method ${method}`)
      return credential
    },
    refresh: async current => current,
    toAuth: async current => ({ apiKey: current.access }),
  })
  return new PiAiAdapter({
    profiles: () => new Map([['oauth-fake', profile(piProvider)]]),
    resolveApiKey: async () => undefined,
    ...store === undefined ? {} : { credentialStore: store },
  })
}

describe('PiAiAdapter OAuth login', () => {
  it('bridges the interaction and persists the credential', async () => {
    const store = new InMemoryStore()
    const adapter = adapterWith(store)
    const { interaction, events, prompts } = recorder()

    await adapter.login('oauth-fake', interaction)

    // The pi-ai flow's notify arrived as the harness device-code event, and
    // its method select was answered with the device-code choice.
    expect(events).toEqual([{
      kind: 'device-code',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://auth.openai.com/codex/device',
    }])
    expect(prompts).toEqual([{ kind: 'select', message: 'method?', options: [
      { id: 'browser', label: 'Browser' }, { id: 'device_code', label: 'Device' },
    ] }])
    await expect(store.read('oauth-fake')).resolves.toEqual(credential)
  })

  it('reports auth status from the stored credential', async () => {
    const store = new InMemoryStore()
    const adapter = adapterWith(store)
    await expect(adapter.authStatus('oauth-fake')).resolves.toEqual({ method: 'oauth', configured: false })
    await adapter.login('oauth-fake', recorder().interaction)
    await expect(adapter.authStatus('oauth-fake')).resolves.toEqual({
      method: 'oauth',
      configured: true,
      account: 'acc-1',
    })
  })

  it('removes the credential on logout', async () => {
    const store = new InMemoryStore()
    const adapter = adapterWith(store)
    await adapter.login('oauth-fake', recorder().interaction)
    await adapter.logout('oauth-fake')
    await expect(store.read('oauth-fake')).resolves.toBeUndefined()
  })

  it('refuses login for a route without an OAuth method', async () => {
    const adapter = new PiAiAdapter({
      profiles: () => new Map([['oauth-fake', profile(provider())]]),
      resolveApiKey: async () => undefined,
      credentialStore: new InMemoryStore(),
    })
    await expect(adapter.login('oauth-fake', recorder().interaction))
      .rejects.toMatchObject({ code: 'UNSUPPORTED' })
  })

  it('refuses login without a credential store', async () => {
    const adapter = adapterWith(undefined)
    await expect(adapter.login('oauth-fake', recorder().interaction))
      .rejects.toMatchObject({ code: 'MISSING_CREDENTIAL' })
  })

  it('reports no status for a route without an OAuth method', async () => {
    const adapter = new PiAiAdapter({
      profiles: () => new Map([['oauth-fake', profile(provider())]]),
      resolveApiKey: async () => undefined,
    })
    await expect(adapter.authStatus('oauth-fake')).resolves.toBeUndefined()
  })

  it('throws LlmError for an unknown route', async () => {
    const adapter = adapterWith(new InMemoryStore())
    await expect(adapter.login('nope', recorder().interaction)).rejects.toBeInstanceOf(LlmError)
  })
})

describe('plugin composition with an OAuth route', () => {
  /** In-memory credential provider for the booted composition. */
  class MemoryCredentials extends CredentialProvider {
    private readonly values = new Map<string, string>()

    override resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
      const value = this.values.get(ref)
      return Promise.resolve(value === undefined ? undefined : { value, source: 'memory' })
    }

    override describe(ref: CredentialRef): Promise<CredentialInfo> {
      const configured = this.values.has(ref)
      return Promise.resolve({ configured, ...configured ? { source: 'memory' } : {}, writable: true })
    }

    override set(ref: CredentialRef, value: string): Promise<void> {
      this.values.set(ref, value)
      return Promise.resolve()
    }

    override unset(ref: CredentialRef): Promise<void> {
      this.values.delete(ref)
      return Promise.resolve()
    }
  }

  it('registers an empty OAuth profile and reports its auth status through the seam', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-pi-oauth-'))
    try {
      await writeFile(join(dir, 'settings.yaml'), '')
      const ctx = new Context()
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(FileSettingsProvider, { path: join(dir, 'settings.yaml'), watch: false })
      await ctx.plugin(MemoryCredentials)
      await ctx.plugin(LlmPiAi, { providers: { 'openai-codex': {} } })

      expect(ctx.llm.listProviders().map(provider => provider.id)).toContain('openai-codex')
      await expect(ctx.llm.authStatus('openai-codex')).resolves.toEqual({
        method: 'oauth',
        configured: false,
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
