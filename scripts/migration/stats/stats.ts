/**
 * Usage stats computed from a snapshot. Private to Rico: the CLI prints them
 * locally and nothing here is ever committed or published.
 */
import { median } from '../util/common';
import { visibleTextOfHtml } from '../legacy/html';
import type { ScanResult } from '../legacy/scan';
import { detectLang } from '../transform/lang';

export interface UsageStats {
  snapshot: { source: string; takenAt: string; objectCount: number };
  totalPosts: number;
  distinctAuthors: number;
  firstPostAt: string | null;
  lastPostAt: string | null;
  byMonth: { month: string; posts: number; activePosters: number }[];
  byYear: { year: string; posts: number; activePosters: number }[];
  languages: { lang: string; posts: number; share: number }[];
  medianLength: { characters: number | null; words: number | null };
  otherObjects: Record<string, number>;
  unreadableObjects: number;
  notIncluded: string;
}

export const NOT_INCLUDED_NOTE =
  'Not included: page views and traffic. A snapshot holds no traffic data; those totals come from CloudWatch metrics (see docs/aws-access.md).';

export function computeStats(scan: ScanResult): UsageStats {
  const posts = scan.objects.flatMap((o) => (o.kind === 'post' && o.post ? [o.post] : []));
  const authors = new Set(posts.map((p) => p.authorXUserId));
  const months = new Map<string, { posts: number; authors: Set<string> }>();
  const years = new Map<string, { posts: number; authors: Set<string> }>();
  const langs = new Map<string, number>();
  const chars: number[] = [];
  const words: number[] = [];

  for (const p of posts) {
    const month = p.createdAt.slice(0, 7);
    const year = p.createdAt.slice(0, 4);
    for (const [map, k] of [
      [months, month],
      [years, year],
    ] as const) {
      const bucket = map.get(k) ?? { posts: 0, authors: new Set<string>() };
      bucket.posts++;
      bucket.authors.add(p.authorXUserId);
      map.set(k, bucket);
    }
    const text = visibleTextOfHtml(p.articleHtml);
    // Code points, not UTF-16 units, so emoji and CJK count once.
    chars.push(Array.from(text).length);
    words.push(text ? text.split(' ').length : 0);
    const { lang } = detectLang(`${p.title ?? ''}\n${text}`);
    langs.set(lang, (langs.get(lang) ?? 0) + 1);
  }

  const otherObjects: Record<string, number> = {};
  for (const o of scan.objects)
    if (o.kind !== 'post') otherObjects[o.kind] = (otherObjects[o.kind] ?? 0) + 1;

  const dates = posts.map((p) => p.createdAt).sort();
  const sortedEntries = <V>(m: Map<string, V>) =>
    [...m.entries()].sort(([a], [b]) => (a < b ? -1 : 1));

  return {
    snapshot: {
      source: `${scan.manifest.source.bucket}/${scan.manifest.source.prefix}`,
      takenAt: scan.manifest.takenAt,
      objectCount: scan.manifest.objectCount,
    },
    totalPosts: posts.length,
    distinctAuthors: authors.size,
    firstPostAt: dates[0] ?? null,
    lastPostAt: dates[dates.length - 1] ?? null,
    byMonth: sortedEntries(months).map(([month, b]) => ({
      month,
      posts: b.posts,
      activePosters: b.authors.size,
    })),
    byYear: sortedEntries(years).map(([year, b]) => ({
      year,
      posts: b.posts,
      activePosters: b.authors.size,
    })),
    languages: [...langs.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([lang, n]) => ({ lang, posts: n, share: posts.length ? n / posts.length : 0 })),
    medianLength: { characters: median(chars), words: median(words) },
    otherObjects,
    unreadableObjects: scan.unreadable.length,
    notIncluded: NOT_INCLUDED_NOTE,
  };
}

export function formatStats(s: UsageStats): string {
  const pad = (v: string | number, n: number) => String(v).padStart(n);
  const lines: string[] = [];
  lines.push(`Long Tweet usage, from the snapshot taken ${s.snapshot.takenAt}`);
  lines.push('');
  lines.push(`Total posts       ${s.totalPosts}`);
  lines.push(`Distinct authors  ${s.distinctAuthors}`);
  lines.push(`First post        ${s.firstPostAt ?? '-'}`);
  lines.push(`Latest post       ${s.lastPostAt ?? '-'}`);
  lines.push(
    `Median length     ${s.medianLength.characters ?? '-'} characters, ${s.medianLength.words ?? '-'} words`,
  );
  lines.push('');
  lines.push('Posts per year');
  lines.push('  year     posts  posters');
  for (const y of s.byYear)
    lines.push(`  ${y.year}  ${pad(y.posts, 8)} ${pad(y.activePosters, 8)}`);
  lines.push('');
  lines.push('Posts and active posters per month');
  lines.push('  month    posts  posters');
  for (const m of s.byMonth)
    lines.push(`  ${m.month} ${pad(m.posts, 6)} ${pad(m.activePosters, 8)}`);
  lines.push('');
  lines.push('Languages (detected from the text)');
  for (const l of s.languages)
    lines.push(`  ${l.lang.padEnd(5)} ${pad(l.posts, 6)}  ${(l.share * 100).toFixed(1)}%`);
  lines.push('');
  const other = Object.entries(s.otherObjects);
  lines.push(
    `Other objects in the snapshot: ${other.length ? other.map(([k, n]) => `${k} ${n}`).join(', ') : 'none'}`,
  );
  if (s.unreadableObjects) lines.push(`Unreadable objects: ${s.unreadableObjects}`);
  lines.push('');
  lines.push(s.notIncluded);
  return lines.join('\n');
}
