import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFsStorage } from '../src/server/adapters/fs';
import { listUserPosts } from '../src/server/posts/store';
import { spawnSync } from 'node:child_process';
import { checkSafety, defaultStage, parseArgs } from './cdk';
import { checkTarget, expectedStage, safeErrorText } from './eval-staging';
import { seed } from './seed';
import { SAMPLE_POSTS } from './seed-posts';

describe('deploy script safety', () => {
  it('accepts only its own flags, so nothing can pass through to the CDK CLI', () => {
    expect(parseArgs(['deploy', '--stage', 'staging', '--yes'])).toEqual({
      command: 'deploy',
      stage: 'staging',
      destroyOnRemoval: false,
      yes: true,
    });
    for (const extra of [
      ['--', '-c', 'stage=production'],
      ['-c', 'stage=production'],
      ['--context', 'stage=production'],
      ['LongTweet-production'],
      ['--all'],
      ['--hotswap'],
    ]) {
      expect(() => parseArgs(['deploy', '--stage', 'staging', ...extra]), extra.join(' ')).toThrow(
        /Unknown argument/,
      );
    }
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

describe('CDK app production guard', () => {
  it('refuses to synthesize production without the promote marker, whatever the CLI passes', () => {
    const env = { ...process.env, LONGTWEET_ALLOW_PRODUCTION_DEPLOY: '' };
    for (const extraEnv of [
      { STAGE: 'production' },
      { CDK_CONTEXT_JSON: JSON.stringify({ stage: 'production' }) },
    ]) {
      const result = spawnSync('npx', ['tsx', 'infra/bin/longtweet.ts'], {
        env: { ...env, ...extraEnv },
        encoding: 'utf8',
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('Refusing to synthesize LongTweet-production');
    }
  }, 60_000);
});

describe('staging eval guards', () => {
  it('expects the staging stage and never production', () => {
    expect(expectedStage({})).toBe('staging');
    expect(expectedStage({ LONGTWEET_EVAL_STAGE: 'local' })).toBe('local');
    expect(() => expectedStage({ LONGTWEET_EVAL_STAGE: 'production' })).toThrow(/never/);
  });

  it('records only an error class for tool errors, never their messages', () => {
    const playwrightLike = new Error(
      'locator.fill: Timeout 30000ms exceeded. value: "hunter2-password"',
    );
    playwrightLike.name = 'TimeoutError';
    expect(safeErrorText(playwrightLike)).toBe('TimeoutError');
    expect(safeErrorText('a string')).toBe('Error');
  });
});
