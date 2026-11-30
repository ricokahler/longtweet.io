import { useApp } from '../lib/context';
import { useDocumentTitle } from '../lib/hooks';

export function NotFound() {
  const { t } = useApp();
  useDocumentTitle(t('notFound.title'));
  return (
    <div class="state">
      <h1 class="title">{t('notFound.title')}</h1>
      <p class="copy">{t('notFound.body')}</p>
      <a class="btn btn--secondary" href="/">
        {t('notFound.home')}
      </a>
    </div>
  );
}
