import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFsStorage } from '../src/server/adapters/fs';
import { listUserPosts } from '../src/server/posts/store';
import { checkSafety, defaultStage, parseArgs } from './cdk';
import { checkTarget } from './eval-staging';
import { seed } from './seed';
import { SAMPLE_POSTS } from './seed-posts';

describe('deploy script safety', () => {
  it('parses the stage and passes extra CDK arguments through', () => {
    expect(parseArgs(['deploy', '--stage', 'staging', '--yes', '--', '--hotswap'])).toMatchObject({
      command: 'deploy',
      stage: 'staging',
      yes: true,
      extra: ['--hotswap'],
    });
    expect(parseArgs(['synth', '--stage=production']).stage).toBe('production');
    expect(() => parseArgs(['deploy', '--stage', 'Bad Stage'])).toThrow();
    expect(() => parseArgs(['launch'])).toThrow();
    expect(defaultStage()).toMatch(/^dev(-[a-z0-9-]+)?$/);
  });

  it('only deploys production from the promote workflow, and never destroys it', () => {
    const production = (command: 'deploy' | 'destroy' | 'synth', extra = {}) => ({
      command,
      stage: 'production',
      destroyOnRemoval: false,
      yes: true,
      extra: [],
      ...extra,
    });
    expect(() => checkSafety(production('deploy'), {})).toThrow(/promote workflow/);
    expect(() =>
      checkSafety(production('deploy'), { LONGTWEET_ALLOW_PRODUCTION_DEPLOY: 'yes' }),
    ).not.toThrow();
    expect(() =>
      checkSafety(production('destroy'), { LONGTWEET_ALLOW_PRODUCTION_DEPLOY: 'yes' }),
    ).toThrow(/Refusing to destroy production/);
    expect(() =>
      checkSafety(production('deploy', { destroyOnRemoval: true }), {
        LONGTWEET_ALLOW_PRODUCTION_DEPLOY: 'yes',
      }),
    ).toThrow();
    expect(() => checkSafety(production('synth'), {})).not.toThrow();
    expect(() => checkSafety({ ...production('destroy'), stage: 'dev-x' }, {})).not.toThrow();
  });
});

describe('staging eval target check', () => {
  it.each([
    'https://longtweet.io',
    'https://www.longtweet.io/x',
    'https://api.longtweet.io',
    'https://LONGTWEET.IO.',
  ])('refuses production host %s', (url) => {
    expect(() => checkTarget(url)).toThrow(/production/);
  });

  it('accepts a stage URL over https, or localhost over http', () => {
    expect(checkTarget('https://d1234.cloudfront.net/some/path').origin).toBe(
      'https://d1234.cloudfront.net',
    );
    expect(checkTarget('https://staging.longtweet.io').origin).toBe('https://staging.longtweet.io');
    expect(checkTarget('http://localhost:3000').origin).toBe('http://localhost:3000');
    expect(() => checkTarget('http://d1234.cloudfront.net')).toThrow(/https/);
    expect(() => checkTarget(undefined)).toThrow(/not set/);
    expect(() => checkTarget('not a url')).toThrow();
  });
});

describe('seed', () => {
  it('creates a demo account with the sample posts once', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'longtweet-seed-'));
    try {
      const storage = createFsStorage(dir);
      const site = { siteUrl: 'http://localhost:3000', siteName: 'Long Tweet' };
      const first = await seed(storage, site);
      expect(first.created).toBe(true);
      expect(first.postIds).toHaveLength(SAMPLE_POSTS.length);
      const again = await seed(storage, site);
      expect(again.created).toBe(false);
      const posts = await listUserPosts(storage.kv, first.user.id);
      expect(posts.map((p) => p.lang).sort()).toEqual(['en', 'es', 'fr', 'pt-BR']);
      const page = new TextDecoder().decode(
        (await storage.blobs.get(`posts/${first.postIds[0] ?? ''}`)) ?? undefined,
      );
      expect(page).toContain('on-demand static site generation');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
