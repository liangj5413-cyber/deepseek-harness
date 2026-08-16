// @vitest-environment jsdom
/** OAuth device-code sign-in: posture read, activation, waiting, completion, failure, logout. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Schema from '@deepseek-ai/schemastery'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-web-react'
import type { RpcResponse, SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import { ModelsSection } from '../src/client/ModelsSection.tsx'
import type { ModelsSectionInjected } from '../src/client/ModelsSection.tsx'
import { OAuthLoginPanel } from '../src/client/OAuthLoginPanel.tsx'
import { ModelsSettingsStore } from '../src/client/store.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const t: ModelsSectionInjected['t'] = key => en[key]

let nextRpc = 0
function ok<T>(value: T): RpcResponse<T> {
  return { rpcId: `r-${nextRpc++}` as never, result: { ok: true, value } }
}
function fail<T>(message: string, code: string): RpcResponse<T> {
  return { rpcId: `r-${nextRpc++}` as never, result: { ok: false, error: { code, message, details: {} } as never } }
}

/** The authStatus row the panel's posture reads, injectable per case. */
interface OAuthStatus {
  configured?: boolean
  account?: string
}

function scriptedOAuth(options: {
  status?: OAuthStatus
  loginStart?: ReturnType<typeof vi.fn>
  loginStatus?: ReturnType<typeof vi.fn>
  logout?: ReturnType<typeof vi.fn>
  mutate?: ReturnType<typeof vi.fn>
} = {}) {
  let status: OAuthStatus = options.status ?? {}
  const face = {
    llm: {
      authStatus: vi.fn(() => Promise.resolve(ok({
        providers: [{ provider: 'openai-codex', method: 'oauth' as const, ...status }],
      }))),
      loginStart: options.loginStart ?? vi.fn(() => Promise.resolve(ok({}))),
      loginStatus: options.loginStatus ?? vi.fn(() => Promise.resolve(ok({ phase: 'idle' as const }))),
      loginCancel: vi.fn(() => Promise.resolve(ok({}))),
      logout: options.logout ?? vi.fn(() => Promise.resolve(ok({}))),
    },
    settings: {
      mutate: options.mutate ?? vi.fn(() => Promise.resolve(ok({
        ns: 'llm-pi-ai', schema: {}, value: {}, applies: 'live' as const, secrets: [], revision: 4,
      }))),
    },
  }
  return {
    face,
    setStatus: (next: OAuthStatus) => { status = next },
  }
}

function mountPanel(
  scripted: ReturnType<typeof scriptedOAuth>,
  overrides: Partial<Parameters<typeof OAuthLoginPanel>[0]> = {},
) {
  const onChanged = vi.fn()
  render(<OAuthLoginPanel
    provider="openai-codex"
    active={false}
    settingsNs="llm-pi-ai"
    expectedRevision={3}
    readOnly={false}
    api={scripted.face as never}
    t={t}
    onChanged={onChanged}
    {...overrides}
  />)
  return { onChanged }
}

describe('OAuthLoginPanel posture', () => {
  it('offers the sign-in action when the route has no stored credential', async () => {
    mountPanel(scriptedOAuth())
    expect(await screen.findByText(en.oauthSignIn)).toBeTruthy()
    expect(screen.queryByText(en.oauthSignOut)).toBeNull()
  })

  it('renders the signed-in row and sign-out for a configured route', async () => {
    mountPanel(scriptedOAuth({ status: { configured: true, account: 'user@example.com' } }))
    expect(await screen.findByText(/user@example\.com/)).toBeTruthy()
    expect(screen.queryByText(en.oauthSignIn)).toBeNull()
    expect(screen.getByText(en.oauthSignOut)).toBeTruthy()
  })

  it('treats a route the adapter does not report as not signed in', async () => {
    const scripted = scriptedOAuth()
    scripted.face.llm.authStatus = vi.fn(() => Promise.resolve(ok({ providers: [] })))
    mountPanel(scripted)
    expect(await screen.findByText(en.oauthSignIn)).toBeTruthy()
  })

  it('disables the actions for a read-only settings provider', async () => {
    mountPanel(scriptedOAuth(), { readOnly: true })
    const signIn = await screen.findByText(en.oauthSignIn) as HTMLButtonElement
    expect(signIn.disabled).toBe(true)
    cleanup()
    mountPanel(scriptedOAuth({ status: { configured: true, account: 'user@example.com' } }), { readOnly: true })
    const signOut = await screen.findByText(en.oauthSignOut) as HTMLButtonElement
    expect(signOut.disabled).toBe(true)
  })
})

