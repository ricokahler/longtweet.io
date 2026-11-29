import { useApp } from '../lib/context';
import { useDocumentTitle } from '../lib/hooks';

export function NotFound() {
  const { t } = useApp();
  useDocumentTitle(t('notFound.title'));
  return (
    <div class="narrow">
      <h1>{t('notFound.title')}</h1>
      <p>{t('notFound.body')}</p>
      <a href="/">{t('common.backHome')}</a>
    </div>
  );
}
