import { Component, type ComponentChildren } from 'preact';
import { useApp } from '../lib/context';
import { useDocumentTitle } from '../lib/hooks';

// Catches a page that throws while rendering (or a page bundle that fails to
// load), and says so in plain words instead of leaving a blank page.

interface Props {
  children: ComponentChildren;
}

export class PageErrorBoundary extends Component<Props, { failed: boolean }> {
  override state = { failed: false };

  override componentDidCatch(error: unknown) {
    console.error(error);
    this.setState({ failed: true });
  }

  override render() {
    return this.state.failed ? <PageFailed /> : this.props.children;
  }
}

function PageFailed() {
  const { t } = useApp();
  useDocumentTitle(t('error.title'));
  return (
    <div class="state">
      <h1 class="title">{t('error.title')}</h1>
      <p class="copy">{t('error.text')}</p>
      <button type="button" class="btn btn--secondary" onClick={() => window.location.reload()}>
        {t('error.reload')}
      </button>
    </div>
  );
}