describe('OAuthLoginPanel login flow', () => {
  it('activates a dormant route, starts the login, and shows the device code', async () => {
    const scripted = scriptedOAuth({
      loginStatus: vi.fn(() => Promise.resolve(ok({
        phase: 'waiting' as const,
        deviceCode: {
          verificationUri: 'https://chatgpt.com/activate',
          userCode: 'ABCD-EFGH',
          expiresInSeconds: 600,
        },
      }))),
    })
    mountPanel(scripted)

    fireEvent.click(await screen.findByText(en.oauthSignIn))

    await waitFor(() => {
      expect(scripted.face.settings.mutate).toHaveBeenCalledWith({
        ns: 'llm-pi-ai',
        ops: [{ op: 'set', path: ['providers', 'openai-codex'], value: {} }],
        expectedRevision: 3,
      })
    })
    expect(scripted.face.llm.loginStart).toHaveBeenCalledWith({ provider: 'openai-codex' })

    expect(await screen.findByText('ABCD-EFGH')).toBeTruthy()
    const link = screen.getByText(en.oauthOpenLink)
    expect(link.getAttribute('href')).toBe('https://chatgpt.com/activate')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(screen.getByText(en.oauthEnterCode)).toBeTruthy()
    // 600 seconds round to 10 minutes.
    expect(screen.getByText('Expires in 10 min')).toBeTruthy()
  })

  it('skips the activation write for a route that is already registered', async () => {
    const scripted = scriptedOAuth({
      loginStatus: vi.fn(() => Promise.resolve(ok({ phase: 'waiting' as const }))),
    })
    mountPanel(scripted, { active: true })

    fireEvent.click(await screen.findByText(en.oauthSignIn))

    await waitFor(() => { expect(scripted.face.llm.loginStart).toHaveBeenCalled() })
    expect(scripted.face.settings.mutate).not.toHaveBeenCalled()
    // No device code yet: the wait names itself instead of printing an empty code.
    expect(await screen.findByText(en.oauthWaiting)).toBeTruthy()
  })

  it('lands on the signed-in row when the login completes, notifying the parent', async () => {
    const scripted = scriptedOAuth({
      loginStatus: vi.fn(() => Promise.resolve(ok({
        phase: 'completed' as const,
        account: 'user@example.com',
      }))),
    })
    const { onChanged } = mountPanel(scripted)

    fireEvent.click(await screen.findByText(en.oauthSignIn))

    expect(await screen.findByText(en.oauthLoggedIn)).toBeTruthy()
    expect(screen.getByText(/user@example\.com/)).toBeTruthy()
    expect(screen.getByText(en.oauthSignOut)).toBeTruthy()
    await waitFor(() => { expect(onChanged).toHaveBeenCalled() })
  })

  it('shows the flow\u2019s failure text and offers a retry', async () => {
    const scripted = scriptedOAuth({
      loginStatus: vi.fn(() => Promise.resolve(ok({ phase: 'failed' as const, error: 'authorization rejected' }))),
    })
    mountPanel(scripted)

    fireEvent.click(await screen.findByText(en.oauthSignIn))

    expect(await screen.findByText('authorization rejected')).toBeTruthy()
    expect(screen.getByText(en.oauthFailed)).toBeTruthy()
    fireEvent.click(screen.getByText(en.oauthRetry))
    await waitFor(() => { expect(scripted.face.llm.loginStart).toHaveBeenCalledTimes(2) })
  })

  it('surfaces a rejected loginStart instead of waiting forever', async () => {
    const loginStart = vi.fn(() => Promise.resolve(
      fail('provider "openai-codex" is not active; configure it on the Models page first', 'provider-inactive'),
    ))
    const scripted = scriptedOAuth({ loginStart })
    // The route is already registered, so the rejection is the host's own
    // refusal rather than a missed activation.
    mountPanel(scripted, { active: true })

    fireEvent.click(await screen.findByText(en.oauthSignIn))

    expect(await screen.findByText(/not active/)).toBeTruthy()
    expect(screen.getByText(en.oauthFailed)).toBeTruthy()
    expect(scripted.face.settings.mutate).not.toHaveBeenCalled()
  })

  it('cancels a waiting login back to the idle posture', async () => {
    const scripted = scriptedOAuth({
      loginStatus: vi.fn(() => Promise.resolve(ok({
        phase: 'waiting' as const,
        deviceCode: { verificationUri: 'https://chatgpt.com/activate', userCode: 'ABCD-EFGH' },
      }))),
    })
    mountPanel(scripted)

    fireEvent.click(await screen.findByText(en.oauthSignIn))
    await screen.findByText('ABCD-EFGH')
    fireEvent.click(screen.getByText(en.oauthCancel))

    expect(scripted.face.llm.loginCancel).toHaveBeenCalledWith({ provider: 'openai-codex' })
    expect(await screen.findByText(en.oauthSignIn)).toBeTruthy()
  })

  it('signs out back to the idle posture', async () => {
    const scripted = scriptedOAuth({ status: { configured: true, account: 'user@example.com' } })
    scripted.face.llm.logout = vi.fn(() => {
      scripted.setStatus({})
      return Promise.resolve(ok({}))
    })
    mountPanel(scripted)

    expect(await screen.findByText(/user@example\.com/)).toBeTruthy()
    fireEvent.click(screen.getByText(en.oauthSignOut))

    await waitFor(() => { expect(scripted.face.llm.logout).toHaveBeenCalledWith({ provider: 'openai-codex' }) })
    expect(await screen.findByText(en.oauthSignIn)).toBeTruthy()
    expect(screen.queryByText(/user@example\.com/)).toBeNull()
  })
})

