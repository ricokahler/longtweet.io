import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createTranslator, LOCALES, type MessageKey } from '../../shared/i18n';
import { defaultPostLanguage, postLanguageOptions } from '../../shared/languages';
import { renderMarkdown } from '../../shared/render/markdown';
import { formatPostDate, postChromeLocale } from '../../shared/render/post-page';
import { textDirection } from '../../shared/render/text';
import { LIMITS } from '../../shared/types';
import { ConfirmDialog } from '../components/dialog';
import { AlertIcon, CheckIcon } from '../components/icons';
import { Rich } from '../components/rich';
import { api, ApiError } from '../lib/api';
import { useApp } from '../lib/context';
import { useDocumentTitle, useRequireSession } from '../lib/hooks';
import { readDraft, remove, STORAGE_KEYS, writeJson, type Draft } from '../lib/storage';

// Compose (design/DESIGN.md, "Compose editor"): Write and Preview tabs over
// one sheet, the draft status and the character count in the sheet's bar,
// then formatting help, the post language and Publish. The body is set in
// the same face and size as the published post: you write on the page you
// will publish.

type Tab = 'write' | 'preview';
/** none: nothing to save. saving: the first save has not happened yet. */
type SaveStatus = 'none' | 'saving' | 'saved' | 'failed';

/** Save a moment after typing stops, not on every keystroke. */
const AUTOSAVE_MS = 700;

const supportsFieldSizing =
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
    ? CSS.supports('field-sizing', 'content')
    : false;

/** Grows a textarea to fit its text, so the page scrolls, not the box. */
function autosize(element: HTMLTextAreaElement | null): void {
  if (!element || supportsFieldSizing || element.offsetParent === null) return;
  const scrollY = window.scrollY;
  element.style.blockSize = 'auto';
  const borders = element.offsetHeight - element.clientHeight;
  element.style.blockSize = `${element.scrollHeight + borders}px`;
  window.scrollTo(window.scrollX, scrollY);
}

