import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import { formatDate } from '../../shared/i18n';
import type { PostSummary } from '../../shared/types';
import { api, ApiError } from '../lib/api';
import { useApp } from '../lib/context';
import { useDocumentTitle, useRequireSession } from '../lib/hooks';

// "My posts": only the signed-in owner ever sees this list. Post pages link
// here with ?delete=<id> for their Delete button, because post pages
// themselves are static and make no API calls.

export function Posts() {
  const signedIn = useRequireSession();
  const { t, locale, clearSession } = useApp();
  const { query, route } = useLocation();
  const [posts, setPosts] = useState<PostSummary[] | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const handledDelete = useRef(false);
  useDocumentTitle(t('posts.title'));

  const showError = useCallback(
    (caught: unknown) =>
      setNotice({
        kind: 'error',
        text: t(caught instanceof ApiError ? caught.messageKey : 'errors.internal'),
      }),
    [t],
  );

  const load = useCallback(async () => {
    try {
      const result = await api.listPosts();
      setPosts(result.posts);
      return result.posts;
    } catch (caught) {
      showError(caught);
      setPosts([]);
      return [];
    }
  }, [showError]);

  const remove = useCallback(
    async (post: PostSummary) => {
      const title = post.title || post.excerpt || t('common.untitled');
      if (!window.confirm(t('posts.deleteConfirm', { title }))) return;
      setBusyId(post.id);
      try {
        await api.deletePost(post.id);
        setPosts((current) => current?.filter((p) => p.id !== post.id) ?? null);
        setNotice({ kind: 'ok', text: t('posts.deleted') });
      } catch (caught) {
        showError(caught);
      } finally {
        setBusyId(null);
      }
    },
    [t, showError],
  );

  useEffect(() => {
    if (!signedIn) return;
    void load().then((loaded) => {
      const target = query.delete;
      if (!target || handledDelete.current) return;
      handledDelete.current = true;
      route('/posts', true);
      const post = loaded.find((p) => p.id === target);
      if (post) void remove(post);
      else setNotice({ kind: 'error', text: t('errors.not_found') });
    });
    // Load once per visit; the other values are stable or read at that moment.
  }, [signedIn]);

  const download = async () => {
    setDownloading(true);
    try {
      // One part after another; each link answers with Content-Disposition:
      // attachment, so the browser saves it without leaving the page.
      let after: string | null = null;
      do {
        const part = await api.exportPart(locale, after);
        if (part.url !== null) {
          const anchor = document.createElement('a');
          anchor.href = part.url;
          anchor.download = part.fileName ?? '';
          anchor.rel = 'noopener';
          document.body.append(anchor);
          anchor.click();
          anchor.remove();
        }
        after = part.next;
        if (after !== null) {
          setNotice({ kind: 'ok', text: t('posts.downloadingPart', { part: part.part + 1 }) });
          await new Promise((resolve) => setTimeout(resolve, 800));
        }
      } while (after !== null);
      setNotice(null);
    } catch (caught) {
      showError(caught);
    } finally {
      setDownloading(false);
    }
  };

  const deleteAccount = async () => {
    const count = posts?.length ?? 0;
    if (!window.confirm(t('posts.deleteAccountConfirm', { count }))) return;
    try {
      await api.deleteAccount(() => setNotice({ kind: 'ok', text: t('posts.deletingAccount') }));
      clearSession();
      window.alert(t('posts.accountDeleted'));
      route('/');
    } catch (caught) {
      showError(caught);
    }
  };

  if (!signedIn) return null;

  return (
    <div class="posts-page">
      <div class="page-head">
        <h1>{t('posts.title')}</h1>
        <p class="muted">
          {posts ? `${t('posts.count', { count: posts.length })} · ` : ''}
          {t('posts.onlyYou')}
        </p>
      </div>
      {notice && (
        <p class={`notice ${notice.kind === 'error' ? 'notice-error' : 'notice-ok'}`} role="status">
          {notice.text}
        </p>
      )}
      {posts === null ? (
        <p class="status">{t('common.loading')}</p>
      ) : posts.length === 0 ? (
        <div class="empty">
          <p>{t('posts.empty')}</p>
          <a class="button button-primary" href="/compose">
            {t('posts.writeFirst')}
          </a>
        </div>
      ) : (
        <ul class="post-list">
          {posts.map((post) => (
            <li key={post.id} class="post-item">
              <div class="post-item-text">
                <a class="post-item-title" href={`/${post.id}`} lang={post.lang}>
                  {post.title || post.excerpt || t('common.untitled')}
                </a>
                <p class="hint">
                  {t('posts.publishedOn', { date: formatDate(locale, post.createdAt) })} ·{' '}
                  <span class="mono">/{post.id}</span>
                </p>
              </div>
              <div class="post-item-actions">
                <a class="button" href={`/${post.id}`}>
                  {t('posts.open')}
                </a>
                <button
                  type="button"
                  class="button button-danger"
                  disabled={busyId === post.id}
                  onClick={() => void remove(post)}
                >
                  {busyId === post.id ? t('posts.deleting') : t('posts.delete')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <section class="card account" aria-labelledby="account-title">
        <h2 id="account-title">{t('posts.accountTitle')}</h2>
        <div class="account-actions">
          <button
            type="button"
            class="button"
            disabled={downloading}
            onClick={() => void download()}
          >
            {downloading ? t('posts.downloading') : t('posts.download')}
          </button>
          <button type="button" class="button button-danger" onClick={() => void deleteAccount()}>
            {t('posts.deleteAccount')}
          </button>
        </div>
      </section>
    </div>
  );
}
