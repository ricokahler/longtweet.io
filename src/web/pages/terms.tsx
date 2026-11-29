import { useApp } from '../lib/context';
import { useDocumentTitle } from '../lib/hooks';

export function Terms() {
  const { t, siteName } = useApp();
  useDocumentTitle(t('terms.title'));
  return (
    <div class="prose-page">
      <h1 class="title">{t('terms.title')}</h1>
      <div class="prose">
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
      </div>
    </div>
  );
}