describe('Models section oauth wiring', () => {
  const PiAiConfig = Schema.object({
    providers: Schema.dict(Schema.object({
      apiKeyEnv: Schema.string(),
      baseURL: Schema.string(),
    })),
  })

  function oauthNamespace(profile: Record<string, unknown>): SettingsNamespaceView {
    return {
      ns: 'llm-pi-ai',
      schema: JSON.parse(JSON.stringify(PiAiConfig.toJSON())) as unknown,
      value: { providers: profile },
      base: { providers: {} },
      user: { providers: profile },
      applies: 'live',
      secrets: [],
      revision: 3,
    }
  }

  async function mountOAuthSection(options: { profile: Record<string, unknown>; active: boolean }) {
    const { profile, active } = options
    const namespace = oauthNamespace(profile)
    const face = {
      llm: {
        providers: vi.fn(() => Promise.resolve(ok({
          providers: [{
            provider: 'openai-codex',
            displayName: 'openai-codex',
            settingsNs: 'llm-pi-ai',
            settingsPath: ['providers', 'openai-codex'],
            active,
            auth: 'oauth' as const,
          }],
        }))),
        models: vi.fn(() => Promise.resolve(ok({ groups: [], failures: [] }))),
        discoverModels: vi.fn(() => Promise.resolve(ok({ models: [] }))),
        authStatus: vi.fn(() => Promise.resolve(ok({
          providers: [{ provider: 'openai-codex', method: 'oauth' as const }],
        }))),
        loginStart: vi.fn(() => Promise.resolve(ok({}))),
        loginStatus: vi.fn(() => Promise.resolve(ok({ phase: 'idle' as const }))),
        loginCancel: vi.fn(() => Promise.resolve(ok({}))),
        logout: vi.fn(() => Promise.resolve(ok({}))),
      },
      settings: {
        describe: vi.fn(() => Promise.resolve(ok({ writable: true, namespaces: [namespace] }))),
        update: vi.fn(),
        replace: vi.fn(),
        mutate: vi.fn(() => Promise.resolve(ok(namespace))),
      },
      credentials: {
        describe: vi.fn(() => Promise.resolve(ok({ credentials: {} }))),
        set: vi.fn(),
        unset: vi.fn(),
      },
    }
    const controller = new ModelsSettingsStore(face as never)
    await controller.load()
    render(<ModelsSection
      controller={controller}
      useSnapshot={bindSnapshotSelector(controller.store)}
      api={face as never}
      t={t}
    />)
    return face
  }

  it('opens the sign-in panel for an oauth route instead of the key field', async () => {
    // A stored profile makes the route a configured row; its oauth posture
    // decides that the editor opens on the sign-in panel.
    await mountOAuthSection({ profile: { 'openai-codex': {} }, active: true })

    fireEvent.click(screen.getByText(en.edit))

    expect(await screen.findByText(en.oauthSignIn)).toBeTruthy()
    // The api-key machinery is absent from the oauth card entirely.
    expect(screen.queryByLabelText(en.keyInput)).toBeNull()
    expect(screen.queryByText(en.apply)).toBeNull()
  })

  it('offers the sign-in panel for a dormant oauth route in the add flow', async () => {
    await mountOAuthSection({ profile: {}, active: false })

    fireEvent.click(screen.getByText(en.add))

    expect(await screen.findByText(en.oauthSignIn)).toBeTruthy()
    expect(screen.queryByLabelText(en.keyInput)).toBeNull()
  })
})
