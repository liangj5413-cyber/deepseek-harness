/**
 * The OAuth sign-in surface for one provider route, driven through the `llm`
 * login remotes: a device-code flow with a polling wait state, plus the
 * signed-in/out posture read from `llm.authStatus`.
 *
 * The panel owns the flow end to end. Signing in on a dormant route first
 * materializes its profile (`settings.mutate`), because the host refuses to
 * start a login for a route it does not yet serve; the completion of a login
 * notifies the owning surface so it can re-join the provider directory. The
 * user walks away through the 取消登录 button, which cancels the flow and
 * returns the panel to the idle posture. A failure names itself and offers a
 * retry instead of stranding the card.
 */

import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { IApiClient } from '@deepseek-ai/dsh-api-remotes/client'
import type { en } from './locales.ts'
import { messageOf } from './store.ts'
import styles from './ModelsSection.module.css'

/** One login step the panel drives. */
type OAuthPhase = 'idle' | 'starting' | 'waiting' | 'completed' | 'failed'

/**
 * The device-code step of a waiting login, as `llm.loginStatus` reports it.
 * Kept local because the assembly barrel does not re-export the host's view
 * type; the wire shape is the contract.
 */
interface DeviceCodeView {
  verificationUri: string
  userCode: string
  intervalSeconds?: number
  expiresInSeconds?: number
}

/** How long the completion flash stays before the panel settles into idle. */
const COMPLETED_HOLD_MS = 1200

/** How often the panel re-reads the login state while waiting. */
const POLL_INTERVAL_MS = 2000

/** Props of {@link OAuthLoginPanel}. */
export interface OAuthLoginPanelProps {
  /** Provider route id to sign in and out of. */
  provider: string
  /** Whether the route is registered; a dormant route is activated on sign-in. */
  active: boolean
  /** Settings namespace the route's profile lives in (activation write). */
  settingsNs: string
  /** Revision the activation write is judged against. */
  expectedRevision: number
  /** Disable the actions (read-only settings provider). */
  readOnly: boolean
  /** Wire faces for the activation write and the login flow. */
  api: Pick<IApiClient, 'settings' | 'llm'>
  /** Section copy. */
  t: (key: keyof typeof en) => string
  /** A login completed; refresh the owning surface's provider join. */
  onChanged: () => void
}

/**
 * The signed-in line: the account identity when the adapter discloses one,
 * otherwise the posture alone with the account slot dropped rather than
 * printed empty.
 * @param t - the section localizer.
 * @param account - the OAuth account identity, when known.
 * @returns the rendered label.
 */
function signedInLabel(t: (key: keyof typeof en) => string, account: string | undefined): string {
  if (account !== undefined) return t('oauthSignedIn').replace('{account}', account)
  return t('oauthSignedIn')
    .replace('（账号 {account}）', '')
    .replace(' {account}', '')
    .replace('{account}', '')
}

/**
 * Render one provider's OAuth sign-in panel.
 * @param props - the route identity, wire faces, and copy.
 * @returns the sign-in surface for the route's current flow step.
 */
