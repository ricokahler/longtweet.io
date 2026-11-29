import { useEffect, useRef, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import { api } from '../lib/api';
import { useApp } from '../lib/context';
import { safeNext, useDocumentTitle } from '../lib/hooks';
import { readJson, remove, STORAGE_KEYS } from '../lib/storage';

// X sends the browser back here with ?oauth_token=...&oauth_verifier=...
// (or ?denied=... when the person cancels on X).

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
    <div class="narrow">
      <h1 class="title">{t('signIn.title')}</h1>
      {status === 'working' ? (
        <p class="meta" role="status">
          {t('callback.working')}
        </p>
      ) : (
        <div class="panel panel--error" role="alert">
          <h2 class="panel__title">{t('callback.failedTitle')}</h2>
          <p class="panel__text">
            {t(status === 'denied' ? 'callback.denied' : 'callback.failed')}
          </p>
          <div class="actions panel__actions">
            <a class="btn btn--secondary" href="/sign-in">
              {t('callback.retry')}
            </a>
          </div>
        </div>
      )}
    </div>
  );
}
