# Load tests

[k6](https://grafana.com/docs/k6/latest/) scripts for a Long Tweet staging stack. How to run them, what they measure and the results live in [docs/load-test.md](../docs/load-test.md).

| File              | What it does                                                                                                                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `run.mjs`         | The way to run the tests. Records every throwaway account in `load/.recovery/` (gitignored, mode 0600) before k6 starts, runs the test, then signs in to each recorded account again and deletes whatever is left. |
| `read.js`         | Publishes a few posts with a throwaway account, ramps reads of those post pages, the home page and its assets to `PEAK_RPS` (300 by default) through CloudFront, then deletes everything.                          |
| `write.js`        | Publishes at a low steady rate (2 a minute by default) with throwaway accounts, reads each new page back, then deletes every post and account it made.                                                             |
| `cleanup.js`      | Signs in to each account in a recovery file and deletes it and its posts; run by `run.mjs` after every test.                                                                                                       |
| `lib/target.js`   | Parses `TARGET_URL` and refuses production hosts (`longtweet.io`, `www.longtweet.io`, `api.longtweet.io`). Unit tests: `lib/target.test.ts`.                                                                       |
| `lib/accounts.js` | Account names, how many a run needs, and the recovery file format. Unit tests: `run.test.ts`.                                                                                                                      |
| `lib/api.js`      | The few API calls the scripts need (sign up, sign in, publish, list, delete) and the stage check.                                                                                                                  |

Quick start:

```sh
node load/run.mjs read  --target https://<staging distribution>.cloudfront.net
node load/run.mjs write --target https://<staging distribution>.cloudfront.net
```

Never point these at production. The scripts refuse the production hosts by name, then ask the target `GET /api/config` and stop unless it reports `"stage": "staging"` (pass `--expect-stage <name>` for a personal dev stage; `production` is always refused). No request follows a redirect, and only k6 output options may follow `--`.
