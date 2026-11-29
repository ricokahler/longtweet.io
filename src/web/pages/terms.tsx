import { useApp } from '../lib/context';
import { useDocumentTitle } from '../lib/hooks';

export function Terms() {
  const { t, config } = useApp();
  const siteName = config?.siteName ?? 'Long Tweet';
  useDocumentTitle(t('terms.title'));
  return (
    <article class="prose page-text">
      <h1>{t('terms.title')}</h1>
      <ul>
        <li>{t('terms.age', { siteName })}</li>
        <li>{t('terms.content')}</li>
        <li>{t('terms.remove')}</li>
        <li>{t('terms.x')}</li>
        <li>{t('terms.asIs')}</li>
        <li>{t('terms.changes')}</li>
      </ul>
      <p>
        <a href="https://github.com/ricokahler/longtweet.io/blob/master/LICENSE" rel="noopener">
          {t('terms.license')}
        </a>
      </p>
    </article>
  );
}
