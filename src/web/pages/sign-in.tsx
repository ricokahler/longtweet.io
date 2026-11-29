import { useEffect, useRef, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import type { MessageKey } from '../../shared/i18n';
import { LIMITS } from '../../shared/types';
import { AlertIcon } from '../components/icons';
import { Rich } from '../components/rich';
import { api, ApiError } from '../lib/api';
import { useApp } from '../lib/context';
import { safeNext, useDocumentTitle } from '../lib/hooks';
import { STORAGE_KEYS, writeJson } from '../lib/storage';

// Sign in (design/DESIGN.md, "Sign in"): X first, as the one primary action,
// then a local account. "Create a local account" swaps the form; the mode is
// in the URL so the back button undoes it.

type Mode = 'sign-in' | 'sign-up';
type Field = 'username' | 'password';

/** API errors that belong under one field. Never say which of the two was wrong on sign-in. */
const FIELD_ERRORS: Partial<Record<string, Field>> = {
  invalid_credentials: 'password',
  invalid_handle: 'username',
  handle_taken: 'username',
  invalid_password: 'password',
};

export function SignIn() {
  const { t, config, siteName, session, saveSession } = useApp();
  const { route, query, path } = useLocation();
  const next = safeNext(query.next);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<'x' | 'local' | null>(null);
  const [error, setError] = useState<{ key: MessageKey; field: Field | null } | null>(null);
  const usernameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  useDocumentTitle(t('signIn.title'));

  useEffect(() => {
    if (session) route(next, true);
  }, [session, next, route]);

  const canSignUp = config?.signIn.localSignUp ?? false;
  const mode: Mode = query.mode === 'create' && canSignUp ? 'sign-up' : 'sign-in';
  const withX = config?.signIn.x ?? false;
  const withLocal = config?.signIn.local ?? false;

  // A different form, a clean slate.
  useEffect(() => setError(null), [mode]);

  // A field error moves focus to its field, so a screen reader reads the
  // field, that it is invalid, and the error tied to it.
  useEffect(() => {
    if (error?.field === 'username') usernameRef.current?.focus();
    if (error?.field === 'password') passwordRef.current?.focus();
  }, [error]);

  const modeHref = (target: Mode) => {
    const params = new URLSearchParams(query);
    if (target === 'sign-up') params.set('mode', 'create');
    else params.delete('mode');
    const search = params.toString();
    return search ? `${path}?${search}` : path;
  };

  const fail = (caught: unknown, fallback: MessageKey) => {
    const code = caught instanceof ApiError ? caught.code : '';
    const key = caught instanceof ApiError ? caught.messageKey : fallback;
    setError({ key, field: FIELD_ERRORS[code] ?? null });
    setBusy(null);
  };

  const submit = async (event: Event) => {
    event.preventDefault();
    if (busy) return;
    setBusy('local');
    setError(null);
    try {
      const result =
        mode === 'sign-up'
          ? await api.signUp(username, password)
          : await api.signIn(username, password);
      saveSession(result);
    } catch (caught) {
      fail(caught, 'errors.internal');
    }
  };

  const signInWithX = async () => {
    if (busy) return;
    setBusy('x');
    setError(null);
    try {
      const { state, authorizeUrl } = await api.startX();
      writeJson(STORAGE_KEYS.xState, { state, next });
      window.location.assign(authorizeUrl);
    } catch (caught) {
      fail(caught, 'errors.x_failed');
    }
  };

  const fieldError = (field: Field) =>
    error?.field === field ? (
      <p class="field-error" id={`${field}-error`}>
        <AlertIcon />
        <span>{t(error.key)}</span>
      </p>
    ) : null;
  const describedBy = (field: Field, hint: boolean) =>
    [hint ? `${field}-hint` : '', error?.field === field ? `${field}-error` : '']
      .filter(Boolean)
      .join(' ') || undefined;

  const creating = mode === 'sign-up';
  const localPrimary = !withX;

  return (
    <div class="narrow signin">
      <h1 class="title">{t('signIn.title')}</h1>
      <p class="copy">{t('signIn.intro')}</p>

      {error && error.field === null && (
        <div class="panel panel--error" role="alert">
          <h2 class="panel__title">{t('signIn.failedTitle')}</h2>
          <p class="panel__text">{t(error.key)}</p>
        </div>
      )}

      {config === null && <p class="meta">{t('common.loading')}</p>}
      {config !== null && !withX && !withLocal && <p class="copy">{t('signIn.noMethods')}</p>}

      {withX && (
        <>
          <button
            type="button"
            class="btn btn--primary btn--lg btn--block"
            aria-busy={busy === 'x' ? 'true' : undefined}
            aria-disabled={busy ? 'true' : undefined}
            onClick={() => void signInWithX()}
          >
            {t('signIn.withX')}
          </button>
          <p class="fine signin__x-note">{t('signIn.xNote', { siteName })}</p>
        </>
      )}

      {withX && withLocal && <p class="divider">{t('signIn.or')}</p>}

      {withLocal && (
        <>
          <form onSubmit={(event) => void submit(event)}>
            <h2 class="form-title">{t(creating ? 'signIn.createTitle' : 'signIn.localTitle')}</h2>
            <div class="field">
              <label class="label" for="username">
                {t('signIn.username')}
              </label>
              <input
                ref={usernameRef}
                class="input"
                id="username"
                name="username"
                type="text"
                autocomplete="username"
                autocapitalize="none"
                spellcheck={false}
                required
                minLength={LIMITS.handleMin}
                maxLength={LIMITS.handleMax}
                pattern={creating ? '[A-Za-z0-9_]{3,30}' : undefined}
                aria-invalid={error?.field === 'username' ? 'true' : undefined}
                aria-describedby={describedBy('username', creating)}
                value={username}
                onInput={(event) => setUsername(event.currentTarget.value)}
              />
              {creating && (
                <p class="hint" id="username-hint">
                  {t('signIn.usernameHint')}
                </p>
              )}
              {fieldError('username')}
            </div>
            <div class="field">
              <label class="label" for="password">
                {t(creating ? 'signIn.newPassword' : 'signIn.password')}
              </label>
              <input
                ref={passwordRef}
                class="input"
                id="password"
                name="password"
                type="password"
                autocomplete={creating ? 'new-password' : 'current-password'}
                required
                minLength={creating ? LIMITS.passwordMin : undefined}
                maxLength={LIMITS.passwordMax}
                aria-invalid={error?.field === 'password' ? 'true' : undefined}
                aria-describedby={describedBy('password', creating)}
                value={password}
                onInput={(event) => setPassword(event.currentTarget.value)}
              />
              {creating && (
                <p class="hint" id="password-hint">
                  {t('signIn.passwordHint')}
                </p>
              )}
              {fieldError('password')}
            </div>
            <button
              type="submit"
              class={`btn ${localPrimary ? 'btn--primary' : 'btn--secondary'} btn--lg btn--block`}
              aria-busy={busy === 'local' ? 'true' : undefined}
              aria-disabled={busy ? 'true' : undefined}
            >
              {busy === 'local'
                ? t(creating ? 'signIn.creating' : 'signIn.signingIn')
                : t(creating ? 'signIn.create' : 'signIn.submit')}
            </button>
          </form>
          {canSignUp ? (
            <p class="meta stack-4">
              {creating ? (
                <Rich
                  text={t('signIn.haveAccount')}
                  parts={{ link: <a href={modeHref('sign-in')}>{t('signIn.signInLink')}</a> }}
                />
              ) : (
                <Rich
                  text={t('signIn.newHere')}
                  parts={{ link: <a href={modeHref('sign-up')}>{t('signIn.createLink')}</a> }}
                />
              )}
            </p>
          ) : (
            config !== null && <p class="meta stack-4">{t('signIn.signupsClosed')}</p>
          )}
          <p class="fine stack-5">{t('signIn.localNote', { siteName })}</p>
        </>
      )}
    </div>
  );
}