export function OAuthLoginPanel(props: OAuthLoginPanelProps): ReactNode {
  const { provider, api, t } = props
  const [phase, setPhase] = useState<OAuthPhase>('idle')
  /** The idle posture: whether a credential is stored, and under which account. */
  const [configured, setConfigured] = useState(false)
  const [account, setAccount] = useState<string | undefined>(undefined)
  /** The device-code step a waiting login has issued, once it has. */
  const [deviceCode, setDeviceCode] = useState<DeviceCodeView | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [signingOut, setSigningOut] = useState(false)

  /**
   * Re-read the route's posture. A row the adapter does not report reads as
   * not signed in, matching the host's own handling of an unregistered route.
   * @returns nothing; the panel state carries the answer.
   */
  const refresh = async (): Promise<void> => {
    try {
      const response = await api.llm.authStatus({})
      if (!response.result.ok) return
      const row = response.result.value.providers.find(entry => entry.provider === provider)
      setConfigured(row?.configured === true)
      setAccount(row?.account)
    } catch {
      // The posture stays as rendered; the next explicit action re-reads it.
    }
  }

  // The idle posture is read once at mount, like the editor's key-state hint;
  // every flow step that can move the credential re-reads it through `refresh`.
  useEffect(() => {
    let stale = false
    void api.llm.authStatus({}).then(
      (response) => {
        if (stale || !response.result.ok) return
        const row = response.result.value.providers.find(entry => entry.provider === provider)
        setConfigured(row?.configured === true)
        setAccount(row?.account)
      },
      () => undefined,
    )
    return () => { stale = true }
  }, [api.llm, provider])

  // The waiting loop: read the login state, show the device code once the
  // flow issues one, and stop on completion, failure, or unmount.
  useEffect(() => {
    if (phase !== 'waiting') return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = (): void => {
      void api.llm.loginStatus({ provider }).then(
        (response) => {
          if (cancelled || !response.result.ok) return
          const status = response.result.value
          if (status.phase === 'completed') {
            setPhase('completed')
            setAccount(status.account)
            setDeviceCode(undefined)
            setError(undefined)
            props.onChanged()
            return
          }
          if (status.phase === 'failed') {
            setPhase('failed')
            setDeviceCode(undefined)
            setError(status.error ?? t('oauthFailed'))
            return
          }
          // Still waiting (or idle while the flow spins up): the device code
          // may not have been issued yet, so the loop keeps reading.
          if (status.deviceCode !== undefined) setDeviceCode(status.deviceCode)
          timer = setTimeout(poll, POLL_INTERVAL_MS)
        },
        // A rejected transport is a detour, not a dead end: the flow may still
        // be running, so the next poll keeps the wait honest.
        () => { timer = setTimeout(poll, POLL_INTERVAL_MS) },
      )
    }
    poll()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [phase, api.llm, provider, t, props.onChanged])

  // The completion flash settles into the idle posture, where the same
  // signed-in row renders without the success line.
  useEffect(() => {
    if (phase !== 'completed') return
    const timer = setTimeout(() => { setPhase('idle') }, COMPLETED_HOLD_MS)
    return () => { clearTimeout(timer) }
  }, [phase])

  /** Start the login: activate a dormant route, then ask the host to run it. */
  const start = async (): Promise<void> => {
    setPhase('starting')
    setError(undefined)
    try {
      if (!props.active) {
        const activated = await api.settings.mutate({
          ns: props.settingsNs,
          ops: [{ op: 'set', path: ['providers', props.provider], value: {} }],
          expectedRevision: props.expectedRevision,
        })
        if (!activated.result.ok) {
          setError(activated.result.error.code === 'settings-conflict'
            ? t('conflict')
            : activated.result.error.message)
          setPhase('failed')
          return
        }
      }
      const started = await api.llm.loginStart({ provider })
      if (!started.result.ok) {
        setError(started.result.error.message)
        setPhase('failed')
        return
      }
      setPhase('waiting')
    } catch (error) {
      setError(messageOf(error))
      setPhase('failed')
    }
  }

  /** Stop a waiting login and return to the idle posture. */
  const cancel = async (): Promise<void> => {
    setDeviceCode(undefined)
    try {
      await api.llm.loginCancel({ provider })
    } catch {
      // The flow may already have finished; the posture refresh below decides.
    }
    await refresh()
    setPhase('idle')
  }

  /** Remove the route's stored OAuth credential. */
  const signOut = async (): Promise<void> => {
    setSigningOut(true)
    setError(undefined)
    try {
      const response = await api.llm.logout({ provider })
      if (!response.result.ok) {
        setError(response.result.error.message)
        return
      }
      await refresh()
    } catch (error) {
      setError(messageOf(error))
    } finally {
      setSigningOut(false)
    }
  }

  const signedInRow = (
    <div className={styles['rowHead']}>
      <span className={styles['rowName']}>{signedInLabel(t, account)}</span>
      <span className={styles['rowActions']}>
        <button
          type="button"
          className={styles['secondaryButton']}
          disabled={props.readOnly || signingOut}
          onClick={() => { void signOut() }}
        >
          {t('oauthSignOut')}
        </button>
      </span>
    </div>
  )

  if (phase === 'starting') {
    return <p className={styles['advancedHint']}>{t('oauthWaiting')}</p>
  }

  if (phase === 'waiting') {
    if (deviceCode === undefined) {
      return <p className={styles['advancedHint']}>{t('oauthWaiting')}</p>
    }
    return (
      <>
        <div className={styles['field']}>
          <a
            className={styles['oauthLink']}
            href={deviceCode.verificationUri}
            target="_blank"
            rel="noreferrer"
          >
            {t('oauthOpenLink')}
          </a>
          <span className={styles['fieldLabel']}>{t('oauthEnterCode')}</span>
          {/* The code is selectable in one click, which is how the user copies it. */}
          <span className={styles['oauthCode']}>{deviceCode.userCode}</span>
          {deviceCode.expiresInSeconds === undefined
            ? null
            : (
              <span className={styles['advancedHint']}>
                {t('oauthExpiresIn').replace(
                  '{minutes}',
                  String(Math.max(1, Math.ceil(deviceCode.expiresInSeconds / 60))),
                )}
              </span>
            )}
        </div>
        <div className={styles['editorActions']}>
          <button
            type="button"
            className={styles['secondaryButton']}
            onClick={() => { void cancel() }}
          >
            {t('oauthCancel')}
          </button>
        </div>
      </>
    )
  }

  if (phase === 'completed') {
    return (
      <>
        <p className={styles['savedNotice']} role="status" aria-live="polite">{t('oauthLoggedIn')}</p>
        {signedInRow}
      </>
    )
  }

  if (phase === 'failed') {
    return (
      <>
        <p className={styles['error']}>{t('oauthFailed')}</p>
        {error === undefined ? null : <p className={styles['error']}>{error}</p>}
        <div className={styles['editorActions']}>
          <button
            type="button"
            className={styles['secondaryButton']}
            onClick={() => { void start() }}
          >
            {t('oauthRetry')}
          </button>
        </div>
      </>
    )
  }

  return (
    <>
      {configured
        ? signedInRow
        : (
          <button
            type="button"
            className={styles['primaryButton']}
            disabled={props.readOnly}
            onClick={() => { void start() }}
          >
            {t('oauthSignIn')}
          </button>
        )}
      {error === undefined ? null : <p className={styles['error']}>{error}</p>}
    </>
  )
}
