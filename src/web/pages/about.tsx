import { useApp } from '../lib/context';
import { useDocumentTitle } from '../lib/hooks';

export function About() {
  const { t, siteName } = useApp();
  useDocumentTitle(t('footer.about'));
  return (
    <div class="prose-page">
      <h1 class="title">{t('about.title', { siteName })}</h1>
      <div class="prose">
        <p>{t('about.intro', { siteName })}</p>
        <h2>{t('about.howTitle')}</h2>
        <p>{t('about.how')}</p>
        <h2>{t('about.principlesTitle')}</h2>
        <ul>
          <li>{t('about.principleNoAds')}</li>
          <li>{t('about.principleUnlisted')}</li>
          <li>{t('about.principleSmall')}</li>
          <li>{t('about.principleOpen')}</li>
        </ul>
        <h2>{t('about.historyTitle')}</h2>
        <p>{t('about.history', { siteName })}</p>
      </div>
    </div>
  );
}
