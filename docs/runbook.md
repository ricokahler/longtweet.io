# Runbook

How to deploy, promote, roll back and respond to alarms for Long Tweet on AWS. Stages are separate CloudFormation stacks from the same CDK code: `LongTweet-staging` and `LongTweet-production`, both in us-east-1.

In the commands below, `<stage>` is `staging` or `production`, and the values in capitals come from the stack's outputs:

```sh
aws cloudformation describe-stacks --stack-name LongTweet-<stage> --query "Stacks[0].Outputs" --output table
```

| Output           | Used as           |
| ---------------- | ----------------- |
| `SiteUrl`        | `SITE_URL`        |
| `BucketName`     | `BUCKET`          |
| `TableName`      | `TABLE`           |
| `DistributionId` | `DISTRIBUTION_ID` |
| `FunctionName`   | `FUNCTION`        |

## Where to look

- **Dashboard:** CloudWatch, Dashboards, `LongTweet-<stage>` (the stack output `DashboardUrl` links to it). Top row is reads (CloudFront requests, bytes, error rate, cache hit rate), then writes (publishes per hour, Lambda duration and errors, API requests and latency), then DynamoDB and S3, then health checks, the deletion sweep and DynamoDB throttles by operation, then every alarm's state.
- **Alarms:** CloudWatch, Alarms, names start with `LongTweet-<stage>-`. Each alarm's description says why its threshold is what it is and links to its section below.
- **Notifications:** one SNS topic, `LongTweet-<stage>-alarms`, emails the stage's alarm address (the `AlarmEmail` deploy parameter, from the environment secret `LONGTWEET_ALARM_EMAIL`) when an alarm fires and when it clears. Budget alerts go to the same topic.
- **Logs:** CloudWatch Logs, the Lambda's log group, named `LongTweet-<stage>-ApiLogs...` (30 days). One JSON line per API request: `requestId`, `method`, `route`, `status`, `durationMs`, and `error` (a class name) on failures. No IP addresses, user ids, tokens or post content are logged.
- **No access logs, on purpose.** CloudFront access logging is off and there is no per-post view tracking. Reads are visible only as totals on the dashboard.
- **Deploy history:** GitHub Actions, workflows "Deploy staging" and "Promote to production". CloudFormation, stack `LongTweet-<stage>`, Events tab, for what changed.
- **Live eval traces:** each "Deploy staging" run uploads `eval-staging-<sha>-attempt-<n>` (kept 30 days) with every step, URL, status code and the cleanup result.
- **Health checks:** Route 53, Health checks, `LongTweet-<stage>-site-health-check` (the app's health fixture page, `/healthchk`, stored at `posts/healthchk` and served through the same CloudFront function and S3 path as every post page; the body must contain `longtweet-health-fixture`) and `LongTweet-<stage>-api-health-check` (`/api/health?deep=1` through CloudFront, API Gateway and the Lambda, which reads DynamoDB and S3; the body must contain `"deep":"ok"`, which only the deep route returns). They run every 30 seconds from 3 regions whatever the traffic. They are on for production and off by default for staging and dev stages (`healthChecks` in `infra/config.ts`), because they are the largest fixed cost of a small stage ([cost.md](cost.md)); staging is checked by the live eval on every deploy instead. The app stack writes the fixture page on every deploy. It is not a post: no account owns it and it says so.

Useful Logs Insights queries (pick the Lambda's log group):

```
# Recent failures
fields @timestamp, route, status, error, requestId
| filter level = "error"
| sort @timestamp desc
| limit 50

# Slowest routes
filter msg = "request"
| stats count() as requests, pct(durationMs, 95) as p95_ms by route
| sort p95_ms desc

# Timeouts and memory (Lambda's own REPORT lines)
filter @type = "REPORT" or @message like /Task timed out/
| stats max(@duration) as max_ms, max(@maxMemoryUsed / 1000 / 1000) as max_mb, count() by bin(5m)
```

## One-time setup

Done once, by a person with admin access (for example through `aws sso login`). Nothing here uses long-lived keys.

**Use two AWS accounts in one AWS Organization: one for staging, one for production.** Each stage can then only ever reach its own account. The deploy access stack refuses to put both stages' roles in one account unless you pass `-c githubOidcSharedAccount=true`. (Under one payer the always-free tiers are shared by both accounts; see [cost.md](cost.md).)

In each account (staging account with `staging`, production account with `production`):

1. **Deploy the deploy access stack** (`infra/lib/github-oidc-stack.ts`) with your own credentials. It needs no CDK bootstrap, which is the point: it creates the policies bootstrap uses next.

   ```sh
   npm ci && npm run build
   npx cdk deploy LongTweet-GitHubOidc -c githubEnvironments=staging      # staging account
   npx cdk deploy LongTweet-GitHubOidc -c githubEnvironments=production   # production account
   ```

   It creates:
   - the GitHub OIDC identity provider (add `-c githubOidcProviderArn=<ARN>` if the account already has one; only one is allowed per account);
   - `longtweet-permissions-boundary-<env>`: every role in the stage carries it, the CloudFormation execution role included. It allows only the stage's own resources, and denies: creating a role without it, removing it, attaching any managed policy that is not named for the stage (so no AdministratorAccess), editing the guardrail policies, touching the deploy roles, creating IAM users or access keys, and reading a distribution's configuration (it holds the origin secret) by any role but the execution role;
   - `longtweet-cfn-execution-<env>-1`, `-2`, and `-3` cover what CloudFormation may do for that stage. The third policy provisions the owner database and its queues. See "Bootstrap and pinned" below;
   - `longtweet-github-deploy-<env>`: assumed only by the expected workflow file on `master` in the matching GitHub environment (step 4). It can only assume the next role and the CDK file publishing role;
   - `longtweet-cdk-deploy-<env>`: can change only the `LongTweet-<env>` stack (it cannot delete it or import resources into it) and pass only the next role;
   - `longtweet-cfn-exec-<env>`: what CloudFormation runs as, with the execution policies and the boundary.

2. **Bootstrap CDK with the same guardrails**, so even a manual deploy cannot use AdministratorAccess. The stack prints this command as its `BootstrapCommand` output:

   ```sh
   npx cdk bootstrap aws://<account id>/us-east-1 \
     --cloudformation-execution-policies arn:aws:iam::<account id>:policy/longtweet-cfn-execution-<env>-1,arn:aws:iam::<account id>:policy/longtweet-cfn-execution-<env>-2,arn:aws:iam::<account id>:policy/longtweet-cfn-execution-<env>-3 \
     --custom-permissions-boundary longtweet-permissions-boundary-<env>
   ```

   If the account was bootstrapped before with the defaults, running this again updates it. GitHub Actions uses only the bootstrap bucket and file publishing role; its deploys go through the stage roles from step 1.

3. **Pin the stage after its first deploy.** See the next section. Do this as soon as the first deploy of the stage has finished.

### Bootstrap and pinned

The deploy access policies have two modes.

- **Bootstrap** (what step 1 creates): for the first deploy of a stage. Most resources are reached by name (`LongTweet-<env>-*` functions, tables, roles, log groups, topics, rules, alarms, budget; `longtweet-<env>-*` buckets; `/longtweet/<env>/*` parameters; the stage's CloudFront Functions and its secrets). A few have ARNs with a random id that does not exist yet: the CloudFront distribution, the HTTP API, the origin access control, the three CloudFront policies and the health checks. In bootstrap mode those are reached by the `longtweet:stage` tag (distribution, API) or by type (the others). That is wider than it should stay: for example the tag-on-create grant could put the stage tag on another distribution in the account. In an account that holds only this stage there is nothing else to reach.
- **Pinned** (the steady state): the random-id resources are named by their exact ids, and the tag and type grants are gone. The core deployment policy still covers unscoped creates and listings. The owner provisioning policy scopes database and queue changes by stage name, network changes by stage tag, and event source mappings by function ARN.

To pin, read the ids from the deployed stack and redeploy the access stack with them (your own credentials, each account):

```sh
aws cloudformation describe-stack-resources --stack-name LongTweet-<env> > stack-resources.json
npx cdk deploy LongTweet-GitHubOidc -c githubEnvironments=<env> -c stageResources=stack-resources.json
rm stack-resources.json
```

The file is only read on your machine; do not commit it. `cdk diff` first shows the tag and type grants being replaced by ids.

A deploy that **adds or replaces** one of the random-id resources (a new health check, a renamed CloudFront policy, a replaced distribution or API) fails in pinned mode with `AccessDenied`, on purpose. For that deploy: run the first command of step 1 again (no `stageResources`, back to bootstrap), deploy, then pin again. Everyday deploys (code, alarms, config) never need this.

Once for the repository:

4. **Put the workflow file in GitHub's OIDC token.** The deploy roles trust a subject that names the environment and the exact workflow file on `master`, for example `repo:ricokahler/longtweet.io:environment:production:job_workflow_ref:ricokahler/longtweet.io/.github/workflows/promote-production.yml@refs/heads/master`. GitHub only puts the workflow in the subject after this one call (until then every token is refused, which is the safe failure):

   ```sh
   gh api -X PUT repos/ricokahler/longtweet.io/actions/oidc/customization/sub --input - <<'JSON'
   {"use_default": false, "include_claim_keys": ["repo", "context", "job_workflow_ref"]}
   JSON
   ```

5. **GitHub environments** (Settings, Environments):
   - `staging`: deployment branches "Selected branches", exactly `master`.
   - `production`: required reviewers (Rico), deployment branches "Selected branches" with exactly one rule, `master` (no patterns, no tags), and "Allow administrators to bypass configured protection rules" off. "Promote to production" checks all three through the GitHub API, in its first job and again in the deploy job right before it asks AWS for credentials, and fails if any is missing, for example if the environment was deleted (GitHub would recreate it without protection).

6. **GitHub variables and secrets** (role ARNs from step 1's outputs; a role ARN is not secret, the trust policy protects it):
   - `AWS_STAGING_ROLE_ARN`: a **repository** variable. "Deploy staging" checks for it before entering the environment; until it is set, it builds and tests, then skips the deploy with a notice.
   - `AWS_PRODUCTION_ROLE_ARN`: a variable of the **`production` environment**, so it disappears with the environment.
   - `LONGTWEET_ALARM_EMAIL`: a secret in **each** environment. It is never committed (this repository is public) and never in a template or build artifact: the deploy step passes it as the CloudFormation parameter `AlarmEmail`. Staging and production refuse to deploy without it.

7. **Confirm the alarm email** after the first deploy of each stage. AWS sends a confirmation email; nothing is delivered until someone clicks the link. Check, then send a test alarm:

   ```sh
   aws sns list-subscriptions-by-topic --topic-arn <AlarmTopicArn output> \
     --query "Subscriptions[].SubscriptionArn" --output text      # must not say PendingConfirmation
   aws cloudwatch set-alarm-state --alarm-name LongTweet-<stage>-lambda-errors \
     --state-value ALARM --state-reason "Test of the alarm email"
   ```

   The test email arrives within a minute, and the alarm returns to OK at its next evaluation.

8. **X sign-in keys (optional):** see [Rotate the X API keys](#rotate-the-x-api-keys). X sign-in turns on when both parameters exist.

## Deploy

- **Staging** deploys itself: every push to `master` runs "Deploy staging". It builds and tests, synthesizes `LongTweet-staging` in a job that has no way to AWS, then deploys that artifact through the staging roles in a job that runs no repository code (only that job can request an OIDC token). Before it signs in to AWS, the deploy job checks the artifact with `.github/scripts/validate-cloud-assembly.mjs` from the workflow's own commit: plain files only, one stack, the stage's roles, nothing that could run code (see [Deploy tooling](#deploy-tooling)). Then it runs the live eval (`npm run eval:staging`): sign up a throwaway account, publish, read the page through CloudFront, check it, delete it, wait for the 404, delete the account. To redeploy without a new commit, run the workflow from the Actions tab.
- **Your own dev stack** from your laptop: `npm run deploy` (stage `dev-<you>`), `npm run destroy` to remove it. Dev stages use the default bootstrap roles and need no alarm email.
- **The alarm email is a deploy parameter.** Staging and production templates take it as the NoEcho CloudFormation parameter `AlarmEmail` with no default, so it is never in the repository, a synthesized template or a CI artifact, and a deploy without it fails. The workflows pass it from the environment secret `LONGTWEET_ALARM_EMAIL`; for a deploy from your laptop, set `LONGTWEET_ALARM_EMAIL` and it becomes the default in your local template.
- **Production is never deployed from a laptop.** Use the promote workflow.

### Deploy tooling

The jobs that hold AWS credentials run only three things, all from `.github/` on the workflow's commit:

- `scripts/check-production-environment.sh`: the production environment still has its protection (promote only).
- `scripts/validate-cloud-assembly.mjs`: the build job's output is safe to deploy. A CDK asset manifest can tell the CLI to run a command or build a Docker image; the validator refuses those, legacy `aws:cdk:asset` stack metadata (which the CLI also turns into file or Docker assets) and any metadata type it does not know, any path or symlink that leaves the assembly, another stack or other roles, and any manifest schema version or key it does not know. It also binds the template to the bytes it checked: the template's S3 object key must be the sha256 of the template file, as CDK names it, so the CLI cannot deploy another object that is already in the bucket.
- `cdk-cli/`: a `package.json` and `package-lock.json` that pin the CDK CLI by exact version and integrity hash. `npm ci` there fails if the downloaded package does not match.

Two upgrades need a matching change, and a unit test fails until it is made:

- **Upgrading `aws-cdk`** in the root `package.json`: set the same version in `.github/cdk-cli/package.json` and run `npm install --package-lock-only --ignore-scripts` in that folder.
- **A new cloud assembly schema version** (the validator says "unexpected manifest schema version"): read what changed in the CDK release notes, check the validator still covers every asset source type, then add the version to `EXPECTED_SCHEMA_VERSIONS`. A new metadata type ("unexpected metadata type") works the same way: add it to `METADATA_TYPES` only if the CLI just prints or records it. Keep the old one while commits built with it may still be promoted.

## Promote

1. Find the commit on `master` whose "Deploy staging" run is green (deploy and eval both passed).
2. Actions, "Promote to production", Run workflow from `master`, paste the full 40-character SHA.
3. The workflow checks that the commit is on `master` and passed staging (its staging deploy and its live eval both succeeded), synthesizes that exact commit in a job that has no way to AWS, then waits for a required reviewer to approve the `production` environment.
4. After approval the deploy job first checks the environment's protection rules again, then validates the synthesized artifact (plain files only, one stack, production's roles) and deploys it to `LongTweet-production` with the pinned CDK CLI. The checks, the validator and the CLI lockfile come from the workflow's own commit on `master`; no code from the promoted commit runs in that job. A last job runs a read-only smoke check (GET only, fixed paths, fixed labels in the log): the home page and its HSTS header, `/api/config` reporting `production`, `/api/health?deep=1`, the health fixture page `/healthchk`, and a 404 for an unknown post id. It never reads a real post.

## Roll back

### Redeploy a previous commit

- **Production:** run "Promote to production" with the SHA of the last good commit. It must have passed staging, which every earlier promoted commit did.
- **Staging:** open the "Deploy staging" run of the last good commit and choose "Re-run all jobs". It deploys that run's commit again.
- Rolling back the code never touches posts or accounts: post pages live under `posts/` in S3 and the app deploy only writes `app/`.

If a deploy fails halfway, CloudFormation rolls the stack back to the previous version on its own. Check the stack's Events tab for the first failed resource. If it says `AccessDenied`: when the deploy added or replaced a distribution part, a health check, the distribution or the API, the stage is pinned and needs one deploy in bootstrap mode (see [Bootstrap and pinned](#bootstrap-and-pinned)). When the app started using a new AWS resource type, add a grant for it to `executionPolicyParts` in `infra/lib/github-oidc-stack.ts`, scoped to the stage by name the same way (a test lists the resource types the policy was written for and fails on a new one), and redeploy the deploy access stack by hand.

### Restore an overwritten or deleted post page (S3 versioning)

The bucket keeps every version of every object for **30 days** (a lifecycle rule then removes old versions). A delete adds a "delete marker" on top; an overwrite adds a new version on top. Each post has two objects: the page `posts/<id>` and its body `content/<id>.json` (the Markdown, used for "My posts" and export). Restore both.

Post ids are 7 to 14 characters, so a prefix such as `posts/abc123XYZ` also matches a longer id like `posts/abc123XYZ9`. The commands below keep only the exact key.

```sh
ID=abc123XYZ   # the id from the post URL
for KEY in "posts/$ID" "content/$ID.json"; do
  aws s3api list-object-versions --bucket "$BUCKET" --prefix "$KEY" --output json \
    | jq --arg key "$KEY" '{key: $key,
        versions: [.Versions[]? | select(.Key == $key) | {id: .VersionId, latest: .IsLatest, at: .LastModified}],
        deletes: [.DeleteMarkers[]? | select(.Key == $key) | {id: .VersionId, latest: .IsLatest, at: .LastModified}]}'
done
```

For each of the two keys:

- **Deleted:** remove the delete marker, and the previous version becomes current again:

  ```sh
  aws s3api delete-object --bucket "$BUCKET" --key "$KEY" --version-id <delete marker id>
  ```

- **Overwritten:** copy the good version back on top (its content type and cache headers come with it):

  ```sh
  aws s3api copy-object --bucket "$BUCKET" --key "$KEY" \
    --copy-source "$BUCKET/$KEY?versionId=<good version id>"
  ```

Then clear the CDN copy (readers ask for `/<id>`, the router rewrites it to `/posts/<id>`, so clear both) and check:

```sh
INV=$(aws cloudfront create-invalidation --distribution-id "$DISTRIBUTION_ID" \
  --paths "/$ID" "/posts/$ID" --query Invalidation.Id --output text)
aws cloudfront wait invalidation-completed --distribution-id "$DISTRIBUTION_ID" --id "$INV"
curl -sI "$SITE_URL/$ID" | head -1   # expect 200
```

A post deleted through the app also lost its DynamoDB records (the post record and its entry in the author's list). Restoring only the objects makes the link work again, but the author will not see the post in "My posts" and cannot delete it. To restore those records too, use the next section.

### Restore DynamoDB (point-in-time recovery)

Point-in-time recovery is on for the table and keeps 35 days. A restore always creates a **new** table; the live table is not changed.

```sh
aws dynamodb restore-table-to-point-in-time \
  --source-table-name "$TABLE" \
  --target-table-name "$TABLE-restore-$(date +%Y%m%d%H%M)" \
  --restore-date-time 2026-11-29T12:00:00Z
aws dynamodb wait table-exists --table-name "<restored table>"
```

Then copy back only what you need. Keys are `pk` (the record key up to its last slash, for example `posts`) and `sk` (the rest, for example the post id):

```sh
aws dynamodb get-item --table-name "<restored table>" \
  --key '{"pk": {"S": "posts"}, "sk": {"S": "abc123XYZ"}}' --query Item > item.json
aws dynamodb put-item --table-name "$TABLE" --item file://item.json
```

For a post, copy both `posts` / `<id>` and its index entry `user-posts/<author id>` / `<id>` (the author id is in the post record). For a wide restore, copy items back with a short script that scans the restored table and writes each item with `--condition-expression "attribute_not_exists(pk)"`, so anything written after the restore time is kept. Delete the restored table when you are done; it is billed like any table.

## Remove a post when legally required

Long Tweet has no moderation features. Remove a post only when the law requires it (for example a court order). This is a manual procedure for the owner of the AWS account.

1. Keep a record of the request and the legal basis outside this repository. Note the post id (the characters after the domain).
2. Read the post record, to know its author id for step 4:

   ```sh
   ID=<id>
   aws dynamodb get-item --table-name "$TABLE" \
     --key "{\"pk\": {\"S\": \"posts\"}, \"sk\": {\"S\": \"$ID\"}}" --query Item.v.S --output text
   ```

3. Delete the page `posts/<id>`, the body `content/<id>.json`, and every older version and delete marker of both (a normal delete only hides an object behind a delete marker). The `select` keeps exact keys only, so a longer id that starts with the same characters is never touched:

   ```sh
   for KEY in "posts/$ID" "content/$ID.json"; do
     aws s3api list-object-versions --bucket "$BUCKET" --prefix "$KEY" --output json \
       | jq -r --arg key "$KEY" '[.Versions[]?, .DeleteMarkers[]?] | .[] | select(.Key == $key) | .VersionId' \
       | while read -r VERSION; do
           aws s3api delete-object --bucket "$BUCKET" --key "$KEY" --version-id "$VERSION"
         done
   done
   ```

4. Delete the two DynamoDB records:

   ```sh
   aws dynamodb delete-item --table-name "$TABLE" \
     --key "{\"pk\": {\"S\": \"posts\"}, \"sk\": {\"S\": \"$ID\"}}"
   aws dynamodb delete-item --table-name "$TABLE" \
     --key "{\"pk\": {\"S\": \"user-posts/<author id>\"}, \"sk\": {\"S\": \"$ID\"}}"
   ```

5. Clear both CDN paths, wait until CloudFront has finished, and check it is gone:

   ```sh
   INV=$(aws cloudfront create-invalidation --distribution-id "$DISTRIBUTION_ID" \
     --paths "/$ID" "/posts/$ID" --query Invalidation.Id --output text)
   aws cloudfront wait invalidation-completed --distribution-id "$DISTRIBUTION_ID" --id "$INV"
   curl -sI "$SITE_URL/$ID" | head -1   # expect 404
   ```

6. Point-in-time recovery backups still hold the DynamoDB records until they age out after 35 days. Do not restore a backup from that period without removing the records again.

## Rotate the X API keys

The Lambda reads the X consumer key and secret from SSM Parameter Store (SecureString) when it starts, from `/longtweet/<stage>/x-consumer-key` and `/longtweet/<stage>/x-consumer-secret`. Nothing else stores them.

1. In the X developer portal, regenerate the app's consumer key and secret. The old pair stops working at once, so do the next steps straight away; X sign-in is down until they are done (signed-in sessions and local accounts are not affected).
2. Store the new values without putting them in your shell history:

   ```sh
   read -rs X_KEY && read -rs X_SECRET
   aws ssm put-parameter --name /longtweet/<stage>/x-consumer-key --type SecureString --overwrite --value "$X_KEY"
   aws ssm put-parameter --name /longtweet/<stage>/x-consumer-secret --type SecureString --overwrite --value "$X_SECRET"
   unset X_KEY X_SECRET
   ```

3. Make the Lambda start fresh so it reads them (any configuration change replaces running instances; the next deploy resets the description):

   ```sh
   aws lambda update-function-configuration --function-name "$FUNCTION" \
     --description "X keys rotated $(date -u +%Y-%m-%dT%H:%MZ)"
   ```

4. Sign in with X on that stage to check.

## Owner dashboard

### Enroll and add a passkey

1. In the stage's CloudFormation outputs, find `AdminEnrollmentSecretArn`. Open that secret in Secrets Manager and retrieve its current plaintext token. The secret is tagged with the stage. Keep the token out of chat, logs, shell history and the repository.
2. Open `/admin/enroll` on the stage's configured site origin. This is its custom site domain or its CloudFront domain when it has no custom domain. Paste the token, choose **Create passkey** and verify on your device. Successful enrollment consumes the token.
3. Open `/admin` and choose **Sign in with a passkey**. The admin session expires within one idle hour and at most eight hours after sign-in. The browser keeps it in a Secure, HttpOnly, SameSite=Strict cookie. Renewal rotates the cookie and immediately retires the previous value.
4. Under **Passkeys**, choose **Add a passkey**. Use a registered passkey to verify. Select **Create new passkey** and choose the device or security key to register. Keep a backup passkey on a second device. The dashboard accepts up to five.

For local development, set a random `ADMIN_ENROLLMENT_TOKEN` of at least 24 characters in your local environment and open the matching `SITE_URL`. Use `http://localhost:<port>` for local WebAuthn. Keep the local token separate from any stage token.

### Rotate the enrollment token and recover access

In Secrets Manager, create a new current version (`AWSCURRENT`) of the stage's enrollment secret with a fresh random plaintext value. Use a password generator and at least 32 random characters. The API checks the current secret during enrollment, so a Lambda restart is unnecessary. Visit `/admin/enroll` and complete enrollment with the new value. Finishing recovery replaces the previous passkey set and revokes its sessions. Add backup passkeys again after signing in.

Enrollment and sign-in audit records live in the owner database for 90 days. The daily maintenance job removes expired audit entries, sessions and challenges. They contain the action, UTC time, credential ID when available, and outcome. The existing rate limiter uses a hash of the source IP for a short-lived bucket.

### Analytics and backfill

- **Content.** Totals cover live posts and current accounts by provider. Activity counts currently published posts and distinct authors by publication date in UTC. Weeks start on Monday. Deletions count recorded retirements of posts with a recorded publication. Counts reflect the events delivered to PostgreSQL. Older tombstones carry no deletion date or history. Test fixtures served outside the post database are excluded.
- **Traffic.** CloudWatch supplies request totals, bytes downloaded and average 4xx and 5xx rates for the stage's CloudFront distribution. The 15-month view covers up to 455 days of CloudWatch retention. The API caches each range for five minutes per warm Lambda instance. The health panel shows CloudWatch metric alarm states for the stage.
- **Cost.** `adminCostExplorer` in `infra/config.ts` enables the panel. Activate the `longtweet:stage` cost allocation tag in Billing first. Estimates group the tagged month-to-date unblended costs by service. Untagged or unsupported charges are outside the estimate. `adminCostBillingViewArn` can restrict reads to a specific billing view. The default is the stage account's primary view. Cost Explorer charges $0.01 per request, including additional pages. The API caches results for six hours per warm Lambda instance.
- **Reader privacy and page speed.** CloudFront access logging stays off. The dashboard receives distribution-wide metrics, including non-post traffic. It has no individual visitor history, per-post views or rankings. Public pages add no trackers, scripts or requests for the dashboard. Each post still comes from the CDN as static HTML.

### Owner database and queue

The owner database is an encrypted Aurora PostgreSQL Serverless v2 writer with the RDS Data API. It pauses after five idle minutes. The dashboard shows **Waking the database…** when AWS reports that the writer is resuming. Recent changes can take longer to appear if the ingest Lambda is retrying. The private Lambda functions use HTTPS and IAM outside the isolated database VPC. The public API and CloudFront continue to work during a database outage.

CloudFormation applies the numbered SQL migrations in `src/server/owner-db/migrations` before enabling the owner API and ingest consumer. Add a migration file for each schema change. The schema Lambda takes a lock and checks applied SQL files by checksum. It provisions separate database logins for the owner API, the content writer and the legacy migration CLI. The writer can update content and rollups. The owner API handles session and audit expiry on the same daily schedule.

Staging keeps seven backup days and production keeps 14. Production deletion protection stays enabled, and stack removal retains the cluster and its four database secrets. CloudFormation has a snapshot policy for replacement. Take a final snapshot before any intentional deletion of a retained cluster. Staging and development remove the cluster and database secrets on stack removal.

The relay forwards content event metadata and stream identity to the ingest queue. If SQS cannot confirm delivery, the relay saves the projected batch in the stage's private `LongTweet-<stage>-owner-relay-fallback` DynamoDB table before acknowledging the stream batch. The replay rule runs every five minutes and removes a saved batch only after SQS accepts it. Saved events include deletions and expire 14 days after the first write. The PostgreSQL writer deduplicates replays by record key, stream sequence and event kind, so sending a batch again after an uncertain response is safe.

If both SQS and the fallback write fail, Lambda splits failed stream batches and retries up to ten times or until the record is 12 hours old. Both DLQ alarms notify the stage's alarms topic. The PostgreSQL transaction updates posts, authors and daily rollups together. The ingest queue retains messages for up to 14 days and retries database failures.

### Restore and replay

1. Pause the owner ingest queue's event source mapping if writes could still reach the damaged database. Keep the stream relay and main queue running. Choose a snapshot or point-in-time backup and restore to a new cluster in the same stage. Use the stage's private subnet and security groups, encryption, and a Serverless v2 writer with minimum capacity zero. Enable the Data API on the restored cluster.
2. Point the owner stack's database construct at the restored cluster and give the three owner Lambdas their corresponding Data API credential ARNs. Use the schema credential for the migration resource. Run that resource against the restored cluster to check the ledger and synchronize the admin, ingest and migration logins with Secrets Manager. Before enabling admin traffic, clear restored passkeys, sessions and outstanding challenges from `owner_state` and rotate the enrollment token. Enroll a fresh owner passkey. Check that content loads and that the writer role cannot access `owner_state`.
3. Re-enable ingest. After SQS recovers, allow the replay rule to drain the fallback table or invoke `OwnerStream` with `{"replay":true}`. Check that the table drains and redrive `LongTweet-<stage>-owner-ingest-dlq` to the main ingest queue after verifying Data API connectivity.
4. For `LongTweet-<stage>-owner-stream-dlq`, use the message's stream ARN and shard to get a shard iterator at the first failed sequence number with `GetShardIterator`. Read pages with `GetRecords` and follow `NextShardIterator` until you reach the last failed sequence. The replay payload adds the original ARN to each record and preserves the sequence and timestamp. The relay accepts the AWS CLI v2 default ISO 8601 timestamps and the epoch seconds used by Lambda stream events. For a failure in both delivery paths, replay within DynamoDB's 24-hour stream retention to recover deletion events. If the raw stream or delivered events are gone, backfill current rows and reconcile deletions separately before relying on historical totals.

   With `shard_iterator`, `stream_arn`, and `stage` set from the failure, replay each page with this command.

   ```sh
   aws dynamodbstreams get-records --shard-iterator "$shard_iterator" --limit 100 --output json > shard-page.json
   jq --arg stream "$stream_arn" '{Records: [.Records[] | . + {eventSourceARN: $stream}]}' shard-page.json > replay.json
   aws lambda invoke --function-name "LongTweet-${stage}-OwnerStream" --payload fileb://replay.json replay-result.json
   ```

After copying existing posts, run the backfill once with the stage's `TableName` and `OwnerIngestQueueUrl` CloudFormation outputs. The operator needs DynamoDB `Query` and `GetItem` on the new table and `sqs:SendMessage` on its owner ingest queue. Repeating the command is safe and it prints no data. Backfill captures existing live posts and current accounts. It cannot reconstruct old deletions from tombstones.

```sh
npm run backfill:analytics -- --table <new-stack-table> --queue <owner-ingest-queue-url> --region us-east-1
```

The local server uses its file-based fixture store for the owner dashboard.

## Rehearsing the legacy post migration

Run all six steps on staging before repeating the backup, dry run, apply and verification steps for production. Use the target stage's account and run from a machine that stays awake. Keep exports and reports private. The production run uses a fresh final export after legacy writes stop.

1. **Back up.** Use the [snapshot exporter](migration.md#snapshot) to write a complete, verified export to a private location. Preserve the manifest and its completion marker. In the same stage, create an on-demand backup of the destination DynamoDB table and a manual snapshot of the owner Aurora cluster. Take both backups after the export completes and start apply within 24 hours of their creation. Wait for both to become available. Save the export path, backup ARN and snapshot ID. Keep S3 versioning enabled so rollback can address exact versions.
2. **Dry run.** With `stage` and `snapshot` set to the stage and export location, run the command below. It reads the destination, prints the full plan and writes one Postgres run row. Review the expected count and all failed checks in the terminal and under **Migration** on `/admin`.

   ```sh
   npm run migrate -- --target "stage:${stage}" --snapshot "$snapshot" --dry-run
   ```

3. **Apply.** Set `ddb_backup` and `aurora_snapshot` to the verified backup identifiers. Apply verifies both belong to the target stage, records them with the export hash and takes the existing fenced migration lock. Record the printed apply run ID. Use `--operator` to record an identifiable operator if the machine account is shared.

   ```sh
   npm run migrate:maintenance -- on --target "stage:${stage}"
   npm run migrate -- --target "stage:${stage}" --snapshot "$snapshot" \
     --dynamodb-backup "$ddb_backup" --aurora-snapshot "$aurora_snapshot"
   ```

4. **Verify.** Expect exit 0 and a completed run with matching counts. The source post count must equal imported plus skipped in Postgres, live DynamoDB posts and current S3 `posts/` objects, excluding the health fixture. Compare representative post URLs with the legacy pages. Stop the cutover on a mismatch, a failed integrity check or any uncertain writes. The migration leaves a deleted post deleted, which can make the count check fail.
5. **Recover an interrupted run.** If the ledger is unreachable, restore Data API access using the [restore steps](#restore-and-replay). If you need to restore the database itself, choose a recovery point that includes the run and its write records. A run may still show as running if the CLI could no longer save its final status. Wait for the old lock to release or expire. Repeat the apply command with the same export, target and `--resume "$apply_run"`. Resume reuses the recorded backups. Resume checks pending intents against DynamoDB markers and exact S3 versions. It completes only the remaining steps. Writes it cannot confirm are listed for manual review and left alone. Use the ledger write IDs and S3 version history to investigate them before promotion. Never resolve doubt by overwriting or deleting an unconfirmed write.
6. **Rehearse rollback.** Run the commands below on staging and verify that the certain post records and pages return to their earlier state. Shared legacy images are append-only. Use the same procedure if production verification fails before cutover. Roll back the newest apply first. Keep backups and preserve S3 versions through verification. An older replaced version may expire after 30 days.

   ```sh
   npm run migrate:rollback -- --target "stage:${stage}" --run "$apply_run" --dry-run
   npm run migrate:rollback -- --target "stage:${stage}" --run "$apply_run"
   ```

   A rollback exits 3 if it leaves uncertain posts or reports conflicts. Review those entries privately. An interrupted rollback can resume with `--resume "$rollback_run"` and the same apply run ID. If an exact predecessor is gone, use the backups to inspect the earlier state in isolated resources before attempting manual recovery.

   Keep maintenance enabled through verification or rollback. Use `npm run migrate:maintenance -- settle --target "stage:${stage}"` to check unresolved S3 PUTs without applying, and `npm run migrate:maintenance -- off --target "stage:${stage}"` to reopen publish and delete after settlement. The worker's lock can expire while the DynamoDB maintenance flag stays on.

The stage stack outputs identify the ledger cluster and its migration secret. The operator needs `rds-data:ExecuteStatement` on that cluster and `secretsmanager:GetSecretValue` on that secret, in addition to [the migration storage permissions](migration.md#migrate). The dashboard reads the latest run summaries through the admin session. Backups, per-post details and write metadata stay in the ledger and the operator's private workspace.

## Alarms

Every alarm emails `LongTweet-<stage>-alarms` when it fires and again when it clears. For the traffic alarms, missing data (no traffic) never fires an alarm; for the two health checks (stages with `healthChecks` on, production by default), missing data counts as failing.

### owner-relay-fallback-pending

The replay check found undelivered events or missed its report in two of three five-minute periods. A pending batch can include deletions. Find the earliest `ttl` value among pending rows in the stage's fallback table and drain the backlog before that time. Replay skips expired rows even while DynamoDB's TTL cleanup is pending.

1. Check the `OwnerStream` Lambda logs and the `LongTweet-<stage>-owner-relay-replay` rule. Restore the scheduled invocation or the relay's ability to send to `LongTweet-<stage>-owner-ingest`.
2. Let the rule replay every five minutes, or invoke `OwnerStream` with `{"replay":true}` repeatedly for a large backlog. Each run attempts up to 20 saved batches. Check for a successful run that reports `pending: false`.
3. Check the ingest queue and its DLQ after the fallback drains. Use [Restore and replay](#restore-and-replay) for ingest failures or events already past their recovery window.

### site-health-check

Route 53 could not read the health fixture page `/healthchk` (with its text `longtweet-health-fixture`) through CloudFront for 2 minutes. Readers cannot read posts.

1. `curl -s "$SITE_URL/healthchk" | grep -c longtweet-health-fixture`. A 404 means S3 refused the read (the 403 is shown to readers as 404): check the bucket policy and origin access control from the last deploy, and that `posts/healthchk` exists in the bucket (the app stack writes it on every deploy).
2. A 5xx or timeout: CloudFront or S3 trouble; check the AWS Health Dashboard. Right after a deploy, the routing function may be broken: roll back.
3. Route 53, Health checks, the check's "Monitoring" tab shows which regions fail. One region alone is usually that region's network, and the alarm needs all of them to agree before it fires.

### api-health-check

Route 53 could not get `"deep":"ok"` from `/api/health?deep=1` through CloudFront, API Gateway and the Lambda for 2 minutes. The deep check reads DynamoDB and S3 (cached for 10 seconds), so a storage problem fails it too. Sign-in and publishing are down, even if nobody is trying right now.

1. `curl -s "$SITE_URL/api/health?deep=1"` (a 503 means DynamoDB or S3 failed), then the "Recent failures" query above.
2. Right after a deploy: roll back.
3. Throttling or errors: follow lambda-throttles or lambda-errors.

### deletion-sweep-failures

The deletion sweep failed in 2 of the last 3 fifteen-minute periods. The sweep is a scheduled run of the API function that finishes account deletions people asked for and withdraws publishes that never finished; a failing sweep means one of those is not completing.

1. Find the failing runs (the line has counts and the error class names, never an account):

   ```
   filter msg = "sweep"
   | fields @timestamp, level, finished, pending, failed, deferred, oldestOpenSeconds, stalePublishesWithdrawn, stalePublishesFailed, failures, errorName
   | sort @timestamp desc
   | limit 20
   ```

2. `errorName` with no counts: the sweep could not run at all. Check DynamoDB (dynamodb-throttles, dynamodb-system-errors) and the AWS Health Dashboard.
3. `failed` above 0 with `failures` naming S3 or CloudFront errors: the sweep cannot delete pages or clear the CDN copy. Check the function role's permissions from the last deploy; roll back if a deploy caused it.
4. `stalePublishesFailed` above 0: the sweep could not withdraw a publish that never finished (a page or body left in the bucket without a live post). The same S3, CloudFront and permission checks as step 3 apply.
5. The sweep retries on its own every 15 minutes; the alarm clears when runs stop failing. Nothing has to be re-queued by hand.

### deletion-sweep-stuck

A sweep reported a deletion open for over an hour. A healthy one closes within a sweep or two. One report is enough to fire it, and a period with no report keeps its state (no reports at all is deletion-sweep-no-report). An OK does not mean the deletion closed; step 5 checks that.

1. Run the query above. A growing `oldestOpenSeconds` with `pending` or `deferred` above 0 but no failures: one deletion is stuck without erroring. The dashboard's "Deletion sweep" widget shows since when.
2. Look for a very large account (many posts take several sweeps; that is fine as long as `finished` keeps moving) or a job the sweep keeps deferring. The sweep also stands down, deferring every job, while a migration of the 2020 posts holds `locks/migration`: its line then has `skipped` = `migration` (add `skipped` to the query's fields). The jobs run at the next sweep after the run ends, and a dead run's lock expires on its own 12 minutes after its last heartbeat (docs/migration.md).
3. `failed` above 0: follow deletion-sweep-failures.
4. If a deploy caused it, roll back; the open jobs are kept in the table and the next sweep picks them up.
5. Before closing the incident, check the table itself. An OK from this alarm only means the latest sweep report saw no job open over an hour. A sweep looks at up to 100 jobs at a time, so that report may have come from a different set of jobs while the original deletion is still open. Each open deletion job is one item in the `deletions` partition, removed when the deletion finishes. This counts them and lists when each started, oldest first (only the start times are printed, never the account). It runs in a subshell, so `exit` does not close your terminal:

   ```sh
   (
     set -euo pipefail
     if ! jobs="$(aws dynamodb query --table-name "$TABLE" --consistent-read \
       --key-condition-expression "pk = :pk" \
       --expression-attribute-values '{":pk":{"S":"deletions"}}' \
       --projection-expression "#v" --expression-attribute-names '{"#v":"v"}' \
       --output json)"; then
       echo "The query failed: the incident stays open." >&2
       exit 1
     fi
     # Every job must have a real UTC start time, or nothing is printed.
     if ! starts="$(jq -r '
         if (.Items | type) != "array" then error("no list of items") else . end
         | [.Items[] | .v.S | fromjson | .startedAt]
         | map(
             if type == "string"
               and test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?Z$")
               # A real date: jq turns November 31 into December 1, so
               # the time (to the second) must come back unchanged.
               and (sub("[.][0-9]+Z$"; "Z") as $whole
                 | ($whole | fromdateiso8601 | todateiso8601) == $whole)
             then .
             else error("a job has no valid start time") end)
         | "Open deletion jobs: \(length)", (sort | .[])
       ' <<<"$jobs")"; then
       echo "Unexpected query output: the incident stays open." >&2
       exit 1
     fi
     echo "$starts"
   )
   ```

   `Open deletion jobs: 0` means no deletion is open, and the incident is closed. Otherwise it is closed only when no start time listed is more than an hour old. An error, or no `Open deletion jobs` line, means the check did not run, and the incident stays open. A job without a valid start time also stops the check, because its age cannot be known. `infra/test/runbook.test.ts` runs this snippet against a stub `aws`.

### deletion-sweep-no-report

No sweep has reported in four fifteen-minute periods in a row (an hour). Missing data counts as failing. This alarm also fires once right after a stage is first created, and clears when the first sweep reports.

1. Run the query above. No lines in the last hour: the schedule is not invoking the function, or the function fails before it logs.
2. EventBridge, Rules: the `LongTweet-<stage>-DeletionSweeper...` rule must be enabled, and its metrics show invocations.
3. Then follow lambda-errors and lambda-throttles, and check DynamoDB (dynamodb-throttles, dynamodb-system-errors).
4. If a deploy caused it, roll back; the open jobs are kept in the table and the next sweep picks them up.

### lambda-errors

Three or more Lambda errors in 5 minutes. The app turns handled failures into HTTP responses, so a Lambda error is a crash: an uncaught exception, a timeout or running out of memory.

1. Run the "Recent failures" and "Timeouts and memory" queries above.
2. Right after a deploy: roll back (redeploy the previous commit), then debug on staging.
3. Out of memory: raise the function's memory in the stack and deploy.
4. Failing at start-up (every request fails): check the SSM parameters exist and the function's role can read them.

### lambda-throttles

Any throttled Lambda invocation in 5 minutes. Each throttle is a failed request.

1. Service Quotas, AWS Lambda, "Concurrent executions" for the account. New accounts can have a very low limit; request an increase.
2. Check the dashboard's API requests: a sudden spike is likely abuse. The app's own rate limits reject repeat sign-ins and publishes, but the requests still reach Lambda. If it continues, add an AWS WAF rate-based rule on the CloudFront distribution (WAF is billed separately).

### lambda-duration-near-timeout

The Lambda's p95 duration has been above 80% of its timeout for 15 minutes. Requests that reach the timeout fail.

1. "Slowest routes" query: is it one route or all of them?
2. All routes slow: look at DynamoDB and S3 latency on the dashboard and the AWS Health Dashboard for us-east-1.
3. Publishing only: very long posts take longer to render. Check the post size limit still holds.

### api-5xx-rate

More than 5% of API requests failed with 5xx in 2 of 3 five-minute periods (only counted with at least 20 requests per period).

1. "Recent failures" query, grouped by `route` and `error`.
2. 502 or 503 with no matching Lambda log line: the Lambda failed before the app ran (see lambda-errors) or was throttled (see lambda-throttles).
3. After a deploy: roll back first.

### api-p95-latency

API p95 latency above 2 seconds for 15 minutes. Same steps as lambda-duration-near-timeout. If the Lambda's own duration is normal, the time is going to API Gateway or cold starts: check Lambda's `Init Duration` in the REPORT lines.

### cloudfront-5xx-rate

More than 2% of reader requests failed with 5xx in 2 of 3 five-minute periods (only counted with at least 50 requests per period). This is what readers see.

1. Is it post pages or `/api/*`? `curl -sI "$SITE_URL/<a known post id>"` and `curl -sI "$SITE_URL/api/config"`.
2. Post pages failing: S3 or the bucket policy. Check the most recent deploy did not change the origin access control or bucket policy, and the AWS Health Dashboard for S3 and CloudFront.
3. `/api/*` failing: follow api-5xx-rate.
4. Everything failing right after a deploy: the routing function may be broken. Roll back.

4xx is not alarmed: unknown links return 404 by design.

### dynamodb-throttles

DynamoDB throttled a read or write in the last 10 minutes. The table is on-demand, so this should not happen.

Diagnose with aggregate numbers only (no tool that records keys, such as Contributor Insights, because keys include post ids and user ids):

1. Dashboard, "DynamoDB: throttled requests by operation": which operation (GetItem, PutItem, UpdateItem, DeleteItem, Query, TransactWriteItems) is throttled, and since when.
2. Dashboard, "Writes: API requests, 4xx, 5xx", and this Logs Insights query, to see which API route the load comes from:

   ```
   filter msg = "request"
   | stats count() as requests by route, status, bin(5m)
   | sort requests desc
   ```

3. Many sign-in attempts or publishes from somewhere: the app's rate limiter updates one counter per source, which can make that counter hot. The limiter protects the service; if it continues, block the source with an AWS WAF rate-based rule on the distribution (WAF is billed separately).
4. Check the table's on-demand maximum throughput setting, if one is set.

### dynamodb-system-errors

DynamoDB returned system errors (failures on the AWS side) in 2 of 3 five-minute periods. The SDK already retries them.

1. AWS Health Dashboard for DynamoDB in us-east-1.
2. Nothing to fix in the app. If it lasts, post a status note; reads are not affected because readers never touch DynamoDB.

### Budget alerts

Emails at 80% of the monthly budget, when AWS forecasts the month will go over, and at 100%. The budget covers the whole AWS account.

1. Cost Explorer, this month, grouped by service.
2. CloudFront data transfer up: a post is being read a lot. That is the design working; it is all cache hits and cheap per reader. Raise the budget if needed.
3. CloudWatch up: something is logging far more than one line per request, or the dashboard or alarms were multiplied. Check log group sizes.
4. Lambda, API Gateway or DynamoDB up with no matching rise in publishes: likely abuse of the API. See lambda-throttles.

See [cost.md](cost.md) for what each service should cost.
