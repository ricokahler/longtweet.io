import { useApp } from '../lib/context';
import { useDocumentTitle } from '../lib/hooks';

export function Home() {
  const { t, config, session } = useApp();
  const siteName = config?.siteName ?? 'Long Tweet';
  useDocumentTitle(null);

  return (
    <div class="home">
      <section class="hero" aria-labelledby="home-title">
        <h1 id="home-title">{t('home.title')}</h1>
        <p class="lead">{t('home.lead', { siteName })}</p>
        <p class="hero-actions">
          {session ? (
            <>
              <a class="button button-primary button-large" href="/compose">
                {t('home.ctaCompose')}
              </a>
              <span class="muted">{t('home.signedInAs', { handle: session.user.handle })}</span>
            </>
          ) : (
            <a class="button button-primary button-large" href="/sign-in">
              {t('home.ctaSignIn')}
            </a>
          )}
        </p>
      </section>
      <ul class="points">
        <li>{t('home.pointFree')}</li>
        <li>{t('home.pointFast')}</li>
        <li>{t('home.pointUnlisted')}</li>
        <li>{t('home.pointOpen')}</li>
      </ul>
    </div>
  );
}
