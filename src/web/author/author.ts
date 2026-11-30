import type { AuthorKey } from './keys';

// /author.js: the author controls of a post page (design/DESIGN.md, "Author
// controls"). The post page's inline script loads this only when the session
// in this browser belongs to the post's author, so readers never download
// it. It adds a dashed "This is your post" panel above the title, with the
// short link, Copy link, the share links and Delete.
//
// Plain DOM, no framework: it runs on a static page with a strict CSP. Its
// styles and the strings it needs are put in by scripts/author-bundle.ts.

declare const __AUTHOR_CSS__: string;
declare const __AUTHOR_STRINGS__: Record<string, Record<AuthorKey, string>>;

interface Session {
  token: string;
  expiresAt: string;
  user: { id: string };
}

const SESSION_KEY = 'longtweet.session';
const TOAST_MS = 5000;
const MAX_TIMER_MS = 2 ** 31 - 1;

function readSession(): Session | null {
  try {
    const session = JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null') as Session | null;
    if (!session?.token || Date.parse(session.expiresAt) <= Date.now()) return null;
    return session;
  } catch {
    return null;
  }
}

/** The interface language of the page's fixed words, as the post page chose it. */
function pickLocale(tag: string): string {
  const locales = Object.keys(__AUTHOR_STRINGS__);
  const lower = tag.toLowerCase();
  return (
    locales.find((locale) => locale.toLowerCase() === lower) ??
    locales.find((locale) => locale.toLowerCase().split('-')[0] === lower.split('-')[0]) ??
    'en'
  );
}

type Child = Node | string | null | false;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Record<string, string> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  for (const child of children) if (child) element.append(child);
  return element;
}

const ALERT_ICON =
  '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle cx="8" cy="8" r="6.25"/><path d="M8 4.8v3.7M8 11.2v.1"/></svg>';

