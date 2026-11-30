import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import { formatDate, type Locale, type MessageKey } from '../../shared/i18n';
import { autonym } from '../../shared/languages';
import { textDirection, truncate } from '../../shared/render/text';
import type { PostSummary } from '../../shared/types';
import { ConfirmDialog } from '../components/dialog';
import { api, ApiError, isAbortError, isPinned, stillPinned, type PinnedSession } from '../lib/api';
import { useApp } from '../lib/context';
import { useDocumentTitle, useRequireSession } from '../lib/hooks';
import { readDraft, remove, STORAGE_KEYS, type Draft } from '../lib/storage';

// "My posts" (design/DESIGN.md, "My posts"): the only list of posts
// anywhere, and only its author sees it. No counts. After a post is deleted
// from its page, the author lands on /posts?deleted. /posts?delete=<id>, the
// Delete link of pages rendered before the author controls moved to
// /author.js, opens the same delete confirmation here.

export function Posts() {
  const { query } = useLocation();
  const { session } = useApp();
  if (query.deleted !== undefined) return <PostDeleted />;
  // One page per account. When the account changes (another tab signs in as
  // someone else), the page starts again from nothing, in the same render:
  // one account's list, dialogs and errors are never shown under another's name.
  return <MyPosts key={session?.user.id ?? ''} />;
}

const errorKey = (caught: unknown): MessageKey =>
  caught instanceof ApiError ? caught.messageKey : 'errors.internal';

/** "2 hours ago", "yesterday"; null for the last minute. */
export function savedWhen(locale: Locale, savedAt: string | undefined, now = Date.now()) {
  const seconds = (Date.parse(savedAt ?? '') - now) / 1000;
  if (!Number.isFinite(seconds) || Math.abs(seconds) < 60) return null;
  const format = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  const abs = Math.abs(seconds);
  if (abs < 3600) return format.format(Math.round(seconds / 60), 'minute');
  if (abs < 86_400) return format.format(Math.round(seconds / 3600), 'hour');
  return format.format(Math.round(seconds / 86_400), 'day');
}

