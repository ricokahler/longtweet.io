# Load testing

Long Tweet is built so that reads never touch Lambda or DynamoDB: a post is rendered once, stored in S3, and every reader gets it from CloudFront. The load tests check that claim on a real stack, and check that publishing stays fast and correct at a steady rate.

The scripts are in [load/](../load/) and use [k6](https://grafana.com/docs/k6/latest/).

## Safety rules

- **Staging only, checked twice.** First, before sending anything, the scripts refuse `longtweet.io`, `www.longtweet.io` and `api.longtweet.io`. Second, because a bare `*.cloudfront.net` name could still be production, the first request is a read-only `GET /api/config`, and the test stops unless the stack reports `"stage": "staging"` (or the stage given with `--expect-stage` for a personal dev stage; `production` is always refused). Cleanup checks again before it signs in to anything.
- **No redirects.** Every request is sent with redirects off (per request, so `K6_MAX_REDIRECTS` cannot turn them back on), so every request stays on the host you named.
- **Only posts the test made.** Posts are unlisted: there is no feed or sitemap to crawl. The read test publishes its own posts and reads only those.
- **Throwaway accounts, always cleaned up.** Accounts are named `lt_load_<random>`. The tests run through a small wrapper, `node load/run.mjs`, which writes each account's handle and password to a recovery file in `load/.recovery/` (gitignored, readable only by you) **before** k6 sends anything. When the test ends (or you stop it with Ctrl+C), teardown deletes every post and then the account. Then the wrapper signs in to every recorded account again: one that still exists, for example because its sign-up succeeded on the server but the response was lost, is emptied and deleted. The recovery file is removed only when cleanup exits 0 **and** writes a completion marker saying every recorded account is confirmed gone; any error during cleanup (for example the stage check failing) aborts it with a non-zero exit, no marker, and the file kept (see [If cleanup did not finish](#if-cleanup-did-not-finish)).
- **Nothing on the command line can change the target.** Only k6 output options may follow `--` (`--quiet`, `--no-color`, `--summary-export`, `--out`, `--summary-mode`). `-e`, `--env`, `--config` and every other k6 option are refused; test settings come from environment variables.
- **Passwords are never printed.** They live only in the recovery file.
- **Inside the app's own limits.** The app allows 30 posts per account per hour and 10 sign-in or sign-up attempts per IP per 10 minutes. The write test spreads posts over enough accounts and refuses to start if it would need more sign-ups than that.

## Before you start

1. A deployed staging stack (`LongTweet-staging`). See [runbook.md](runbook.md#deploy).
2. Sign-ups open on staging (`SIGNUPS` is open by default).
3. k6 installed: `brew install k6`, or see the [install guide](https://grafana.com/docs/k6/latest/set-up/install-k6/). The scripts were written for k6 v2.
4. The staging site URL:

   ```sh
   aws cloudformation describe-stacks --stack-name LongTweet-staging \
     --query "Stacks[0].Outputs[?OutputKey=='SiteUrl'].OutputValue" --output text
   ```

5. Open the `LongTweet-staging` CloudWatch dashboard so you can watch the run (see [runbook.md](runbook.md#where-to-look)).

Run k6 from a machine with a steady connection. Latency depends on where the runner is: a laptop at home measures your home network as much as CloudFront. A small VM in a cloud region gives steadier numbers. Write the runner's location down with the results.

## Read test

```sh
node load/run.mjs read --target https://<staging>.cloudfront.net
```

What it does:

1. Setup: signs up one throwaway account, publishes 5 posts (about 1.5 to 12 thousand characters), waits until each is served by CloudFront, and finds the home page's `/assets/` files.
2. Ramps requests: from 10 to a quarter of the peak over 1 minute, up to `PEAK_RPS` over 2 minutes, holds it for 5 minutes, then ramps down. The mix is 85% post pages, 10% the home page and 5% home page assets.
3. Teardown: deletes the posts and the account, then checks that a few deleted post links stop being served.

With the defaults that is about 120,000 requests over 8.5 minutes (1 + 2 + 5 + 0.5), plus setup and cleanup.

| Setting          | Default | Meaning                                     |
| ---------------- | ------- | ------------------------------------------- |
| `PEAK_RPS`       | 300     | Requests per second at the peak             |
| `WARMUP_MINUTES` | 1       | Time to reach a quarter of the peak         |
| `RAMP_MINUTES`   | 2       | Time from a quarter of the peak to the peak |
| `HOLD_MINUTES`   | 5       | Time at the peak                            |
| `POSTS`          | 5       | Posts to publish and read (25 at most)      |
| `P95_POST_MS`    | 300     | Pass mark for post page p95 latency         |
| `P95_HOME_MS`    | 500     | Pass mark for home page p95 latency         |

Pass marks (k6 thresholds; the run fails if any is missed):

| Threshold                                     | Why                                                                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Post page p95 under 300 ms                    | Post pages are cached at the edge, so nearly every read is a cache hit. 300 ms leaves room for the runner's own network. |
| Home page p95 under 500 ms                    | The app shell may be revalidated with S3 more often than post pages.                                                     |
| Errors under 1%                               | Any steady error rate on static pages is a bug.                                                                          |
| Checks over 99%                               | Each response must be a 200 with a content type.                                                                         |
| Dropped iterations under 1% of the hold phase | If k6 could not keep up, the run did not test the planned rate.                                                          |

## Write test

```sh
node load/run.mjs write --target https://<staging>.cloudfront.net
```

What it does:

1. Setup: signs up as many throwaway accounts as the rate needs (one at the defaults).
2. Publishes `PUBLISH_PER_MINUTE` posts a minute for `DURATION_MINUTES`, each about `POST_CHARS` characters. After each publish it reads the new page back through CloudFront and records how long that took (`publish_to_readable`).
3. Teardown: deletes every post through the normal delete path (which also clears the CDN copy), then deletes the accounts.

With the defaults that is 20 posts in 10 minutes. That is a realistic, low rate on purpose: the write path is one Lambda and a few DynamoDB and S3 calls per post, and the point is to check it is quick and correct, not to flood it.

| Setting              | Default | Meaning                                   |
| -------------------- | ------- | ----------------------------------------- |
| `PUBLISH_PER_MINUTE` | 2       | Publishes per minute                      |
| `DURATION_MINUTES`   | 10      | Length of the test                        |
| `POST_CHARS`         | 2000    | Size of each post in characters           |
| `P95_PUBLISH_MS`     | 1500    | Pass mark for publish request p95 latency |

Pass marks:

| Threshold                         | Why                                                                                           |
| --------------------------------- | --------------------------------------------------------------------------------------------- |
| Publish p95 under 1.5 s           | Rendering and storing one page is quick when healthy; cold starts at a low rate are included. |
| Publish errors under 1%           | A failed publish loses a writer's work.                                                       |
| Publish to readable p95 under 5 s | Readers should be able to open the link right after it is shared.                             |
| Checks over 99%                   | Publish returned a 9-character id and the page was readable within 30 s.                      |
| No dropped iterations             | Every planned publish ran, so the rate was really tested.                                     |

## If cleanup did not finish

If the wrapper says "Cleanup incomplete", the recovery file is still in `load/.recovery/`. The usual cause is the sign-in rate limit (10 attempts per IP per 10 minutes). Wait ten minutes and run:

```sh
node load/run.mjs cleanup --file load/.recovery/<file>.json
```

It signs in to each recorded account; an account that exists is emptied and deleted, one that does not (401) is already gone. Cleanup only accepts `lt_load_` handles, so it cannot touch a real person's account. If the wrapper itself was killed (for example the machine shut down), run the same command for every file left in `load/.recovery/`.

## Saving results

Pass k6 output options after `--`, for example `node load/run.mjs read --target ... -- --summary-export=load-results/read-<date>.json`, to keep the numbers, and record each run in the table below: the date, the commit, where k6 ran, the settings and the numbers k6 printed. Copy them from the k6 summary; never round in your favour or fill in a run that did not happen.

## Results

Not run yet: needs a staging stack.

| Date | Commit | Test | Runner location | Settings | Result |
| ---- | ------ | ---- | --------------- | -------- | ------ |
