import { useEffect, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import { api, ApiError } from '../lib/api';
import { useApp } from '../lib/context';
import { safeNext, useDocumentTitle } from '../lib/hooks';
import { STORAGE_KEYS, writeJson } from '../lib/storage';

type Mode = 'sign-in' | 'sign-up';

export function SignIn() {
  const { t, config, session, saveSession } = useApp();
  const { route, query } = useLocation();
  const next = safeNext(query.next);
  const siteName = config?.siteName ?? 'Long Tweet';
  const [mode, setMode] = useState<Mode>('sign-in');
  const [handle, setHandle] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useDocumentTitle(t('signIn.title'));

  useEffect(() => {
    if (session) route(next, true);
  }, [session, next, route]);

  const canSignUp = config?.signIn.localSignUp ?? true;
  const activeMode: Mode = canSignUp ? mode : 'sign-in';

  const submit = async (event: Event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result =
        activeMode === 'sign-up'
          ? await api.signUp(handle, password)
          : await api.signIn(handle, password);
      saveSession(result);
    } catch (caught) {
      setError(t(caught instanceof ApiError ? caught.messageKey : 'errors.internal'));
      setBusy(false);
    }
  };

  const signInWithX = async () => {
    setBusy(true);
    setError(null);
    try {
      const { state, authorizeUrl } = await api.startX();
      writeJson(STORAGE_KEYS.xState, { state, next });
      window.location.assign(authorizeUrl);
    } catch (caught) {
      setError(t(caught instanceof ApiError ? caught.messageKey : 'errors.x_failed'));
      setBusy(false);
    }
  };

  const errorId = 'sign-in-error';

  return (
    <div class="narrow">
      <h1>{t('signIn.title')}</h1>
      {error && (
        <p id={errorId} class="notice notice-error" role="alert">
          {error}
        </p>
      )}
      {config?.signIn.x && (
        <section class="card" aria-label={t('signIn.withX')}>
          <button
            type="button"
            class="button button-x button-large"
            onClick={() => void signInWithX()}
            disabled={busy}
          >
            {t('signIn.withX')}
          </button>
          <p class="hint">{t('signIn.xNote')}</p>
          <p class="divider" aria-hidden="true">
            <span>{t('signIn.or')}</span>
          </p>
        </section>
      )}
      <section class="card" aria-labelledby="local-title">
        <h2 id="local-title">{t('signIn.localTitle', { siteName })}</h2>
        {canSignUp ? (
          <div class="segmented" role="group" aria-label={t('signIn.localTitle', { siteName })}>
            <button
              type="button"
              aria-pressed={activeMode === 'sign-in'}
              onClick={() => setMode('sign-in')}
            >
              {t('signIn.tabSignIn')}
            </button>
            <button
              type="button"
              aria-pressed={activeMode === 'sign-up'}
              onClick={() => setMode('sign-up')}
            >
              {t('signIn.tabSignUp')}
            </button>
          </div>
        ) : (
          <p class="hint">{t('signIn.signupsClosed')}</p>
        )}
        <form
          class="form"
          onSubmit={(event) => void submit(event)}
          aria-describedby={error ? errorId : undefined}
        >
          <div class="field">
            <label for="handle">{t('signIn.handle')}</label>
            <input
              id="handle"
              name="username"
              autocomplete="username"
              autocapitalize="none"
              spellcheck={false}
              required
              minLength={3}
              maxLength={30}
              pattern={activeMode === 'sign-up' ? '[A-Za-z0-9_]{3,30}' : undefined}
              aria-describedby={activeMode === 'sign-up' ? 'handle-hint' : undefined}
              value={handle}
              onInput={(event) => setHandle(event.currentTarget.value)}
            />
            {activeMode === 'sign-up' && (
              <p id="handle-hint" class="hint">
                {t('signIn.handleHint')}
              </p>
            )}
          </div>
          <div class="field">
            <label for="password">{t('signIn.password')}</label>
            <input
              id="password"
              name="password"
              type="password"
              autocomplete={activeMode === 'sign-up' ? 'new-password' : 'current-password'}
              required
              minLength={activeMode === 'sign-up' ? 8 : undefined}
              maxLength={256}
              aria-describedby={activeMode === 'sign-up' ? 'password-hint' : undefined}
              value={password}
              onInput={(event) => setPassword(event.currentTarget.value)}
            />
            {activeMode === 'sign-up' && (
              <p id="password-hint" class="hint">
                {t('signIn.passwordHint')}
              </p>
            )}
          </div>
          <button type="submit" class="button button-primary" disabled={busy}>
            {busy
              ? t('signIn.working')
              : activeMode === 'sign-up'
                ? t('signIn.submitSignUp')
                : t('signIn.submitSignIn')}
          </button>
        </form>
      </section>
    </div>
  );
}