function shortLink(url: string): string {
  return url.replace(/^https?:\/\//, '');
}

function MyPosts() {
  const signedIn = useRequireSession();
  const { t, locale, session, clearSession, showToast } = useApp();
  const { route, query } = useLocation();
  const deleteId = query.delete;
  const [posts, setPosts] = useState<PostSummary[] | null>(null);
  const [loadError, setLoadError] = useState<MessageKey | null>(null);
  const [draft, setDraft] = useState<Draft | null>(() => readDraft());
  const [downloading, setDownloading] = useState(false);
  const [downloadPart, setDownloadPart] = useState<number | null>(null);
  const [accountError, setAccountError] = useState<MessageKey | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [deleteError, setDeleteError] = useState<MessageKey | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [postToDelete, setPostToDelete] = useState<string | null>(null);
  const [deletingPost, setDeletingPost] = useState(false);
  const [postDeleteError, setPostDeleteError] = useState<MessageKey | null>(null);
  const [missingPost, setMissingPost] = useState(false);
  useDocumentTitle(t('posts.title'));

  // Each list request belongs to this page, and so to one account (see
  // Posts above). A newer request, or leaving the page for any reason, a
  // switch of account included, aborts it, and a late answer is never shown.
  const request = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoadError(null);
    try {
      const { posts: loaded } = await api.listPosts(controller.signal);
      if (request.current === controller) setPosts(loaded);
    } catch (caught) {
      if (request.current !== controller || isAbortError(caught)) return;
      setLoadError(errorKey(caught));
    }
  }, []);

  const userId = session?.user.id;
  useEffect(() => {
    if (userId) void load();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [userId, load]);

  // /posts?delete=<id>: once the list is here, ask about that post.
  useEffect(() => {
    if (!deleteId || posts === null) return;
    route('/posts', true);
    if (posts.some((post) => post.id === deleteId)) {
      setPostDeleteError(null);
      setPostToDelete(deleteId);
    } else {
      setMissingPost(true);
    }
  }, [deleteId, posts, route]);

  /**
   * The session an action is confirmed with. This page belongs to one account
   * (see Posts), so it is that account's; the action keeps it even if the
   * tab moves on to another account before it finishes.
   */
  const pin = (): PinnedSession | null =>
    session ? { token: session.token, userId: session.user.id } : null;
  const isSwitch = (caught: unknown) =>
    caught instanceof ApiError && caught.code === 'account_switched';

  const deletePost = async (id: string) => {
    const pinned = pin();
    if (!pinned) return;
    setDeletingPost(true);
    setPostDeleteError(null);
    try {
      await api.deletePost(id, pinned);
    } catch (caught) {
      if (isSwitch(caught)) {
        showToast(t('errors.account_switched'));
        return;
      }
      // A late failure for an account this tab has left is dropped.
      if (!isPinned(pinned)) return;
      setPostDeleteError(errorKey(caught));
      setDeletingPost(false);
      // Show the failure in the dialog, even if the browser closed it meanwhile.
      setPostToDelete(id);
      return;
    }
    // The post is gone. Only a tab still on its author's session says so;
    // one that moved on to another account stays where it is.
    if (isPinned(pinned)) route('/posts?deleted');
  };

  const download = async () => {
    const pinned = pin();
    if (downloading || !pinned) return;
    setDownloading(true);
    setAccountError(null);
    try {
      // One part after another; each link answers with Content-Disposition:
      // attachment, so the browser saves it without leaving the page.
      let after: string | null = null;
      do {
        const part = await api.exportPart(locale, after, pinned);
        // A part that comes back after the tab moved on is never saved.
        stillPinned(pinned);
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
          setDownloadPart(part.part + 1);
          await new Promise((resolve) => setTimeout(resolve, 800));
        }
      } while (after !== null);
    } catch (caught) {
      if (isSwitch(caught)) {
        showToast(t('errors.account_switched'));
        return;
      }
      if (!isPinned(pinned)) return;
      setAccountError(errorKey(caught));
    } finally {
      setDownloading(false);
      setDownloadPart(null);
    }
  };

  const signOut = async () => {
    const pinned = pin();
    if (!pinned) return;
    try {
      await api.signOut(pinned.token);
    } catch {
      // The session is dropped on this device either way.
    }
    // Only this session: if another account signed in meanwhile, it stays.
    if (clearSession(pinned.token)) {
      showToast(t('posts.signedOut'));
      route('/');
    }
  };

  const deleteAccount = async () => {
    const pinned = pin();
    if (!pinned) return;
    setDeletingAccount(true);
    setDeleteError(null);
    try {
      // The server can ask to wait while a publish settles; say so.
      await api.deleteAccount(pinned, () => setDeletePending(true));
      // A late answer is for the deleted account only: a tab that moved on
      // to another account hears nothing of it and stays signed in.
      if (!isPinned(pinned)) return;
      clearSession(pinned.token);
      showToast(t('posts.accountDeleted'));
      route('/');
    } catch (caught) {
      if (isSwitch(caught)) {
        // Another account signed in between two requests. Nothing is sent
        // for it; the server finishes the deletion it has recorded.
        showToast(`${t('errors.account_switched')} ${t('posts.deleteContinues')}`);
        return;
      }
      if (!isPinned(pinned)) return;
      setDeleteError(errorKey(caught));
      setDeletingAccount(false);
      setDeletePending(false);
      // Show the failure in the dialog, even if the browser closed it meanwhile.
      setConfirmDelete(true);
    }
  };

  if (!signedIn || !session) return null;

  const user = session.user;
  const draftTitle = draft
    ? draft.title.trim() || truncate(draft.markdown.trim().replace(/\s+/g, ' '), 60)
    : '';
  const when = draft ? savedWhen(locale, draft.savedAt) : null;

  return (
    <>
      <h1 class="title">{t('posts.title')}</h1>
      <p class="meta">
        {user.provider === 'x'
          ? t('posts.signedInX', { handle: user.handle })
          : t('posts.signedInLocal', { handle: user.handle })}{' '}
        {t('posts.unlisted')}
      </p>

      {draft && (
        <section class="panel panel--private posts__panel" aria-labelledby="draft-title">
          <h2 class="panel__title" id="draft-title">
            {t('posts.draftTitle')}
          </h2>
          <p class="panel__text">
            {when
              ? t('posts.draftText', { title: draftTitle, when })
              : t('posts.draftJustNow', { title: draftTitle })}
          </p>
          <div class="actions actions--stack panel__actions">
            <a class="btn btn--primary" href="/compose">
              {t('posts.keepWriting')}
            </a>
            <button
              type="button"
              class="btn btn--quiet"
              onClick={() => {
                remove(STORAGE_KEYS.draft);
                setDraft(null);
              }}
            >
              {t('posts.discardDraft')}
            </button>
          </div>
        </section>
      )}

      {missingPost && (
        <div class="panel panel--error posts__panel" role="alert">
          <p class="panel__text">{t('errors.not_found')}</p>
        </div>
      )}

      {loadError ? (
        <div class="panel panel--error posts__panel" role="alert">
          <h2 class="panel__title">{t('posts.loadFailedTitle')}</h2>
          <p class="panel__text">{t(loadError)}</p>
          <div class="actions panel__actions">
            <button type="button" class="btn btn--secondary" onClick={() => void load()}>
              {t('common.tryAgain')}
            </button>
          </div>
        </div>
      ) : posts === null ? (
        <p class="meta loading" role="status">
          {t('common.loading')}
        </p>
      ) : posts.length === 0 ? (
        <div class="empty posts__panel">
          <h2 class="empty__title">{t('posts.emptyTitle')}</h2>
          <p class="copy">{t('posts.emptyText')}</p>
          <a class="btn btn--primary" href="/compose">
            {t('posts.writeFirst')}
          </a>
        </div>
      ) : (
        <ul class="postlist" aria-label={t('posts.listLabel')}>
          {posts.map((post) => (
            <li key={post.id} class="postlist__item">
              <a class="postlist__link" href={`/${post.id}`}>
                <span
                  class={
                    post.title ? 'postlist__title' : 'postlist__title postlist__title--untitled'
                  }
                  lang={post.lang}
                  dir={textDirection(post.lang)}
                >
                  {post.title || truncate(post.excerpt, 100)}
                </span>
                <span class="postlist__meta">
                  <span>{formatDate(locale, post.createdAt)}</span>
                  <span class="mono">{shortLink(post.url)}</span>
                  <span lang={post.lang}>{autonym(post.lang)}</span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}

      <h2 class="heading">{t('posts.accountTitle')}</h2>
      <p class="meta account__text">{t('posts.downloadText')}</p>
      <div class="actions actions--stack">
        <button
          type="button"
          class="btn btn--secondary"
          aria-busy={downloading ? 'true' : undefined}
          aria-disabled={downloading ? 'true' : undefined}
          onClick={() => void download()}
        >
          {downloadPart !== null
            ? t('posts.downloadingPart', { part: downloadPart })
            : downloading
              ? t('posts.downloading')
              : t('posts.download')}
        </button>
        <button type="button" class="btn btn--quiet" onClick={() => void signOut()}>
          {t('posts.signOut')}
        </button>
        <button
          type="button"
          class="btn btn--danger actions__push"
          onClick={() => {
            setDeleteError(null);
            setConfirmDelete(true);
          }}
        >
          {t('posts.deleteAccount')}
        </button>
      </div>
      {accountError && (
        <div class="panel panel--error posts__panel" role="alert">
          <p class="panel__text">{t(accountError)}</p>
        </div>
      )}

      <ConfirmDialog
        open={confirmDelete}
        danger
        title={t('posts.deleteAccountTitle')}
        text={t('posts.deleteAccountText')}
        cancelLabel={t('posts.deleteAccountKeep')}
        confirmLabel={t('posts.deleteAccountConfirm')}
        busyLabel={t('posts.deleting')}
        busy={deletingAccount}
        error={deleteError ? t(deleteError) : null}
        status={deletePending ? t('posts.deletingAccount') : null}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => void deleteAccount()}
      />

      <ConfirmDialog
        open={postToDelete !== null}
        danger
        title={t('post.deleteTitle')}
        text={t('post.deleteText')}
        cancelLabel={t('post.deleteKeep')}
        confirmLabel={t('post.deleteConfirm')}
        busyLabel={t('post.deleting')}
        busy={deletingPost}
        error={postDeleteError ? t(postDeleteError) : null}
        onCancel={() => setPostToDelete(null)}
        onConfirm={() => {
          if (postToDelete) void deletePost(postToDelete);
        }}
      />
    </>
  );
}

function PostDeleted() {
  const signedIn = useRequireSession();
  const { t } = useApp();
  useDocumentTitle(t('deleted.title'));
  if (!signedIn) return null;
  return (
    <div class="state">
      <h1 class="title">{t('deleted.title')}</h1>
      <p class="copy">{t('deleted.text')}</p>
      <div class="actions actions--stack">
        <a class="btn btn--primary" href="/compose">
          {t('deleted.write')}
        </a>
        <a class="btn btn--quiet" href="/posts">
          {t('deleted.back')}
        </a>
      </div>
    </div>
  );
}
