import type { ComponentChildren } from 'preact';
import { useEffect } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import { LOCALES, LOCALE_NAMES, type Locale } from '../../shared/i18n';
import { localeFromQuery, useApp } from '../lib/context';
import { displayHandle } from '../lib/hooks';
import { Rich } from './rich';
import { ToastRegion } from './toast';

export const SOURCE_URL = 'https://github.com/ricokahler/longtweet.io';
const AUTHOR_URL = 'https://x.com/ricokahler';

// The page frame (design/DESIGN.md, "Masthead" and "Footer"): one column with
// the nameplate and a rule on top, the four languages, the site links and
// the colophon at the bottom.

export function Layout({ children }: { children: ComponentChildren }) {
  const { t, locale, setLocale } = useApp();
  const { path, query } = useLocation();

  // A language link (?lang=es) switches the interface and is remembered.
  const fromQuery = localeFromQuery(query.lang);
  useEffect(() => {
    if (fromQuery && fromQuery !== locale) setLocale(fromQuery);
  }, [fromQuery, locale, setLocale]);

  return (
    <>
      <a class="skip-link" href="#main">
        {t('nav.skip')}
      </a>
      <div class="page">
        <Masthead path={path} />
        <main id="main" class={path === '/compose' ? 'main main--compose' : 'main'} tabIndex={-1}>
          {children}
        </main>
        <Footer path={path} query={query} />
      </div>
      <ToastRegion />
    </>
  );
}

function Masthead({ path }: { path: string }) {
  const { t, siteName, session } = useApp();
  const signingIn = path === '/sign-in' || path === '/callback';

  // Signed in, every page but compose has a Write button beside the handle.
  const withWrite = session !== null && path !== '/compose';
  let nav: ComponentChildren = null;
  if (session) {
    nav = (
      <>
        <a
          class="nav__link nav__account"
          href="/posts"
          aria-current={path === '/posts' ? 'page' : undefined}
        >
          <span class="visually-hidden">{t('nav.myPosts')} </span>
          <span class="nav__handle">{displayHandle(session.user)}</span>
        </a>
        {withWrite && (
          <a class="btn btn--secondary" href="/compose">
            {t('nav.write')}
          </a>
        )}
      </>
    );
  } else if (!signingIn) {
    nav = (
      <a class="nav__link" href="/sign-in">
        {t('nav.signIn')}
      </a>
    );
  }

  return (
    <header class="masthead">
      <a class="wordmark" href="/" aria-label={siteName}>
        <span class="wordmark__mark" aria-hidden="true">
          ¶
        </span>
        <span>{siteName}</span>
      </a>
      {nav && (
        <nav class={withWrite ? 'nav nav--write' : 'nav'} aria-label={t('nav.account')}>
          {nav}
        </nav>
      )}
    </header>
  );
}

function languageHref(path: string, query: Record<string, string>, code: Locale): string {
  const params = new URLSearchParams(query);
  params.set('lang', code);
  return `${path}?${params.toString()}`;
}

function Footer({ path, query }: { path: string; query: Record<string, string> }) {
  const { t, locale, siteName, session } = useApp();
  return (
    <footer class="footer">
      <nav aria-label={t('nav.language')}>
        <ul class="langs">
          {LOCALES.map((code) => (
            <li key={code}>
              {code === locale ? (
                <span lang={code} aria-current="true">
                  {LOCALE_NAMES[code]}
                </span>
              ) : (
                <a href={languageHref(path, query, code)} lang={code} hreflang={code}>
                  {LOCALE_NAMES[code]}
                </a>
              )}
            </li>
          ))}
        </ul>
      </nav>
      <nav aria-label={t('nav.site')}>
        <ul class="footer__links">
          {session && (
            // On a narrow screen the masthead leaves the handle out, so My
            // posts is here too, on every page.
            <li>
              <a href="/posts" aria-current={path === '/posts' ? 'page' : undefined}>
                {t('footer.myPosts')}
              </a>
            </li>
          )}
          <li>
            <a href="/about">{t('footer.about')}</a>
          </li>
          <li>
            <a href="/terms">{t('footer.terms')}</a>
          </li>
          <li>
            <a href="/privacy">{t('footer.privacy')}</a>
          </li>
          <li>
            <a href={SOURCE_URL} rel="noopener">
              {t('footer.source')}
            </a>
          </li>
        </ul>
      </nav>
      <p class="footer__colophon">
        <Rich
          text={t('footer.colophon', { siteName })}
          parts={{
            author: (
              <a href={AUTHOR_URL} rel="noopener">
                @ricokahler
              </a>
            ),
          }}
        />
      </p>
    </footer>
  );
}
