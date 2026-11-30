# Long Tweet

Long Tweet is a free place to publish posts that are too long for X or Bluesky and share the link. No ads, no reader tracking, and no cookies for readers or writers. Every post is unlisted: the only way to reach it is its link. It runs at [longtweet.io](https://longtweet.io) and the code is MIT licensed, so you can run your own copy on your own AWS account with one command.

> **Status:** longtweet.io still runs the 2020 code in [`legacy/`](legacy/) until production moves to this code. Everything at the repository root is the new version.

## How it works: on-demand static site generation

Most sites run code every time someone opens a page. Long Tweet runs code once, when a post is published, and never again for readers. Rico described the idea in the [2020 post that started the project](https://longtweet.io/3hiz8afxa): render each post once into a static HTML file, put it in a bucket, and let a CDN serve it.

```mermaid
flowchart LR
  writer([Writer]) -->|"publish (POST /api/posts)"| cf
  reader([Reader]) -->|"GET /{id}"| cf
  subgraph aws [AWS, one stack per stage]
    cf[CloudFront<br/>+ routing function]
    apigw[API Gateway<br/>HTTP API]
    fn[Lambda<br/>Hono app, Node 24 arm64]
    ddb[(DynamoDB<br/>accounts, sessions,<br/>post index)]
    s3[(S3<br/>app/ posts/ content/)]
  end
  cf -->|/api/*| apigw --> fn
  fn -->|"render once, write posts/{id}"| s3
  fn <--> ddb
  cf -->|"everything else, cached at the edge"| s3
```

1. **A writer publishes.** The browser sends the post to `/api/posts`. CloudFront forwards `/api/*` to API Gateway, which invokes the Lambda function.
2. **Lambda renders the page once.** It turns the Markdown into one self-contained HTML file (inline CSS, one tiny script, no web fonts, no third-party requests, under 10 kB for a typical post) and writes it to S3 at `posts/{id}`. The raw Markdown goes to `content/{id}.json`, so every page can be rebuilt later. DynamoDB records the post in the author's index.
3. **CloudFront serves readers.** A request for `/{id}` is rewritten by a CloudFront Function to `posts/{id}` and served from S3, then from the CDN cache. No Lambda, no database, no server code runs when someone reads a post.

### Each AWS service and why it is there

| Service                                  | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CloudFront**                           | The only public entry point. Caches post pages at the edge, adds security headers, and sends `/api/*` to the API so everything is same-origin (no CORS).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **CloudFront Functions**                 | Routing at the edge: app routes to `app/index.html`, `/assets/*` to `app/assets/*`, post ids to `posts/{id}`, anything else to the 404 page. A second function marks post pages `X-Robots-Tag: noindex`. The same routing module runs in the local dev server ([`src/shared/routing.ts`](src/shared/routing.ts)).                                                                                                                                                                                                                                                                                                                                                             |
| **S3**                                   | A private, versioned, encrypted bucket reachable only through CloudFront (Origin Access Control). `app/` holds the web app, `posts/` the rendered pages, `content/` the post bodies (never served).                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **API Gateway (HTTP API)**               | Puts the Lambda behind CloudFront's `/api/*` behavior, with stage throttling as a safety net. CloudFront adds a secret header (from Secrets Manager) to every request, and the Lambda refuses requests without it, so the API cannot be called around CloudFront.                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Lambda**                               | One function running the [Hono](https://hono.dev) API: accounts, publishing (the one-time render), deleting (which also invalidates the CDN copy), "download all" (one bounded part per request: up to 200 posts or 20 MB, read a page of the post index at a time within a time budget, stored under `exports/` for a day and handed out as a five-minute link, with a cursor for the next part), and, every 15 minutes on an EventBridge schedule, moving every open account deletion forward by one bounded slice, least recently touched first. Bundled with esbuild, Node 24 on arm64, its own IAM role with no AWS managed policies, structured JSON logs kept 30 days. |
| **DynamoDB**                             | One on-demand table with point-in-time recovery: users, handles, sessions, the per-user post index and rate-limit counters (which expire through TTL). Every key is `pk` (up to the last `/`) plus `sk`, so listing a user's posts is one Query.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **SSM Parameter Store, Secrets Manager** | Optional X API keys (SecureString), the values CloudFront only knows after it exists (site URL, distribution id), and the CloudFront-to-API secret, read at cold start.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

### How it scales

Reads never touch Lambda or DynamoDB. A post that goes viral is one object in S3 served from CloudFront's cache, so the read path scales with the CDN and costs about what serving a small static file costs. Writes are rare in comparison and go through one small Lambda. All of it is pay per request, so an idle stage costs close to nothing.

Security and privacy, briefly: post pages carry a strict Content-Security-Policy in a meta tag (`default-src 'none'`, the one inline script allowed by hash, and same-site scripts and requests only for the author controls) and `noindex`, and are served with `no-referrer`; imported HTML is cleaned with a strict allowlist. A reader's browser makes one request (the favicon is inlined) and runs nothing: the inline script only loads `/author.js` (Copy link, Share, Delete) when the session in that browser belongs to the post's author and has not expired, and `/author.js` checks the session again before every action and leaves the page when it ends. Writer sessions are bearer tokens kept in `localStorage` and stored server-side only as SHA-256 hashes; each belongs to one generation of an account (the user record's creation time), is created only while that record is unchanged and not being deleted, and stops working for a later account under the same X user id. Local account passwords are hashed with scrypt and a per-user salt. Sign in with X reads the X user id and handle once and never stores an X token; the temporary OAuth request token and its secret travel only in the browser, sealed with AES-256-GCM under a key from Secrets Manager, valid for 10 minutes, and only a one-time nonce is stored to consume it atomically. Publishing claims the post's record as "publishing" first and switches it to "live" only after the body and page are written, so a half-written post is never listed or deletable; a publish that dies midway is withdrawn by the sweep after a few minutes. Deleting an account writes a durable deletion record before anything else, waits out any publish in flight, and then works in bounded slices, one worker at a time (a lease on the record, checked before every step that deletes something): a post's page and body are deleted only after its record is read and names that account, and the post's index entry (its cleanup entry) stays until both objects are confirmed gone, even when the record has already become a tombstone; the deletion finishes only when none are left. Signing up or in again as that identity is refused until the job is gone. If the owner never comes back, the scheduled sweeper finishes the job, and it fails loudly (a failed invocation, an error log line and CloudWatch metrics) when a job cannot be finished. A deleted post's id is never given out again: an empty marker stays in its place, so its address can never show someone else's post and a re-run of the migration cannot bring it back. Deleting a post removes it from CloudFront within a few minutes (browsers revalidate post pages every time); backups keep deleted data for up to 35 days.

## Run your own on AWS in one command

You need Node.js 22.13 or newer (24 recommended), npm, and AWS credentials for your own account in your shell (for example `aws sso login` or `AWS_PROFILE`).

```sh
npm ci
npm run deploy
```

That builds the web app, bootstraps the AWS CDK in your account if needed, deploys the stack `LongTweet-dev-<your user name>` to `us-east-1`, and prints the site URL (a `https://….cloudfront.net` address). Open it, create an account and publish.

- **Pick a stage:** `npm run deploy -- --stage staging`. Each stage is a separate stack (`LongTweet-<stage>`) built from the same code. Stage settings live in [`infra/config.ts`](infra/config.ts).
- **Site deploys** only write under `app/`: the deployment runs with its own role that cannot touch `posts/`, `content/` or anything else. Hashed files in `app/assets/` are never pruned, so people with the previous version open keep working during a deploy. They are small; to clear out old ones, delete `app/assets/` objects older than a few weeks by hand (the current `index.html` lists the ones in use).
- **Throwaway stage:** `npm run deploy -- --stage dev-test --destroy-on-removal` lets `npm run destroy -- --stage dev-test` delete the bucket and table too. Without that flag, data is retained when a stack is deleted.
- **Look before you deploy:** `npm run synth -- --stage staging` writes the CloudFormation template to `cdk.out/` without touching AWS.
- **Production** (`--stage production`) changes only through the manual promote workflow. The real enforcement is in AWS: the production account's CDK bootstrap trusts only the promote role, so other credentials cannot deploy there (set up in `docs/runbook.md`, sections "One-time setup" and "Promote", added in the ops PR). On this side the checks only stop accidents: the CDK app refuses to render production without the promote workflow's marker (`LONGTWEET_ALLOW_PRODUCTION_DEPLOY=yes`), the deploy script accepts no pass-through CDK arguments, the production stack has CloudFormation termination protection, and these scripts never destroy it.

### Configuration

Per stage, in [`infra/config.ts`](infra/config.ts):

| Setting                          | Default           | What it does                                                                                                                                                              |
| -------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `domain`                         | none              | Custom domain: `name`, an ACM `certificateArn` in us-east-1, and optionally a Route 53 `hostedZone` for the DNS records. Without it the site uses its cloudfront.net URL. |
| `signups`                        | `open`            | `closed` stops new local accounts; existing accounts still sign in.                                                                                                       |
| `siteName`                       | `Long Tweet`      | Shown in the header, page titles and post footers.                                                                                                                        |
| `removalPolicy`                  | `retain`          | What happens to the bucket and table when a stack is deleted.                                                                                                             |
| `priceClass`                     | `PriceClass_100`  | CloudFront edge locations (production uses all).                                                                                                                          |
| `apiThrottle`                    | 50 rps, burst 100 | API Gateway stage throttling.                                                                                                                                             |
| `alarmEmail`, `monthlyBudgetUsd` | none              | Used by the monitoring construct.                                                                                                                                         |

**Sign in with X (optional).** Create an app on developer.x.com with OAuth 1.0a and the callback URL `<site URL>/callback`, then store its keys as SecureString parameters:

```sh
aws ssm put-parameter --region us-east-1 --type SecureString --name /longtweet/<stage>/x-consumer-key --value '...'
aws ssm put-parameter --region us-east-1 --type SecureString --name /longtweet/<stage>/x-consumer-secret --value '...'
```

The function reads them at cold start; X sign-in turns on when both exist. Local accounts (handle and password) always work.

## Operations, cost and load testing

- **Operations:** alarms, dashboards, deploys and incident steps: `docs/runbook.md` (added in the ops PR). Uptime checks can use `GET /api/health` (no auth, one cheap read, reports the stage), `GET /api/health?deep=1` (one table read and one check of the fixture page in the bucket, cached 10 seconds per instance; `{"ok":true,"deep":"ok"}` only when both pass, otherwise 503) and `/healthchk`, a fixed post page from the real renderer. It contains the string `longtweet-health-fixture` and is written to `posts/healthchk` at deploy time by a custom resource that may put that one key and nothing else (it cannot delete it, and an update never replaces it), so it is served exactly like any post.
- **Cost:** the cost model: `docs/cost.md` (added in the ops PR). The main drivers are CloudFront requests and data transfer for readers; Lambda, API Gateway and DynamoDB only see writers.
- **Load testing:** how capacity was measured: `docs/load-test.md` (added in the ops PR).

## Owner dashboard

Open `/admin/enroll` on your stage's site to register the first passkey with its one-time enrollment token. Then open `/admin` and sign in with the passkey. In **Passkeys**, use **Add a passkey** and verify with an existing passkey first. The owner can register up to five. The private dashboard uses a rotating HttpOnly session cookie.

The dashboard reads private content counts from Aurora PostgreSQL and shows distribution traffic, errors, stage alarms, and optional month-to-date AWS cost. DynamoDB Streams and SQS deliver content changes asynchronously. Public pages stay static, and publishing can finish while the owner database is paused or unavailable. See the [owner dashboard runbook](docs/runbook.md#owner-dashboard) for the token, recovery and analytics backfill.

## Develop locally

```sh
npm ci
npm run dev        # http://localhost:3000 with hot reload
npm run seed       # optional, with the server stopped: a "demo" account with sample posts in four languages
```

The local server plays the part of CloudFront, S3, API Gateway and Lambda on one port. It runs the same Hono app the Lambda runs, stores data as files under `./data` (a data directory from an earlier version of this code keeps working: old files are converted as they are used; while the server runs it holds `.server.pid` there, an exclusive lock: one process per data directory, so the seed script and the migration wait for the server to stop. The lock is released only after in-flight work has finished. The file-system storage is for local development and tests, never production), and routes every other path with the same routing module as the CloudFront Function. Copy [`.env.example`](.env.example) to `.env` to change the port, site name, sign-up policy or X keys.

| Command                          | What it does                                                                                             |
| -------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `npm run dev`                    | Local server with Vite hot reload                                                                        |
| `npm run build` then `npm start` | Local server with the production build                                                                   |
| `npm run lint`                   | ESLint, Prettier and the house-style text check                                                          |
| `npm run typecheck`              | TypeScript (strict)                                                                                      |
| `npm test`                       | Unit, integration and CDK assertion tests (Vitest)                                                       |
| `npm run test:e2e`               | Playwright end-to-end and accessibility (axe) tests against the local server (run `npm run build` first) |
| `npm run screenshots`            | Saves the main screens to `screenshots/`, named like [`design/screens`](design/DESIGN.md#10-screenshots) |
| `npm run eval:staging`           | The live journey against a deployed stage; see below                                                     |

**Live eval.** `LONGTWEET_EVAL_URL=https://<your staging stage> npm run eval:staging` first checks that `/api/config` reports stage `staging` (so it cannot write to production, even through a cloudfront.net address), then signs up a throwaway account in a real browser that may not leave the site's origin, publishes, reads the page back through CloudFront (content, CSP, `noindex`, size under 10 kB), finds it in My posts, deletes it, waits until the URL answers 404, deletes the account (signing in again if needed), and writes a JSON trace to `eval-results/` with no password or token in it. It refuses longtweet.io outright.

### Code map

```
src/shared/           used by the server, the browser and the infrastructure
  routing.ts          URL routing for CloudFront and the local server
  render/             Markdown and post page rendering (pure functions)
  i18n/               translations and the tiny t() function
  types.ts            the data model
src/server/
  app.ts              the Hono API (every /api route)
  adapters/           storage: memory, fs, DynamoDB, S3, all behind two small interfaces
  auth/               passwords, sessions, sign in with X (OAuth 1.0a)
  lambda.ts           AWS Lambda entry
  local.ts            local development server
src/web/              the Preact web app (styles in src/web/styles, as CSS custom properties)
  author/             /author.js, the author controls a post page loads for its author
design/               the visual design: DESIGN.md, tokens, reference CSS and mockups
infra/                the AWS CDK app: config.ts, lib/longtweet-stack.ts, bin/longtweet.ts
scripts/              deploy wrapper, seed, staging eval
e2e/                  Playwright tests
legacy/               the 2020 code that longtweet.io runs today
```

## Design

The look is a letter on good paper: warm paper, near-black ink, one red accent, a book serif for posts and a small system sans for the interface, one column, and no web fonts. [`design/DESIGN.md`](design/DESIGN.md) is the spec, with the tokens, the reference CSS and static mockups next to it. The app copies the tokens into [`src/web/styles/tokens.css`](src/web/styles/tokens.css) and a test keeps the two, and the post page stylesheet, in step. The design's own screenshots are not kept in the repository. `npm run screenshots` saves the app's screens with the names DESIGN.md uses (`home.phone.dark.png` and so on), and CI keeps them as an artifact of every run.

## Translations

The interface is available in English, Spanish (`es`), French (`fr`) and Portuguese, Brazil (`pt-BR`). The Spanish, French and Portuguese catalogs are drafts and need review by native speakers; corrections are very welcome.

To add a language:

1. Copy [`src/shared/i18n/locales/es.ts`](src/shared/i18n/locales/es.ts) to a new file named after the language tag and translate every message. Keep each `{placeholder}` as is.
2. Add it to `LOCALES`, `LOCALE_NAMES` and `CATALOGS` in [`src/shared/i18n/index.ts`](src/shared/i18n/index.ts).
3. Run `npm test`. The catalog tests check that every key exists, placeholders match, nothing is empty, and plural messages cover every plural form of the language.

Post pages use the post's own language for `<html lang>`, and for their few fixed words (By, Share on X, the footer) when it is one of the interface languages; otherwise those words are in English. The interface language lives in the URL (`?lang=es`), so a language link is shareable, and the last choice is remembered on the device without a cookie.

## Moving longtweet.io to this code

The new stack stores pages under `posts/` in a new bucket and data in a new DynamoDB table, so moving longtweet.io needs a one-time copy of the existing posts: each old page is rebuilt with the new renderer at the same URL (the router accepts the 7 to 14 character ids the 2020 code produced), and old authors keep their posts because X users map to `x-<X user id>`. That migration and the production cutover are separate pieces of work; until they are done, `legacy/` stays.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Please report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
