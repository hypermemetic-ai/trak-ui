import { createSignal, Show } from 'solid-js'

export interface LoginFormProps {
  onLogin: (username: string, password: string) => Promise<void>
  /** Inline-banner variant (session-expired re-login): single row, no heading. */
  compact?: boolean
}

export function LoginForm(props: LoginFormProps) {
  const [username, setUsername] = createSignal('')
  const [password, setPassword] = createSignal('')
  const [error, setError] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)

  const submit = async (e: Event) => {
    e.preventDefault()
    setError(null)
    setBusy(true)
    try {
      await props.onLogin(username(), password())
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form class={`login-form ${props.compact ? 'compact' : ''}`} onSubmit={submit}>
      <Show when={!props.compact}>
        <h1>trak</h1>
      </Show>
      <input
        type="text"
        placeholder="username"
        autocomplete="username"
        value={username()}
        onInput={(e) => setUsername(e.currentTarget.value)}
        disabled={busy()}
      />
      <input
        type="password"
        placeholder="password"
        autocomplete="current-password"
        value={password()}
        onInput={(e) => setPassword(e.currentTarget.value)}
        disabled={busy()}
      />
      <button type="submit" disabled={busy() || !username() || !password()}>
        {busy() ? 'signing in…' : 'login'}
      </button>
      <Show when={error()}>
        <p class="error">{error()}</p>
      </Show>
    </form>
  )
}
