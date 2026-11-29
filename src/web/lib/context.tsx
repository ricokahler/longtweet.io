import { createContext, type ComponentChildren } from 'preact';
import { useCallback, useContext, useEffect, useMemo, useState } from 'preact/hooks';
import {
  createTranslator,
  isLocale,
  matchLocale,
  type Locale,
  type Translate,
} from '../../shared/i18n';
import type { PublicConfig, PublicUser, SessionResponse } from '../../shared/types';
import { api, configureApi } from './api';
import { readJson, readString, remove, STORAGE_KEYS, writeJson, writeString } from './storage';

// App-wide state: interface language, site config and the signed-in session.

export interface StoredSession {
  token: string;
  expiresAt: string;
  user: PublicUser;
}

export interface AppState {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: Translate;
  config: PublicConfig | null;
  session: StoredSession | null;
  saveSession: (session: SessionResponse) => void;
  clearSession: () => void;
}

const AppContext = createContext<AppState | null>(null);

export function initialLocale(): Locale {
  const saved = readString(STORAGE_KEYS.locale);
  if (isLocale(saved)) return saved;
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

  const setLocale = useCallback((next: Locale) => {
    writeString(STORAGE_KEYS.locale, next);
    setLocaleState(next);
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const clearSession = useCallback(() => {
    remove(STORAGE_KEYS.session);
    setSession(null);
  }, []);

  const saveSession = useCallback((next: SessionResponse) => {
    const stored: StoredSession = { token: next.token, expiresAt: next.expiresAt, user: next.user };
    writeJson(STORAGE_KEYS.session, stored);
    setSession(stored);
  }, []);

  // Set synchronously (not in an effect) so pages that fetch on mount, whose
  // effects run before this provider's, already send the token.
  configureApi({ getToken: () => loadSession()?.token ?? null, onUnauthorized: clearSession });

  useEffect(() => {
    api
      .config()
      .then(setConfig)
      .catch(() =>
        setConfig({
          stage: 'unknown',
          siteName: 'Long Tweet',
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

  useEffect(() => {
    if (config) document.title = config.siteName;
  }, [config]);

  const t = useMemo(() => createTranslator(locale), [locale]);
  const value = useMemo<AppState>(
    () => ({ locale, setLocale, t, config, session, saveSession, clearSession }),
    [locale, setLocale, t, config, session, saveSession, clearSession],
  );
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppState {
  const value = useContext(AppContext);
  if (!value) throw new Error('useApp must be used inside AppProvider');
  return value;
}
