import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { useLocation } from 'preact-iso';
import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import {
  actionError,
  AdminApiError,
  authorizePasskey,
  clientSession,
  enrollOptions,
  passkeyOptions,
  request,
  sessionInfo,
  signInOptions,
  verifyEnrollment,
  verifyPasskey,
  verifySignIn,
  withSessionLock,
  type ClientSession,
  type SessionInfo,
} from './api';
import { Dashboard } from './dashboard';
import './styles.css';

function Enrollment() {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [complete, setComplete] = useState(false);
  const [waking, setWaking] = useState(false);
  async function enroll(event: Event) {
    event.preventDefault();
    setBusy(true);
    setMessage('');
    try {
      const { id, options } = await enrollOptions(token, () => setWaking(true));
      setWaking(false);
      await verifyEnrollment(id, token, await startRegistration({ optionsJSON: options }));
      setToken('');
      setComplete(true);
    } catch (error) {
      setMessage(
        actionError(
          error,
          'Could not enroll. Check that the enrollment token is current and unused.',
        ),
      );
    } finally {
      setWaking(false);
      setBusy(false);
    }
  }
  return (
    <section class="admin-gate" lang="en">
      <h1>Enroll an admin passkey</h1>
      {complete ? (
        <p role="status">
          Passkey enrolled. <a href="/admin">Sign in to the dashboard</a>.
        </p>
      ) : (
        <form class="admin-enroll" onSubmit={(event) => void enroll(event)}>
          <label>
            Enrollment token
            <input
              type="password"
              value={token}
              onInput={(event) => setToken(event.currentTarget.value)}
              required
              minLength={24}
              maxLength={256}
              autocomplete="off"
              spellcheck={false}
            />
          </label>
          <button class="btn btn--primary" disabled={busy} type="submit">
            Create passkey
          </button>
          <p>
            <a href="/admin">Back to admin sign-in</a>
          </p>
        </form>
      )}
      {waking && <p role="status">Waking the database…</p>}
      {message && (
        <p class="admin-error" role="alert">
          {message}
        </p>
      )}
    </section>
  );
}

function OwnerDashboard({ session, signOut }: { session: ClientSession; signOut: () => void }) {
  const [info, setInfo] = useState<SessionInfo | null>(null);
  const [registration, setRegistration] = useState<Awaited<
    ReturnType<typeof authorizePasskey>
  > | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    void request<SessionInfo>('admin/session', session).then(
      (value) => {
        if (active) setInfo(value);
      },
      () => {
        if (active) setError('Could not load passkey settings. Reload the page to try again.');
      },
    );
    return () => {
      active = false;
    };
  }, [session]);

  async function addPasskey() {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      if (registration) {
        setRegistration(null);
        const response = await startRegistration({ optionsJSON: registration.options });
        const { count } = await verifyPasskey(session, registration.id, response);
        setInfo((current) => current && { ...current, count });
        setMessage('Passkey added.');
      } else {
        const first = await passkeyOptions(session);
        const response = await startAuthentication({ optionsJSON: first.options });
        setRegistration(await authorizePasskey(session, first.id, response));
      }
    } catch (error) {
      setError(
        actionError(
          error,
          'Could not add a passkey. Verify with an existing passkey and try again.',
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  async function endSession() {
    setBusy(true);
    setError('');
    try {
      await withSessionLock(() => request('admin/sign-out', session, {}));
      signOut();
    } catch {
      setError('Could not sign out. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section class="admin-gate" lang="en">
      <div class="admin-heading">
        <h1>Admin dashboard</h1>
        <button
          class="btn btn--secondary"
          type="button"
          disabled={busy}
          onClick={() => void endSession()}
        >
          Sign out
        </button>
      </div>
      <Dashboard session={session} />
      <section class="admin-section">
        <h2>Passkeys</h2>
        {info && (
          <p class="admin-note">
            {info.count} of {info.limit} passkeys registered.
          </p>
        )}
        {info && info.count < info.limit && (
          <button
            class="btn btn--secondary"
            type="button"
            disabled={busy}
            onClick={() => void addPasskey()}
          >
            {registration ? 'Create new passkey' : 'Add a passkey'}
          </button>
        )}
        {message && <p role="status">{message}</p>}
        {error && (
          <p class="admin-error" role="alert">
            {error}
          </p>
        )}
      </section>
    </section>
  );
}

function AdminSignIn() {
  const [info, setInfo] = useState<SessionInfo | null>(null);
  const [expiresAt, setExpiresAt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [waking, setWaking] = useState(false);
  const end = useCallback(() => {
    setInfo(null);
    setExpiresAt(0);
  }, []);
  const expire = useCallback(() => {
    end();
    setMessage('Your admin session ended. Sign in again.');
  }, [end]);
  const begin = useCallback((result: SessionInfo) => {
    setInfo(result);
    setExpiresAt(result.expiresAt);
  }, []);
  const session = useMemo<ClientSession | null>(
    () => (info ? clientSession(info, expire, setExpiresAt) : null),
    [info, expire],
  );

  useEffect(() => {
    let active = true;
    setBusy(true);
    void sessionInfo(() => {
      if (active) setWaking(true);
    })
      .then(
        (result) => {
          if (active) begin(result);
        },
        (error: unknown) => {
          if (active && (!(error instanceof AdminApiError) || error.code !== 'unauthorized')) {
            setMessage(actionError(error, 'Could not check your admin session.'));
          }
        },
      )
      .finally(() => {
        if (active) {
          setWaking(false);
          setBusy(false);
        }
      });
    return () => {
      active = false;
    };
  }, [begin]);

  useEffect(() => {
    if (!session || !expiresAt) return;
    const timer = window.setTimeout(
      () => void session.recheck().catch(session.expired),
      Math.max(0, expiresAt - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [session, expiresAt]);

  async function signIn() {
    setBusy(true);
    setMessage('');
    try {
      const first = await signInOptions(() => setWaking(true));
      setWaking(false);
      const result = await verifySignIn(
        first.id,
        await startAuthentication({ optionsJSON: first.options }),
      );
      begin(result);
    } catch (error) {
      setMessage(actionError(error, 'Could not sign in with that passkey.'));
    } finally {
      setWaking(false);
      setBusy(false);
    }
  }

  if (session) return <OwnerDashboard session={session} signOut={end} />;
  return (
    <section class="admin-gate" lang="en">
      <h1>Admin sign-in</h1>
      <button class="btn btn--primary" disabled={busy} type="button" onClick={() => void signIn()}>
        Sign in with a passkey
      </button>
      <p>
        <a href="/admin/enroll">Enroll with a token</a>
      </p>
      {waking && <p role="status">Waking the database…</p>}
      {message && (
        <p class="admin-error" role="alert">
          {message}
        </p>
      )}
    </section>
  );
}

export function Admin() {
  const { path } = useLocation();
  useEffect(() => {
    const previous = document.title;
    document.title = 'Long Tweet Admin';
    return () => {
      document.title = previous;
    };
  }, []);
  return path === '/admin/enroll' ? <Enrollment /> : <AdminSignIn />;
}
