import type { ComponentChildren } from 'preact';
import { useLocation } from 'preact-iso';
import { LOCALES, LOCALE_NAMES, isLocale } from '../../shared/i18n';
import { api } from '../lib/api';
import { useApp } from '../lib/context';

const SOURCE_URL = 'https://github.com/ricokahler/longtweet.io';

export function Layout({ children }: { children: ComponentChildren }) {
  const { t, config, session, clearSession, locale, setLocale } = useApp();
  const { route, path } = useLocation();
  const siteName = config?.siteName ?? 'Long Tweet';

  const signOut = async () => {
    try {
      await api.signOut();
    } catch {
      // The session is dropped locally either way.
    }
    clearSession();
    route('/');
  };

  const current = (href: string) => (path === href ? 'page' : undefined);

  return (
    <div class="shell">
      <a class="skip-link" href="#main">
        {t('nav.skip')}
      </a>
      <header class="site-header">
        <div class="container header-row">
          <a class="brand" href="/">
            {siteName}
          </a>
          <nav aria-label={t('nav.main')}>
            <ul class="nav-list">
              <li>
                <a class="button button-primary" href="/compose" aria-current={current('/compose')}>
                  {t('nav.compose')}
                </a>
              </li>
              {session ? (
                <>
                  <li>
                    <a href="/posts" aria-current={current('/posts')}>
                      {t('nav.posts')}
                    </a>
                  </li>
                  <li>
                    <button type="button" class="link-button" onClick={() => void signOut()}>
                      {t('nav.signOut')}
                    </button>
                  </li>
                </>
              ) : (
                <li>
                  <a href="/sign-in" aria-current={current('/sign-in')}>
                    {t('nav.signIn')}
                  </a>
                </li>
              )}
            </ul>
          </nav>
        </div>
      </header>
      <main id="main" class="container main" tabIndex={-1}>
        {children}
      </main>
      <footer class="site-footer">
        <div class="container footer-row">
          <ul class="footer-links">
            <li>
              <a href="/about">{t('footer.about')}</a>
            </li>
            <li>
              <a href="/privacy">{t('footer.privacy')}</a>
            </li>
            <li>
              <a href="/terms">{t('footer.terms')}</a>
            </li>
            <li>
              <a href={SOURCE_URL} rel="noopener">
                {t('footer.source')}
              </a>
            </li>
          </ul>
          <label class="language-switcher">
            <span>{t('footer.language')}</span>
            <select
              value={locale}
              onChange={(event) => {
                const value = event.currentTarget.value;
                if (isLocale(value)) setLocale(value);
              }}
            >
              {LOCALES.map((code) => (
                <option key={code} value={code} lang={code}>
                  {LOCALE_NAMES[code]}
                </option>
              ))}
            </select>
          </label>
          <p class="tagline">{t('footer.tagline')}</p>
        </div>
      </footer>
    </div>
  );
}
