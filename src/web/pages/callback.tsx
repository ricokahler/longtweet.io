import { useEffect, useRef, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import { api } from '../lib/api';
import { useApp } from '../lib/context';
import { safeNext, useDocumentTitle } from '../lib/hooks';
import { readJson, remove, STORAGE_KEYS } from '../lib/storage';

// X sends the browser back here with ?oauth_token=...&oauth_verifier=...
// (or ?denied=... when the user cancels).

type Status = 'working' | 'denied' | 'failed';

export function Callback() {
  const { t, saveSession } = useApp();
  const { query, route } = useLocation();
  const [status, setStatus] = useState<Status>('working');
  const started = useRef(false);
  useDocumentTitle(t('signIn.title'));

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const saved = readJson<{ state: string; next?: string }>(STORAGE_KEYS.xState);
    remove(STORAGE_KEYS.xState);
    if (query.denied) {
      setStatus('denied');
      return;
    }
    const { oauth_token: oauthToken, oauth_verifier: oauthVerifier } = query;
    if (!saved?.state || !oauthToken || !oauthVerifier) {
      setStatus('failed');
      return;
    }
    api
      .finishX(saved.state, oauthToken, oauthVerifier)
      .then((session) => {
        saveSession(session);
        route(safeNext(saved.next), true);
      })
      .catch(() => setStatus('failed'));
  }, [query, route, saveSession]);

  return (
    <div class="narrow" aria-live="polite">
      {status === 'working' ? (
        <p class="status">{t('callback.working')}</p>
      ) : (
        <>
          <p class="notice notice-error" role="alert">
            {t(status === 'denied' ? 'callback.denied' : 'callback.failed')}
          </p>
          <a class="button" href="/sign-in">
            {t('callback.retry')}
          </a>
        </>
      )}
    </div>
  );
}
