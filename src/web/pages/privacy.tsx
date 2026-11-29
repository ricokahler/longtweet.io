import { useApp } from '../lib/context';
import { useDocumentTitle } from '../lib/hooks';

export function Privacy() {
  const { t, config } = useApp();
  const siteName = config?.siteName ?? 'Long Tweet';
  useDocumentTitle(t('privacy.title'));
  return (
    <article class="prose page-text">
      <h1>{t('privacy.title')}</h1>
      <p class="muted">{t('privacy.updated')}</p>
      <p>
        <strong>{t('privacy.intro')}</strong>
      </p>
      <ul>
        <li>{t('privacy.noCookies')}</li>
        <li>{t('privacy.noTrackers')}</li>
        <li>{t('privacy.unlisted')}</li>
      </ul>
      <h2>{t('privacy.storedTitle')}</h2>
      <ul>
        <li>{t('privacy.storedPosts')}</li>
        <li>{t('privacy.storedLocal', { siteName })}</li>
        <li>{t('privacy.storedX')}</li>
        <li>{t('privacy.storedSession')}</li>
        <li>{t('privacy.logs')}</li>
      </ul>
      <h2>{t('privacy.controlTitle')}</h2>
      <p>{t('privacy.control')}</p>
      <p>{t('privacy.backups')}</p>
      <p>
        <a href="https://github.com/ricokahler/longtweet.io/issues" rel="noopener">
          {t('privacy.contact')}
        </a>
      </p>
    </article>
  );
}
