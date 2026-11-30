import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { defaultPostLanguage, languageName, POST_LANGUAGES } from '../../shared/languages';
import { renderMarkdown } from '../../shared/render/markdown';
import { LIMITS } from '../../shared/types';
import { api, ApiError } from '../lib/api';
import { useApp } from '../lib/context';
import { useDocumentTitle, useRequireSession } from '../lib/hooks';
import { readJson, remove, STORAGE_KEYS, writeJson } from '../lib/storage';

interface Draft {
  title: string;
  markdown: string;
  lang: string;
}

type Tab = 'write' | 'preview';
type SaveState = 'idle' | 'saved' | 'unsaved';

const AUTOSAVE_MS = 400;

export function Compose() {
  const signedIn = useRequireSession();
  const { t, locale, session } = useApp();
  const saved = useMemo(() => readJson<Draft>(STORAGE_KEYS.draft), []);
  const [title, setTitle] = useState(saved?.title ?? '');
  const [markdown, setMarkdown] = useState(saved?.markdown ?? '');
  const [lang, setLang] = useState(saved?.lang ?? defaultPostLanguage(locale));
  const [tab, setTab] = useState<Tab>('write');
  const [saveState, setSaveState] = useState<SaveState>(saved ? 'saved' : 'idle');
  const [publishing, setPublishing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const published = useRef(false);
  const writeTab = useRef<HTMLButtonElement>(null);
  const previewTab = useRef<HTMLButtonElement>(null);
  useDocumentTitle(t('compose.title'));

  const hasText = title.trim().length > 0 || markdown.trim().length > 0;
  const tooLong = markdown.length > LIMITS.markdownMax;
  const titleTooLong = title.length > LIMITS.titleMax;

  // Autosave the draft to this browser.
  useEffect(() => {
    if (published.current) return;
    if (!hasText) {
      remove(STORAGE_KEYS.draft);
      setSaveState('idle');
      return;
    }
    setSaveState('unsaved');
    const timer = window.setTimeout(() => {
      // A save still pending when the post is published must not bring the draft back.
      if (published.current) return;
      setSaveState(writeJson(STORAGE_KEYS.draft, { title, markdown, lang }) ? 'saved' : 'unsaved');
    }, AUTOSAVE_MS);
    return () => window.clearTimeout(timer);
  }, [title, markdown, lang, hasText]);

  // Warn before leaving the page with text that is not published.
  useEffect(() => {
    const handler = (event: BeforeUnloadEvent) => {
      if (published.current || !hasText) return;
      event.preventDefault();
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [hasText]);

  const preview = useMemo(
    () => (tab === 'preview' && markdown.trim() ? renderMarkdown(markdown) : ''),
    [tab, markdown],
  );

  const languages = useMemo(() => {
    const tags: string[] = [...POST_LANGUAGES];
    if (!tags.includes(lang)) tags.unshift(lang);
    return tags
      .map((tag) => ({ tag, name: languageName(tag, locale) }))
      .sort((a, b) => a.name.localeCompare(b.name, locale));
  }, [locale, lang]);

  const publish = async () => {
    if (!window.confirm(t('compose.confirm'))) return;
    setPublishing(true);
    setError(null);
    try {
      const { id } = await api.createPost({ title, markdown, lang, uiLocale: locale });
      published.current = true;
      remove(STORAGE_KEYS.draft);
      // Post pages are static files, so this is a full page load.
      window.location.assign(`/${id}`);
    } catch (caught) {
      setError(t(caught instanceof ApiError ? caught.messageKey : 'errors.internal'));
      setPublishing(false);
    }
  };

  const onTabKey = (event: KeyboardEvent) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next: Tab = tab === 'write' ? 'preview' : 'write';
    setTab(next);
    (next === 'write' ? writeTab : previewTab).current?.focus();
  };

  if (!signedIn || !session) return null;

  return (
    <div class="compose">
      <div class="compose-head">
        <h1>{t('compose.title')}</h1>
        <p class="muted">{t('compose.writingAs', { handle: session.user.handle })}</p>
      </div>
      {error && (
        <p class="notice notice-error" role="alert">
          {error}
        </p>
      )}
      <div class="field">
        <label for="post-title">{t('compose.titleLabel')}</label>
        <input
          id="post-title"
          class="input-title"
          value={title}
          placeholder={t('compose.titlePlaceholder')}
          maxLength={LIMITS.titleMax}
          aria-invalid={titleTooLong}
          onInput={(event) => setTitle(event.currentTarget.value)}
        />
        {titleTooLong && (
          <p class="hint hint-error">{t('compose.titleTooLong', { max: LIMITS.titleMax })}</p>
        )}
      </div>

      <div class="tabs" role="tablist" aria-label={t('compose.tabs')}>
        <button
          ref={writeTab}
          type="button"
          role="tab"
          id="tab-write"
          aria-selected={tab === 'write'}
          aria-controls="panel-write"
          tabIndex={tab === 'write' ? 0 : -1}
          onClick={() => setTab('write')}
          onKeyDown={onTabKey}
        >
          {t('compose.tabWrite')}
        </button>
        <button
          ref={previewTab}
          type="button"
          role="tab"
          id="tab-preview"
          aria-selected={tab === 'preview'}
          aria-controls="panel-preview"
          tabIndex={tab === 'preview' ? 0 : -1}
          onClick={() => setTab('preview')}
          onKeyDown={onTabKey}
        >
          {t('compose.tabPreview')}
        </button>
      </div>

      <div id="panel-write" role="tabpanel" aria-labelledby="tab-write" hidden={tab !== 'write'}>
        <label for="post-body" class="visually-hidden">
          {t('compose.bodyLabel')}
        </label>
        <textarea
          id="post-body"
          class="input-body"
          value={markdown}
          placeholder={t('compose.bodyPlaceholder')}
          aria-describedby="compose-hint compose-count"
          aria-invalid={tooLong}
          onInput={(event) => setMarkdown(event.currentTarget.value)}
        />
        <p id="compose-hint" class="hint">
          {t('compose.hint')}
        </p>
      </div>
      <div
        id="panel-preview"
        role="tabpanel"
        aria-labelledby="tab-preview"
        hidden={tab !== 'preview'}
        class="preview"
        lang={lang}
      >
        {title.trim() && <h1 class="preview-title">{title.trim()}</h1>}
        {preview ? (
          <div class="prose" dangerouslySetInnerHTML={{ __html: preview }} />
        ) : (
          <p class="muted">{t('compose.previewEmpty')}</p>
        )}
      </div>

      <div class="compose-meta">
        <p id="compose-count" class={tooLong ? 'hint hint-error' : 'hint'}>
          {t('compose.charCount', { count: markdown.length })} ·{' '}
          {t('compose.charMax', { max: LIMITS.markdownMax })}
          {tooLong && <> · {t('compose.tooLong', { max: LIMITS.markdownMax })}</>}
        </p>
        <p class="hint" aria-live="polite" data-testid="draft-status">
          {saveState === 'saved'
            ? t('compose.draftSaved')
            : saveState === 'unsaved'
              ? t('compose.draftNotSaved')
              : ''}
        </p>
      </div>

      <div class="compose-actions">
        <div class="field field-inline">
          <label for="post-lang">{t('compose.language')}</label>
          <select
            id="post-lang"
            value={lang}
            onChange={(event) => setLang(event.currentTarget.value)}
          >
            {languages.map(({ tag, name }) => (
              <option key={tag} value={tag}>
                {name}
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          class="button button-primary button-large"
          disabled={publishing || !markdown.trim() || tooLong || titleTooLong}
          onClick={() => void publish()}
        >
          {publishing ? t('compose.publishing') : t('compose.publish')}
        </button>
      </div>
      <p class="hint">{t('compose.unlistedNote')}</p>
    </div>
  );
}
