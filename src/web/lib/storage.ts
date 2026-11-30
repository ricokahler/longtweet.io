// localStorage that never throws (private mode, blocked storage, quota).
// There are no cookies anywhere in Long Tweet; this is the only browser storage.

export const STORAGE_KEYS = {
  /** Read by the inline script on post pages too. Keep the name and shape stable. */
  session: 'longtweet.session',
  locale: 'longtweet.locale',
  draft: 'longtweet.draft',
  xState: 'longtweet.x-state',
} as const;

/** The unpublished draft. It lives only on this device (design/DESIGN.md, "Draft status"). */
export interface Draft {
  title: string;
  markdown: string;
  lang: string;
  /** ISO time of the last successful save. */
  savedAt?: string;
}

export function readJson<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

/** Returns false when the browser refused to store the value. */
export function writeJson(key: string, value: unknown): boolean {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function readString(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeString(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore: storage is a convenience here.
  }
}

export function remove(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore.
  }
}

export function readDraft(): Draft | null {
  const draft = readJson<Partial<Draft>>(STORAGE_KEYS.draft);
  if (!draft || typeof draft.markdown !== 'string') return null;
  return {
    title: typeof draft.title === 'string' ? draft.title : '',
    markdown: draft.markdown,
    lang: typeof draft.lang === 'string' ? draft.lang : '',
    savedAt: typeof draft.savedAt === 'string' ? draft.savedAt : undefined,
  };
}
