import { createContext, type ComponentChildren } from 'preact';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  createTranslator,
  LOCALES,
  matchLocale,
  type Locale,
  type Translate,
} from '../../shared/i18n';
import type { PublicConfig, PublicUser, SessionResponse } from '../../shared/types';
import { api, configureApi } from './api';
import { readJson, readString, remove, STORAGE_KEYS, writeJson, writeString } from './storage';

// App-wide state: interface language, site config, the signed-in session
// and the one toast.

export interface StoredSession {
  token: string;
  expiresAt: string;
  user: PublicUser;
}

export interface Toast {
  id: number;
  message: string;
}

export interface AppState {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: Translate;
  config: PublicConfig | null;
  siteName: string;
  session: StoredSession | null;
  saveSession: (session: SessionResponse) => void;
  /**
   * Signs this tab out of a session. With a token, only that session: it is
   * removed from storage only if storage still holds it, and from this tab
   * only if it is still this tab's. Returns true when it was this tab's.
   */
  clearSession: (token?: string) => boolean;
  toast: Toast | null;
  showToast: (message: string) => void;
  dismissToast: () => void;
}

const AppContext = createContext<AppState | null>(null);

export const DEFAULT_SITE_NAME = 'Long Tweet';

/**
 * The interface language lives in the URL (?lang=es), so a language link is
 * shareable and nothing needs a cookie. The last choice is also kept in
 * browser storage, so links without ?lang (like "Write" on a post page)
 * keep it.
 */
export function localeFromQuery(value: string | null | undefined): Locale | null {
  if (!value) return null;
  const lower = value.toLowerCase();
  return LOCALES.find((locale) => locale.toLowerCase() === lower) ?? null;
}

export function initialLocale(): Locale {
  const fromUrl =
    typeof location === 'undefined'
      ? null
      : localeFromQuery(new URLSearchParams(location.search).get('lang'));
  if (fromUrl) {
    writeString(STORAGE_KEYS.locale, fromUrl);
    return fromUrl;
  }
  const saved = localeFromQuery(readString(STORAGE_KEYS.locale));
  if (saved) return saved;
  return matchLocale(typeof navigator === 'undefined' ? [] : navigator.languages);
}

function loadSession(): StoredSession | null {
  const session = readJson<StoredSession>(STORAGE_KEYS.session);
  if (!session?.token || !session.user || Date.parse(session.expiresAt) <= Date.now()) {
    return null;
  }
  return session;
}

export function AppProvider({ children }: { children: ComponentChildren }) {
  const [locale, setLocaleState] = useState<Locale>(initialLocale);
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [session, setSession] = useState<StoredSession | null>(loadSession);
  const [toast, setToast] = useState<Toast | null>(null);

  const setLocale = useCallback((next: Locale) => {
    writeString(STORAGE_KEYS.locale, next);
    setLocaleState(next);
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  // Requests use this tab's session, never whatever another tab stored
  // since: a page showing account A must not act with account B's token.
  const sessionRef = useRef(session);
  sessionRef.current = session;

  const clearSession = useCallback((token?: string) => {
    const target = token ?? sessionRef.current?.token;
    if (!target) return false;
    // A late answer for one account never signs out another: only the
    // session with this token is touched, wherever it still is.
    if (readJson<StoredSession>(STORAGE_KEYS.session)?.token === target) {
      remove(STORAGE_KEYS.session);
    }
    if (sessionRef.current?.token !== target) return false;
    sessionRef.current = null;
    setSession(null);
    return true;
  }, []);

  // Signing in or out in another tab updates this one.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === STORAGE_KEYS.session) setSession(loadSession());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const saveSession = useCallback((next: SessionResponse) => {
    const stored: StoredSession = { token: next.token, expiresAt: next.expiresAt, user: next.user };
    writeJson(STORAGE_KEYS.session, stored);
    setSession(stored);
  }, []);

  const showToast = useCallback((message: string) => {
    setToast((current) => ({ id: (current?.id ?? 0) + 1, message }));
  }, []);
  const dismissToast = useCallback(() => setToast(null), []);

  // Set synchronously (not in an effect) so pages that fetch on mount, whose
  // effects run before this provider's, already send the token.
  configureApi({
    getToken: () => sessionRef.current?.token ?? null,
    getUserId: () => sessionRef.current?.user.id ?? null,
    onUnauthorized: (token) => {
      clearSession(token);
    },
  });

  useEffect(() => {
    api
      .config()
      .then(setConfig)
      .catch(() =>
        setConfig({
          stage: 'unknown',
          siteName: DEFAULT_SITE_NAME,
          signIn: { local: true, localSignUp: true, x: false },
          limits: { titleMax: 500, markdownMax: 300_000 },
        }),
      );
  }, []);

  // On first load, confirm a stored session is still valid (it may have been
  // signed out elsewhere); a 401 clears it through onUnauthorized.
  const [checkedSession] = useState(() => session !== null);
  useEffect(() => {
    if (checkedSession) api.me().catch(() => undefined);
  }, [checkedSession]);

  const siteName = config?.siteName ?? DEFAULT_SITE_NAME;
  const t = useMemo(() => createTranslator(locale), [locale]);
  const value = useMemo<AppState>(
    () => ({
      locale,
      setLocale,
      t,
      config,
      siteName,
      session,
      saveSession,
      clearSession,
      toast,
      showToast,
      dismissToast,
    }),
    [
      locale,
      setLocale,
      t,
      config,
      siteName,
      session,
      saveSession,
      clearSession,
      toast,
      showToast,
      dismissToast,
    ],
  );
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppState {
  const value = useContext(AppContext);
  if (!value) throw new Error('useApp must be used inside AppProvider');
  return value;
}
