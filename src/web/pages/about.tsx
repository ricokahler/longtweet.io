import { useApp } from '../lib/context';
import { useDocumentTitle } from '../lib/hooks';

export function About() {
  const { t, config } = useApp();
  const siteName = config?.siteName ?? 'Long Tweet';
  useDocumentTitle(t('footer.about'));
  return (
    <article class="prose page-text">
      <h1>{t('about.title', { siteName })}</h1>
      <h2>{t('about.whatTitle')}</h2>
      <p>{t('about.what', { siteName })}</p>
      <h2>{t('about.howTitle')}</h2>
      <p>{t('about.how')}</p>
      <h2>{t('about.principlesTitle')}</h2>
      <ul>
        <li>{t('about.principleNoAds')}</li>
        <li>{t('about.principleUnlisted')}</li>
        <li>{t('about.principleSmall')}</li>
        <li>{t('about.principleOpen')}</li>
      </ul>
      <p class="muted">{t('about.affiliation', { siteName })}</p>
    </article>
  );
}
