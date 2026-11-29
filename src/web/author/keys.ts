// The messages the author controls need. scripts/author-bundle.ts copies
// just these from the catalogs into /author.js, in all four languages.
export const AUTHOR_KEYS = [
  'post.yoursTitle',
  'post.yoursText',
  'post.copyLink',
  'post.linkCopied',
  'post.delete',
  'post.deleteTitle',
  'post.deleteText',
  'post.deleteKeep',
  'post.deleteConfirm',
  'post.deleting',
  'common.close',
  'errors.unauthorized',
  'errors.network',
  'errors.internal',
] as const;

export type AuthorKey = (typeof AUTHOR_KEYS)[number];