export function Compose() {
  const signedIn = useRequireSession();
  const { t, locale, session } = useApp();
  const saved = useMemo(() => readDraft(), []);
  const [title, setTitle] = useState(saved?.title ?? '');
  const [markdown, setMarkdown] = useState(saved?.markdown ?? '');
  const [lang, setLang] = useState(saved?.lang || defaultPostLanguage(locale));
  const [tab, setTab] = useState<Tab>('write');
  const [status, setStatus] = useState<SaveStatus>(saved ? 'saved' : 'none');
  const [confirming, setConfirming] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const published = useRef(false);
  const dirty = useRef(false);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const writeTab = useRef<HTMLButtonElement>(null);
  const previewTab = useRef<HTMLButtonElement>(null);
  useDocumentTitle(t('compose.title'));

  const hasText = title.trim().length > 0 || markdown.trim().length > 0;
  const tooLong = markdown.length > LIMITS.markdownMax;
  const canPublish = markdown.trim().length > 0 && !tooLong;

  // The words as they are now, for saving on the way out and after publishing.
  const latest = useRef({ title, markdown, lang });
  latest.current = { title, markdown, lang };
  const saveNow = (): boolean =>
    writeJson(STORAGE_KEYS.draft, {
      ...latest.current,
      savedAt: new Date().toISOString(),
    } satisfies Draft);

  // Autosave the draft to this device. The status only changes when the
  // state does: "Saving…" before the first save, then "Draft saved" stays.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (published.current) return;
    if (!hasText) {
      remove(STORAGE_KEYS.draft);
      dirty.current = false;
      setStatus('none');
      return;
    }
    dirty.current = true;
    setStatus((current) => (current === 'none' ? 'saving' : current));
    const timer = window.setTimeout(() => {
      // A save still pending when the post is published must not bring the draft back.
      if (published.current) return;
      const ok = saveNow();
      dirty.current = !ok;
      setStatus(ok ? 'saved' : 'failed');
    }, AUTOSAVE_MS);
    return () => window.clearTimeout(timer);
  }, [title, markdown, lang, hasText]);

  // Leaving for another page of the app saves what is not saved yet. Leaving
  // the site warns instead, since a closing tab may not finish a save.
  useEffect(() => {
    const handler = (event: BeforeUnloadEvent) => {
      if (published.current || !dirty.current) return;
      event.preventDefault();
    };
    window.addEventListener('beforeunload', handler);
    return () => {
      window.removeEventListener('beforeunload', handler);
      if (dirty.current && !published.current) saveNow();
    };
  }, []);

  useLayoutEffect(() => {
    if (tab !== 'write') return;
    autosize(titleRef.current);
    autosize(bodyRef.current);
  }, [tab, signedIn]);

  const preview = useMemo(
    () => (tab === 'preview' && markdown.trim() ? renderMarkdown(markdown) : ''),
    [tab, markdown],
  );

  const languages = useMemo(() => postLanguageOptions(lang, LOCALES, locale), [lang, locale]);

  const publish = async () => {
    setPublishing(true);
    setError(null);
    const sent = { title, markdown, lang };
    try {
      const { id } = await api.createPost({ ...sent, uiLocale: locale });
      published.current = true;
      // Words typed while the request ran are not in the post: keep them.
      const now = latest.current;
      if (now.title === sent.title && now.markdown === sent.markdown) remove(STORAGE_KEYS.draft);
      else saveNow();
      // Post pages are static files, so this is a full page load.
      window.location.assign(`/${id}`);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.messageKey : 'errors.internal');
      setPublishing(false);
      setConfirming(false);
    }
  };

  const selectTab = (next: Tab, focus = false) => {
    setTab(next);
    if (focus) (next === 'write' ? writeTab : previewTab).current?.focus();
  };

  const onTabKey = (event: KeyboardEvent) => {
    const keys: Record<string, Tab> = { Home: 'write', End: 'preview' };
    let next = keys[event.key];
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      next = tab === 'write' ? 'preview' : 'write';
    }
    if (!next) return;
    event.preventDefault();
    selectTab(next, true);
  };

  if (!signedIn || !session) return null;

  const user = session.user;
  const chrome = createTranslator(postChromeLocale(lang));
  const today = formatPostDate(lang, postChromeLocale(lang), new Date().toISOString());
  const dir = textDirection(lang);
  const count = tooLong
    ? t('compose.charOver', { count: markdown.length, max: LIMITS.markdownMax })
    : t('compose.charCount', { count: markdown.length });

  const statusText =
    status === 'saving'
      ? t('compose.saving')
      : status === 'saved'
        ? t('compose.draftSaved')
        : status === 'failed'
          ? t('compose.draftFailed')
          : '';

  const helpRows: [string, ComponentChildren][] = [
    [t('compose.helpBlankLine'), t('compose.helpParagraph')],
    [
      t('compose.helpEmphasis', {
        bold: `**${t('compose.helpBold')}**`,
        italic: `_${t('compose.helpItalic')}_`,
      }),
      <Rich
        key="emphasis"
        text={t('compose.helpEmphasis')}
        parts={{
          bold: <strong>{t('compose.helpBold')}</strong>,
          italic: <em>{t('compose.helpItalic')}</em>,
        }}
      />,
    ],
    [`## ${t('compose.helpHeadingWord')}`, t('compose.helpHeading')],
    [`> ${t('compose.helpQuoteWord')}`, t('compose.helpQuote')],
    [`- ${t('compose.helpItemWord')}`, t('compose.helpItem')],
    [`[${t('compose.helpLinkWord')}](https://…)`, t('compose.helpLink')],
    [`\`${t('compose.helpCodeWord')}\``, t('compose.helpCode')],
    ['---', t('compose.helpBreak')],
  ];

  return (
    <>
      <h1 class="visually-hidden">{t('compose.title')}</h1>

      {error && (
        <div class="panel panel--error compose__error" role="alert">
          <h2 class="panel__title">{t('compose.failedTitle')}</h2>
          <p class="panel__text">
            {t('compose.draftSafe')} {t(error)}
          </p>
          <div class="actions panel__actions">
            <button
              type="button"
              class="btn btn--secondary"
              aria-busy={publishing ? 'true' : undefined}
              aria-disabled={publishing ? 'true' : undefined}
              onClick={() => {
                if (!publishing) setConfirming(true);
              }}
            >
              {publishing ? t('compose.publishing') : t('common.tryAgain')}
            </button>
          </div>
        </div>
      )}

      <div class="tabs" role="tablist" aria-label={t('compose.tabs')}>
        {(['write', 'preview'] as const).map((name) => (
          <button
            key={name}
            ref={name === 'write' ? writeTab : previewTab}
            type="button"
            role="tab"
            class="tab"
            id={`tab-${name}`}
            aria-selected={tab === name}
            aria-controls="compose-sheet"
            tabIndex={tab === name ? 0 : -1}
            onClick={() => selectTab(name)}
            onKeyDown={onTabKey}
          >
            {t(name === 'write' ? 'compose.tabWrite' : 'compose.tabPreview')}
          </button>
        ))}
      </div>

      <div class="editor" id="compose-sheet" role="tabpanel" aria-labelledby={`tab-${tab}`}>
        <div hidden={tab !== 'write'}>
          <label class="visually-hidden" for="post-title">
            {t('compose.titleLabel')}
          </label>
          <textarea
            ref={titleRef}
            class="editor__title"
            id="post-title"
            rows={1}
            lang={lang}
            dir={dir}
            value={title}
            placeholder={t('compose.titleLabel')}
            maxLength={LIMITS.titleMax}
            onInput={(event) => {
              const value = event.currentTarget.value.replace(/\s*\n\s*/g, ' ');
              if (value !== event.currentTarget.value) event.currentTarget.value = value;
              setTitle(value);
              autosize(event.currentTarget);
            }}
            onKeyDown={(event) => {
              // A title is one line: Enter moves on to the body.
              if (event.key === 'Enter' && !event.isComposing) {
                event.preventDefault();
                bodyRef.current?.focus();
              }
            }}
          />
          <label class="visually-hidden" for="post-body">
            {t('compose.bodyLabel')}
          </label>
          <textarea
            ref={bodyRef}
            class="editor__body"
            id="post-body"
            lang={lang}
            dir={dir}
            value={markdown}
            placeholder={t('compose.bodyPlaceholder')}
            aria-describedby="compose-count"
            aria-invalid={tooLong ? 'true' : undefined}
            onInput={(event) => {
              setMarkdown(event.currentTarget.value);
              autosize(event.currentTarget);
            }}
          />
        </div>
        <div class="editor__preview" hidden={tab !== 'preview'} lang={lang} dir={dir}>
          {title.trim() && <h2 class="post-title">{title.trim()}</h2>}
          <p class="by" lang={postChromeLocale(lang)}>
            <Rich
              text={chrome(user.provider === 'x' ? 'post.byX' : 'post.byLocal', { date: today })}
              parts={{
                handle:
                  user.provider === 'x' ? (
                    <a href={`https://x.com/${encodeURIComponent(user.handle)}`} rel="noopener">
                      @{user.handle}
                    </a>
                  ) : (
                    user.handle
                  ),
              }}
            />
          </p>
          {preview ? (
            <article class="prose" dangerouslySetInnerHTML={{ __html: preview }} />
          ) : (
            <p class="editor__empty" lang={locale} dir="ltr">
              {t('compose.previewEmpty')}
            </p>
          )}
        </div>
        <div class="editor__bar">
          <p
            class={status === 'failed' ? 'status status--error' : 'status'}
            role="status"
            data-testid="draft-status"
          >
            {status === 'saved' && <CheckIcon />}
            {status === 'failed' && <AlertIcon />}
            <span>{statusText}</span>
          </p>
          <p class={tooLong ? 'count status--error' : 'count'} id="compose-count">
            {count}
          </p>
        </div>
      </div>

      <details class="help">
        <summary>{t('compose.help')}</summary>
        <table class="help__table">
          <thead>
            <tr>
              <th scope="col">{t('compose.helpType')}</th>
              <th scope="col">{t('compose.helpGet')}</th>
            </tr>
          </thead>
          <tbody>
            {helpRows.map(([type, get]) => (
              <tr key={type}>
                <th scope="row">{type}</th>
                <td>{get}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>

      <div class="publish">
        <div class="field">
          <label class="label" for="post-lang">
            {t('compose.language')}
          </label>
          <span class="select-wrap">
            <select
              class="select"
              id="post-lang"
              value={lang}
              onChange={(event) => setLang(event.currentTarget.value)}
            >
              {languages.map(({ tag, name }) => (
                <option key={tag} value={tag} lang={tag}>
                  {name}
                </option>
              ))}
            </select>
          </span>
        </div>
        <button
          type="button"
          class="btn btn--primary btn--lg"
          disabled={!canPublish}
          aria-busy={publishing ? 'true' : undefined}
          aria-disabled={publishing ? 'true' : undefined}
          onClick={() => {
            if (!publishing) setConfirming(true);
          }}
        >
          {publishing ? t('compose.publishing') : t('compose.publish')}
        </button>
      </div>
      <p class="fine stack-4">{t('compose.note')}</p>

      <ConfirmDialog
        open={confirming}
        title={t('compose.confirmTitle')}
        text={t('compose.confirmText')}
        cancelLabel={t('compose.confirmKeep')}
        confirmLabel={t('compose.publish')}
        busyLabel={t('compose.publishing')}
        busy={publishing}
        onCancel={() => setConfirming(false)}
        onConfirm={() => void publish()}
      />
    </>
  );
}
