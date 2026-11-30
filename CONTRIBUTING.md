# Contributing to Long Tweet

Thanks for helping. Long Tweet is a small project with a few firm principles, so please read these before opening a pull request.

## Principles

- **Readers get one small static page.** A post page is a single request, under 10 kB including its inline CSS, with no web fonts, no third-party requests and no server code on the read path.
- **No tracking of any kind.** No cookies, no analytics, no trackers, no ads, no per-post view counts, no access logs.
- **Posts are unlisted.** No feeds, search, trending, public profiles or sitemaps of posts. A post is reachable only through its link.
- **Simple and open.** MIT licensed, easy to run on your own AWS account.

## Getting started

```sh
npm ci
npm run dev
```

See the [README](README.md#develop-locally) for every command. Before opening a pull request, run:

```sh
npm run lint && npm run typecheck && npm test && npm run build && npm run test:e2e
```

## Style

- TypeScript strict mode, ESM, Prettier formatting (`npm run format`).
- Copy is plain and friendly. Say "X", not Twitter. No em dashes anywhere: use a colon, a comma, parentheses or a new sentence (`npm run lint` checks this).
- Every user-facing string goes through the translation catalogs in `src/shared/i18n/locales/`. Add the English text, then add the same key to every other locale (a draft translation is fine; mention it in the pull request).
- Styling lives in CSS files with custom properties (`src/web/styles/`), and post page styles in `src/shared/render/post-css.ts`.
- `src/shared/routing.ts` is compiled into a CloudFront Function, so it must stay dependency-free plain JavaScript (the lint rules for that file explain what is allowed).
- Storage goes through the `KeyValueStore` and `BlobStore` interfaces in `src/server/adapters/types.ts`. A change to an adapter must keep passing the shared contract tests.

## Tests

- Unit and integration tests use Vitest (`*.test.ts` next to the code, shared helpers in `tests/`).
- Infrastructure changes need CDK assertion tests in `infra/test/`.
- User journeys use Playwright in `e2e/`.

## Translations

Corrections to the Spanish, French and Portuguese drafts, and new languages, are very welcome. See [Translations](README.md#translations), or open a [translation issue](https://github.com/ricokahler/longtweet.io/issues/new?template=translation.yml).

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).
