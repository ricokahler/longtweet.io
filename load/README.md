# Load tests

[k6](https://grafana.com/docs/k6/latest/) scripts for a Long Tweet staging stack. How to run them, what they measure and the results live in [docs/load-test.md](../docs/load-test.md).

| File            | What it does                                                                                                                                                                              |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read.js`       | Publishes a few posts with a throwaway account, ramps reads of those post pages, the home page and its assets to `PEAK_RPS` (300 by default) through CloudFront, then deletes everything. |
| `write.js`      | Publishes at a low steady rate (2 a minute by default) with throwaway accounts, reads each new page back, then deletes every post and account it made.                                    |
| `cleanup.js`    | Deletes one throwaway account and its posts, for a run that was killed before its own cleanup.                                                                                            |
| `lib/target.js` | Parses `TARGET_URL` and refuses production (`longtweet.io`, `www.longtweet.io`, `api.longtweet.io`). Unit tests: `lib/target.test.ts`.                                                    |
| `lib/api.js`    | The few API calls the scripts need: sign up, publish, list, delete.                                                                                                                       |

Quick start:

```sh
k6 run -e TARGET_URL=https://<staging distribution>.cloudfront.net load/read.js
k6 run -e TARGET_URL=https://<staging distribution>.cloudfront.net load/write.js
```

Never point these at production. The scripts refuse the production hosts by name, then ask the target `GET /api/config` and stop unless it reports `"stage": "staging"` (set `EXPECT_STAGE` for a personal dev stage; `production` is always refused). No request follows a redirect.