function start(): void {
  const main = document.querySelector('main');
  const author = main?.dataset.author;
  /** This browser's session right now, if it is the author's and has not expired. */
  const authorSession = (): Session | null => {
    const session = readSession();
    return session && session.user?.id === author ? session : null;
  };
  if (!main || !authorSession()) return;

  const header = document.querySelector('header');
  const chromeLang = header?.getAttribute('lang') ?? document.documentElement.lang;
  const chromeDir = header?.getAttribute('dir');
  const s = __AUTHOR_STRINGS__[pickLocale(chromeLang)] ?? __AUTHOR_STRINGS__.en;
  if (!s) return;
  const postId = location.pathname.replace(/^\/+|\/+$/g, '');
  const url = location.origin + location.pathname;
  const chrome: Record<string, string> = header?.hasAttribute('lang')
    ? { lang: chromeLang, ...(chromeDir ? { dir: chromeDir } : {}) }
    : {};

  const style = el('style', {}, __AUTHOR_CSS__);
  document.head.append(style);

  // The toast: "Link copied". One at a time, waits while hovered or focused.
  const region = el('div', { role: 'status', ...chrome });
  document.body.append(region);
  let timer = 0;
  let hovered = false;
  let focused = false;
  const dismiss = () => region.replaceChildren();
  const schedule = () => {
    window.clearTimeout(timer);
    if (!hovered && !focused) timer = window.setTimeout(dismiss, TOAST_MS);
  };
  const toast = (message: string) => {
    const close = el('button', { type: 'button', class: 'toast__close' }, s['common.close']);
    close.addEventListener('click', dismiss);
    const box = el('div', { class: 'toast' }, el('span', {}, message), close);
    const on = (event: string, update: () => void) =>
      box.addEventListener(event, () => {
        update();
        schedule();
      });
    on('mouseenter', () => (hovered = true));
    on('mouseleave', () => (hovered = false));
    on('focusin', () => (focused = true));
    on('focusout', () => (focused = false));
    hovered = false;
    focused = false;
    region.replaceChildren(box);
    schedule();
  };

  // The panel.
  const shortLink = url.replace(/^https?:\/\//, '');
  const linkText = el('span', { class: 'linkbox__url' }, shortLink);
  const copy = el('button', { type: 'button', class: 'btn btn--primary' }, s['post.copyLink']);
  copy.addEventListener('click', () => {
    navigator.clipboard.writeText(url).then(
      () => toast(s['post.linkCopied']),
      () => {
        // No clipboard access: select the link so it can be copied by hand.
        const range = document.createRange();
        range.selectNodeContents(linkText);
        getSelection()?.removeAllRanges();
        getSelection()?.addRange(range);
      },
    );
  });

  // The share links already on the page, in the page's language.
  const shares = [...document.querySelectorAll<HTMLAnchorElement>('footer .s a')].map((link) =>
    el('a', { class: 'btn btn--secondary', href: link.href }, link.textContent ?? ''),
  );
  const remove = el(
    'button',
    { type: 'button', class: 'btn btn--danger actions__push' },
    s['post.delete'],
  );

  const panel = el(
    'aside',
    { class: 'panel panel--private lt-author', 'aria-labelledby': 'lt-yours', ...chrome },
    el('h2', { class: 'panel__title', id: 'lt-yours' }, s['post.yoursTitle']),
    el('p', { class: 'panel__text' }, s['post.yoursText']),
    el('div', { class: 'linkbox' }, linkText, copy),
    el('div', { class: 'actions' }, ...shares, remove),
  );
  main.prepend(panel);

  // The delete dialog. The safe choice comes first and gets focus first.
  const error = el('p', { class: 'field-error', id: 'lt-delete-error', role: 'alert' });
  error.hidden = true;
  const keep = el('button', { type: 'button', class: 'btn btn--secondary' }, s['post.deleteKeep']);
  const confirm = el(
    'button',
    { type: 'button', class: 'btn btn--danger-solid' },
    s['post.deleteConfirm'],
  );
  const dialog = el(
    'dialog',
    {
      class: 'dialog',
      'aria-labelledby': 'lt-delete-title',
      'aria-describedby': 'lt-delete-text',
      ...chrome,
    },
    el('h2', { class: 'dialog__title', id: 'lt-delete-title' }, s['post.deleteTitle']),
    el('p', { class: 'dialog__text', id: 'lt-delete-text' }, s['post.deleteText']),
    error,
    el('div', { class: 'actions actions--end actions--stack' }, keep, confirm),
  );
  document.body.append(dialog);

  let busy = false;
  const setBusy = (value: boolean) => {
    busy = value;
    confirm.textContent = value ? s['post.deleting'] : s['post.deleteConfirm'];
    for (const button of [keep, confirm]) {
      if (value) button.setAttribute('aria-disabled', 'true');
      else button.removeAttribute('aria-disabled');
    }
    if (value) confirm.setAttribute('aria-busy', 'true');
    else confirm.removeAttribute('aria-busy');
  };
  const showError = (message: string) => {
    error.innerHTML = ALERT_ICON;
    error.append(el('span', {}, message));
    error.hidden = false;
    // The browser may have closed the dialog meanwhile (a second Escape is
    // not always cancelable): open it again so the failure is seen.
    if (!dialog.open) dialog.showModal();
  };

  remove.addEventListener('click', () => {
    if (!authorSession()) {
      teardown();
      return;
    }
    error.hidden = true;
    dialog.showModal();
    keep.focus();
  });
  keep.addEventListener('click', () => {
    if (!busy) dialog.close();
  });
  dialog.addEventListener('cancel', (event) => {
    if (busy) event.preventDefault();
  });
  confirm.addEventListener('click', () => {
    if (busy) return;
    // Check again: the author may have signed out, or switched accounts, since.
    const session = authorSession();
    if (!session) {
      teardown();
      return;
    }
    setBusy(true);
    error.hidden = true;
    fetch(`/api/posts/${encodeURIComponent(postId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${session.token}` },
      credentials: 'omit',
    }).then(
      (response) => {
        // A late answer for a session this browser has left (signed out, or
        // another account signed in) is dropped: the controls are gone.
        if (readSession()?.token !== session.token) return;
        // Gone either way: deleted now, or already deleted elsewhere.
        if (response.ok || response.status === 404) {
          location.assign('/posts?deleted');
          return;
        }
        setBusy(false);
        showError(s[response.status === 401 ? 'errors.unauthorized' : 'errors.internal']);
      },
      () => {
        if (readSession()?.token !== session.token) return;
        setBusy(false);
        showError(s['errors.network']);
      },
    );
  });

  // The controls are only for the author's live session. Signing out or
  // switching accounts in another tab (a storage event), or the session
  // running out while the page sits open (a timer set for that moment),
  // takes them off the page.
  let expiryTimer = 0;
  function watchExpiry(session: Session): void {
    window.clearTimeout(expiryTimer);
    const left = Date.parse(session.expiresAt) - Date.now();
    // A browser timer cannot wait longer than about 24 days; a longer wait
    // is cut there, and the check simply runs again.
    expiryTimer = window.setTimeout(recheck, Math.min(Math.max(left, 0) + 50, MAX_TIMER_MS));
  }
  function teardown(): void {
    window.clearTimeout(expiryTimer);
    window.removeEventListener('storage', recheck);
    window.removeEventListener('focus', recheck);
    window.removeEventListener('pageshow', recheck);
    document.removeEventListener('visibilitychange', recheck);
    if (dialog.open) dialog.close();
    for (const node of [panel, dialog, region, style]) node.remove();
  }
  function recheck(event?: Event): void {
    if (event instanceof StorageEvent && event.key !== null && event.key !== SESSION_KEY) return;
    const session = authorSession();
    // Still the author: the session may be a newer one that lasts longer.
    if (session) watchExpiry(session);
    else teardown();
  }
  window.addEventListener('storage', recheck);
  window.addEventListener('focus', recheck);
  // Coming back to this page with the Back button.
  window.addEventListener('pageshow', recheck);
  // Timers can be held back while a tab is hidden or the device sleeps.
  document.addEventListener('visibilitychange', recheck);
  recheck();
}

start();
