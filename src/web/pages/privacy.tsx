import { useApp } from '../lib/context';
import { useDocumentTitle } from '../lib/hooks';

export function Privacy() {
  const { t, siteName } = useApp();
  useDocumentTitle(t('privacy.title'));
  return (
    <div class="prose-page">
      <h1 class="title">{t('privacy.title')}</h1>
      <p class="meta">{t('privacy.updated')}</p>
      <div class="prose">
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
          <li>{t('privacy.storedDevice')}</li>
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
      </div>
    </div>
  );
}
