/**
 * llm login domain: background OAuth login orchestration, status polling,
 * cancellation, logout, and the auth-status directory over the wire surface.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmAuthInteraction, LlmProviderAuthStatus, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import type { RpcRequest } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { createApiProxy } from '../src/api-proxy.ts'

let nextRpc = 1
function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`login-${String(nextRpc++)}`), payload }
}

const DEFAULTS = { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' }

/**
 * OAuth adapter stub: emits the device-code step immediately, then waits on a
 * gate the test settles — or rejects when the interaction's signal aborts.
 */
class GateOAuthAdapter extends LlmAdapter {
  status: LlmProviderAuthStatus | undefined = { method: 'oauth', configured: false }
  interactions: LlmAuthInteraction[] = []
  private release: (() => void) | undefined

  override authStatus(): Promise<LlmProviderAuthStatus | undefined> {
    return Promise.resolve(this.status)
  }

  override login(_provider: string, interaction: LlmAuthInteraction): Promise<void> {
    this.interactions.push(interaction)
    interaction.notify({
      kind: 'device-code',
      verificationUri: 'https://auth.example/device',
      userCode: 'ABCD-EFGH',
    })
    return new Promise<void>((resolve, reject) => {
      const aborted = (): void => reject(new Error('Login cancelled'))
      interaction.signal?.addEventListener('abort', aborted, { once: true })
      this.release = () => {
        interaction.signal?.removeEventListener('abort', aborted)
        this.status = { method: 'oauth', configured: true, account: 'acc-1' }
        resolve()
      }
    })
  }

  override logout(): Promise<void> {
    this.status = { method: 'oauth', configured: false }
    return Promise.resolve()
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new Error('not exercised')
  }

  /** Settle the in-flight login as completed. */
  finish(): void {
    this.release?.()
  }
}

async function harness(): Promise<{ adapter: GateOAuthAdapter; api: ReturnType<typeof createApiProxy> }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { persona: '' })
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LlmRuntime)
  const adapter = new GateOAuthAdapter()
  ctx.llm.registerAdapter(['codex-route'], adapter)
  ctx.llm.registerConfigurableProviders([
    { provider: 'codex-route', displayName: 'Codex', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'codex-route'], auth: 'oauth' },
    { provider: 'key-route', displayName: 'Key', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'key-route'] },
  ])
  return { adapter, api: createApiProxy(ctx, DEFAULTS) }
}

async function loginStatus(api: ReturnType<typeof createApiProxy>, provider: string) {
  const response = await api.llm.loginStatus(request({ provider }))
  expect(response.result.ok).toBe(true)
  return response.result.ok ? response.result.value : undefined
}

/** Poll until the background flow settles past `waiting` (microtask race). */
async function settle(api: ReturnType<typeof createApiProxy>, provider: string) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const status = await loginStatus(api, provider)
    if (status !== undefined && status.phase !== 'waiting') return status
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  return loginStatus(api, provider)
}

describe('llm login domain', () => {
  it('runs one background login and reports its device-code step', async () => {
    const { adapter, api } = await harness()

    const started = await api.llm.loginStart(request({ provider: 'codex-route' }))
    expect(started.result.ok).toBe(true)

    // The flow emitted its device-code step into the polling state.
    const waiting = await loginStatus(api, 'codex-route')
    expect(waiting?.phase).toBe('waiting')
    expect(waiting?.deviceCode).toEqual({
      verificationUri: 'https://auth.example/device',
      userCode: 'ABCD-EFGH',
    })
    expect(adapter.interactions).toHaveLength(1)

    adapter.finish()
    const completed = await settle(api, 'codex-route')
    expect(completed?.phase).toBe('completed')
    expect(completed?.account).toBe('acc-1')
  })

  it('reports idle for a route with no login running', async () => {
    const { api } = await harness()
    const status = await loginStatus(api, 'codex-route')
    expect(status?.phase).toBe('idle')
  })

  it('refuses to start a login for a route no adapter owns', async () => {
    const { api } = await harness()
    const response = await api.llm.loginStart(request({ provider: 'ghost' }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) {
      expect(response.result.error.code).toBe('provider-inactive')
    }
  })

  it('keeps one login running when started twice', async () => {
    const { adapter, api } = await harness()
    await api.llm.loginStart(request({ provider: 'codex-route' }))
    await api.llm.loginStart(request({ provider: 'codex-route' }))
    expect(adapter.interactions).toHaveLength(1)
  })

  it('cancels a waiting login back to idle', async () => {
    const { api } = await harness()
    await api.llm.loginStart(request({ provider: 'codex-route' }))
    expect((await loginStatus(api, 'codex-route'))?.phase).toBe('waiting')

    const cancelled = await api.llm.loginCancel(request({ provider: 'codex-route' }))
    expect(cancelled.result.ok).toBe(true)

    // The background flow settled as aborted and the state was withdrawn.
    const after = await settle(api, 'codex-route')
    expect(after?.phase).toBe('idle')
  })

  it('reports auth status per directory posture and reflects logout', async () => {
    const { adapter, api } = await harness()

    const before = await api.llm.authStatus(request({}))
    expect(before.result.ok).toBe(true)
    if (before.result.ok) {
      expect(before.result.value.providers).toEqual([
        { provider: 'codex-route', method: 'oauth', configured: false },
        { provider: 'key-route', method: 'api-key' },
      ])
    }

    await api.llm.loginStart(request({ provider: 'codex-route' }))
    adapter.finish()

    const refreshed = await api.llm.authStatus(request({}))
    expect(refreshed.result.ok).toBe(true)
    if (refreshed.result.ok) {
      expect(refreshed.result.value.providers).toContainEqual({
        provider: 'codex-route', method: 'oauth', configured: true, account: 'acc-1',
      })
    }
  })

  it('signs out through logout and clears the stored status', async () => {
    const { adapter, api } = await harness()
    await api.llm.loginStart(request({ provider: 'codex-route' }))
    adapter.finish()

    const signedOut = await api.llm.logout(request({ provider: 'codex-route' }))
    expect(signedOut.result.ok).toBe(true)

    const after = await api.llm.authStatus(request({}))
    expect(after.result.ok).toBe(true)
    if (after.result.ok) {
      expect(after.result.value.providers).toContainEqual({
        provider: 'codex-route', method: 'oauth', configured: false,
      })
    }
  })
})
