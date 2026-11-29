# Cost model

Long Tweet is cheap to run because people reading a post only touch CloudFront. When a writer publishes, the API renders the post once and stores it in S3 as a static page. Every read after that is served by CloudFront from its edge cache, with S3 behind it on a cache miss. Lambda, API Gateway and DynamoDB only see the API calls the app makes (publishing, signing in, and one config call each time the app loads). So the bill grows with page views through three CloudFront meters (requests, data out and CloudFront Functions), and it barely moves with the number of posts.

**Every traffic and size number in this document is an assumption, not a measurement.** Long Tweet's real user, post and traffic counts are private, so none of them appear here, and nothing here is a real AWS bill. The prices are measured: they are AWS list prices for us-east-1 (and CloudFront's North America and Europe edges), read on 2026-11-29.

## At a glance

Monthly cost at the assumptions in this document:

| Scenario (assumed) | New posts a month | Post page views a month | With always-free tiers | List price, no free tiers |
| ------------------ | ----------------: | ----------------------: | ---------------------: | ------------------------: |
| Small              |               100 |                 100,000 |                  $0.52 |                     $5.12 |
| Medium             |             1,000 |               1,000,000 |                  $0.76 |                     $7.96 |
| Large              |            10,000 |              10,000,000 |                 $14.98 |                    $41.38 |

These totals leave out the optional custom domain. With it (a Route 53 hosted zone and a .io renewal through Route 53, spread per month), add $6.42 a month.

In the Small and Medium scenarios most of the list price is fixed monitoring: the alarms, the dashboard and one custom metric cost $4.80 a month at list price and $0.50 after the always-free tier.

## What the stack runs

These facts come from the code as of 2026-11-29 (the app stack in `infra/lib/longtweet-stack.ts`, the app in `src/` and the monitoring construct in `infra/lib/monitoring.ts`). The model depends on them.

- **Lambda:** one function behind an HTTP API, Node.js 24 on arm64, 1,024 MB of memory.
- **CloudFront:** two CloudFront Functions on the default (S3) behavior, one on viewer request (routing) and one on viewer response (adds `X-Robots-Tag` to post pages). Both run on every page and asset request, cache hits included. `/api/*` has no function and is not cached.
- **The app calls the API on every load:** the single-page app sends `GET /api/config` each time it starts, and `GET /api/me` when a session is stored. So app visits reach Lambda too. Post page views do not.
- **Caching:** post pages are sent with `s-maxage=31536000` (a year at the edge). Each deploy invalidates `/*`. Deleting a post invalidates 2 paths (`/{id}` and `/posts/{id}`), and deleting an account does this for each of its posts.
- **S3:** one private bucket with versioning on. Old versions (overwritten or deleted objects) expire 30 days after they stop being current. A publish writes 2 objects: the page HTML and the raw Markdown as JSON.
- **DynamoDB:** one on-demand table with point-in-time recovery, encrypted with the AWS managed KMS key. A publish writes the post record and the writer's post index entry, and the rate limiter updates a counter. Each signed-in request reads the session and the user.
- **Logs:** one log group with 30-day retention. No CloudFront access logs.
- **Monitoring:** 8 alarms with 15 alarm metrics in total, by our count of the alarm definitions (four alarms watch 1 metric each; three use metric math with 2 metrics each: the API 5xx rate, the CloudFront 5xx rate and DynamoDB throttles; and the DynamoDB system errors alarm sums 5 metrics, one each for GetItem, PutItem, UpdateItem, DeleteItem and Query). One dashboard with about 28 metrics. One SNS topic with an email subscription. One cost budget without actions. One log metric filter that makes one custom metric (Publishes). CloudFront additional metrics are off by default.
- **SSM Parameter Store:** 3 standard parameters read once per cold start, 2 of them SecureString (the X consumer key and secret).

## Prices used

All prices were read on 2026-11-29 from the official pricing page and, where one exists, the public AWS Price List bulk file for the service (no credentials needed, for example `https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSLambda/current/us-east-1/index.json`). The price list column gives the file version we read. Where both were readable, the page and the price list agree, unless a note below says otherwise.

| Service             | Item                                                                                                | Price                                                                                                                     | Official source                                                                                                                                                                                | Price list file                                        | Read on    |
| ------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------- |
| CloudFront          | Data transfer out to the internet, United States, Mexico and Canada, and Europe, Israel and Türkiye | First 1 TB free (always-free tier), then $0.085 per GB up to 10 TB, then $0.080 per GB for the next 40 TB                 | [CloudFront pay-as-you-go pricing](https://aws.amazon.com/cloudfront/pricing/pay-as-you-go/)                                                                                                   | AmazonCloudFront 20261019150500                        | 2026-11-29 |
| CloudFront          | HTTPS requests                                                                                      | $0.0100 per 10,000 (United States, Mexico, Canada); $0.0120 per 10,000 (Europe, Israel, Türkiye)                          | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| CloudFront          | HTTP requests                                                                                       | $0.0075 per 10,000 (United States, Mexico, Canada); $0.0090 per 10,000 (Europe, Israel, Türkiye)                          | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| CloudFront          | Transfer to origin (POST and PUT bodies)                                                            | $0.020 per GB (United States, Mexico, Canada, and Europe, Israel, Türkiye)                                                | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| CloudFront          | Origin fetches from an AWS origin (S3, API Gateway)                                                 | Free                                                                                                                      | same                                                                                                                                                                                           | S3 file: transfer out to CloudFront $0.00 per GB       | 2026-11-29 |
| CloudFront          | CloudFront Functions                                                                                | $0.10 per 1 million invocations                                                                                           | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| CloudFront          | Invalidations                                                                                       | First 1,000 paths a month at no charge, then $0.005 per path                                                              | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| CloudFront          | Additional metrics (optional, off by default)                                                       | Up to 8 metrics per distribution, each billed once a month at the CloudWatch metric rate: up to 8 × $0.30 = $2.40 a month | [CloudFront Developer Guide: additional metrics](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/viewing-cloudfront-metrics.html)                                           | CloudWatch metric price below                          | 2026-11-29 |
| S3                  | Standard storage, first 50 TB a month                                                               | $0.023 per GB-month                                                                                                       | [S3 pricing](https://aws.amazon.com/s3/pricing/)                                                                                                                                               | AmazonS3 20261127223327                                | 2026-11-29 |
| S3                  | PUT, COPY, POST and LIST requests                                                                   | $0.005 per 1,000                                                                                                          | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| S3                  | GET and all other requests                                                                          | $0.0004 per 1,000 (DELETE is free)                                                                                        | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| S3                  | Data transfer out to CloudFront                                                                     | Free                                                                                                                      | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| S3                  | Versioning                                                                                          | Every version is billed as a full object                                                                                  | [S3 User Guide: versioning](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Versioning.html)                                                                                             | not a price list item                                  | 2026-11-29 |
| Lambda              | Requests (x86 and arm64)                                                                            | $0.20 per 1 million                                                                                                       | [Lambda pricing](https://aws.amazon.com/lambda/pricing/)                                                                                                                                       | AWSLambda 20261125205755                               | 2026-11-29 |
| Lambda              | Duration, arm64, first 7.5 billion GB-seconds a month                                               | $0.0000133334 per GB-second (512 MB of ephemeral storage included)                                                        | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| API Gateway         | HTTP API requests, first 300 million a month                                                        | $1.00 per million, metered in 512 KB increments                                                                           | [API Gateway pricing](https://aws.amazon.com/api-gateway/pricing/)                                                                                                                             | AmazonApiGateway 20261123174559                        | 2026-11-29 |
| DynamoDB            | On-demand write request units                                                                       | $0.625 per million                                                                                                        | [DynamoDB on-demand pricing](https://aws.amazon.com/dynamodb/pricing/on-demand/)                                                                                                               | AmazonDynamoDB 20261125150209                          | 2026-11-29 |
| DynamoDB            | On-demand read request units                                                                        | $0.125 per million                                                                                                        | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| DynamoDB            | Storage, Standard table class                                                                       | $0.25 per GB-month after the first 25 GB                                                                                  | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| DynamoDB            | Point-in-time recovery (continuous backups)                                                         | $0.20 per GB-month of table size                                                                                          | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| CloudWatch          | Logs ingestion, Standard log class                                                                  | $0.50 per GB                                                                                                              | [CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/)                                                                                                                               | AmazonCloudWatch 20261125150240                        | 2026-11-29 |
| CloudWatch          | Logs storage                                                                                        | $0.03 per GB-month                                                                                                        | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| CloudWatch          | Standard resolution alarm                                                                           | $0.10 per alarm metric a month. A metric math alarm pays for each metric listed in its expression (up to 10).             | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| CloudWatch          | Dashboard                                                                                           | $3.00 per dashboard a month                                                                                               | same                                                                                                                                                                                           | not in the regional file (see notes)                   | 2026-11-29 |
| CloudWatch          | Custom metric, first 10,000                                                                         | $0.30 per metric a month                                                                                                  | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| SNS                 | Email notifications                                                                                 | First 1,000 a month free, then $2.00 per 100,000                                                                          | [SNS pricing](https://aws.amazon.com/sns/pricing/)                                                                                                                                             | AmazonSNS 20261125150242                               | 2026-11-29 |
| SNS                 | Publishes (API requests)                                                                            | First 1 million a month free, then $0.50 per million                                                                      | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| AWS Budgets         | Cost budget without actions                                                                         | Free. The first two action-enabled budgets are free, then $0.10 per budget a day. Reports are $0.01 each.                 | [AWS Budgets pricing](https://aws.amazon.com/aws-cost-management/aws-budgets/pricing/)                                                                                                         | AWSBudgets 20260911124529                              | 2026-11-29 |
| SSM Parameter Store | Standard parameters, standard throughput                                                            | No additional charge (advanced parameters $0.05 a month each; higher throughput $0.05 per 10,000 API interactions)        | [Systems Manager pricing](https://aws.amazon.com/systems-manager/pricing/)                                                                                                                     | AWSSystemsManager 20261125150131                       | 2026-11-29 |
| KMS                 | Requests (SecureString decrypts, DynamoDB table key)                                                | $0.03 per 10,000. AWS managed keys have no key fee.                                                                       | [KMS pricing](https://aws.amazon.com/kms/pricing/)                                                                                                                                             | awskms 20261125150214                                  | 2026-11-29 |
| Route 53            | Hosted zone, first 25                                                                               | $0.50 per zone a month (not prorated)                                                                                     | [Route 53 pricing](https://aws.amazon.com/route53/pricing/)                                                                                                                                    | AmazonRoute53 20261118191548 (global "aws-other" file) | 2026-11-29 |
| Route 53            | Standard DNS queries, first billion                                                                 | $0.40 per million                                                                                                         | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| Route 53            | Alias A and AAAA queries to a CloudFront distribution                                               | Free                                                                                                                      | same                                                                                                                                                                                           | same                                                   | 2026-11-29 |
| Route 53 Domains    | .io registration and renewal                                                                        | $71.00 a year                                                                                                             | [Route 53 domain pricing PDF](https://d32ze2gidvkk54.cloudfront.net/Amazon_Route_53_Domain_Registration_Pricing_20140731.pdf), linked from the Route 53 pricing page (file created 2026-11-12) | not in the bulk price list                             | 2026-11-29 |
| ACM                 | Public certificate (not exportable) for CloudFront                                                  | No cost                                                                                                                   | [ACM pricing](https://aws.amazon.com/certificate-manager/pricing/)                                                                                                                             | not checked                                            | 2026-11-29 |

Notes on the sources:

- The main [CloudFront pricing page](https://aws.amazon.com/cloudfront/pricing/) now shows the flat-rate plans. The pay-as-you-go rates are on a separate page, linked above.
- The CloudWatch dashboard price is not in the us-east-1 CloudWatch price list file. We read $3.00 from the price data that the CloudWatch pricing page loads (the same data fills its tables), and the page text says the first 3 dashboards are free.
- Lambda logs: the CloudWatch pricing page prices Lambda logs at $0.50 per GB in its example. The price list also has a tiered rate for logs from AWS services that starts at $0.50 per GB for the first 10 TB. Either way it is $0.50 per GB at the volumes here.
- The .io price comes from the PDF only. It applies only if longtweet.io is renewed through Route 53. This document does not record which registrar holds the domain; if it is another registrar, check that registrar's price.
- We priced the Publishes metric (from the log metric filter) as one custom metric. The CloudWatch Logs metric filter page does not state how these metrics are billed, so this is our reading.

### CloudFront flat-rate plans

CloudFront also sells flat monthly plans. This model stays on pay-as-you-go; the comparison is under [Flat-rate plans compared](#flat-rate-plans-compared).

| Plan     | Price a month | Requests allowance | Data transfer allowance | S3 storage credit |
| -------- | ------------: | -----------------: | ----------------------: | ----------------: |
| Free     |            $0 |          1 million |                  100 GB |              5 GB |
| Pro      |           $15 |         10 million |                   50 TB |             50 GB |
| Business |          $200 |        125 million |                   50 TB |              1 TB |
| Premium  |        $1,000 |        500 million |                   50 TB |              5 TB |

Premium can be raised for a higher flat price: $1,450 (750 million requests, 75 TB), $2,250 (1.25 billion, 125 TB), $3,500 (2 billion, 200 TB), $6,000 (3.5 billion, 350 TB) or $10,000 (6 billion, 600 TB). Sources: the [CloudFront pricing page](https://aws.amazon.com/cloudfront/pricing/), the [flat-rate plans guide](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/flat-rate-pricing-plan.html) and the CloudFrontPlans price list file 20260911124622, which agree. Read on 2026-11-29.

How the plans work, from the guide:

- There are no overage charges. The allowances are not hard limits, but if usage stays well above the allowance, AWS may adjust delivery (for example serve from fewer or more distant edge locations) until you upgrade.
- A plan covers the distribution, AWS WAF for it (a web ACL is required), CloudFront Functions, CloudWatch Logs ingestion of CloudFront access logs, and a Route 53 hosted zone attached to the plan, with its records and queries within allowances.
- Not covered: CloudFront additional metrics, Lambda@Edge, and every other service (S3 requests, Lambda, API Gateway, DynamoDB, CloudWatch alarms and so on).
- An account that is using the AWS Free Tier is not eligible. Staging distributions (continuous deployment) are not supported.

## Always-free tiers

Since July 15, 2025, new AWS accounts get Free Tier credits instead of the old 12-month free offers: up to $200 in credits, a free plan that lasts 6 months, and credits that must be used within 12 months of creating the account (stated on the [S3](https://aws.amazon.com/s3/pricing/) and [API Gateway](https://aws.amazon.com/api-gateway/pricing/) pricing pages). Separately, the [Free Tier page](https://aws.amazon.com/free/) says "30+ AWS services are always free within monthly usage limits on both the Free and Paid plans", and the [Free Tier FAQ](https://aws.amazon.com/free/free-tier-faqs/) says "All customers, new and existing, can access over 30 services with always free offers." The [Legacy Free Tier page](https://aws.amazon.com/free/legacy/) says its 12-month offers are only for Legacy Free Tier customers and last 12 months from sign-up. This model ignores credits and 12-month offers and applies only the always-free allowances below.

| Service         | Always-free allowance each month                                                                                                                    | Used here                                                                                                                                                                                     |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CloudFront      | 1 TB data transfer out, 10 million HTTP or HTTPS requests, 2 million CloudFront Function invocations, 2 million KeyValueStore reads                 | Data, requests and functions                                                                                                                                                                  |
| Lambda          | 1 million requests, 400,000 GB-seconds                                                                                                              | Both                                                                                                                                                                                          |
| DynamoDB        | 25 GB of storage, 25 provisioned write capacity units, 25 provisioned read capacity units                                                           | Storage only. The table is on-demand, and the free request capacity is provisioned capacity, so on-demand requests are paid from the first one. Point-in-time recovery has no free allowance. |
| CloudWatch      | 10 custom metrics, 10 alarm metrics, 1 million API requests, 5 GB of log ingestion and 5 GB of log archive, 3 dashboards with up to 50 metrics each | All of these                                                                                                                                                                                  |
| SNS             | 1 million publishes, 100,000 HTTP/S deliveries, 1,000 email deliveries                                                                              | Publishes and emails                                                                                                                                                                          |
| KMS             | 20,000 requests                                                                                                                                     | Yes                                                                                                                                                                                           |
| AWS Budgets     | 62 action-enabled budget days                                                                                                                       | Not needed: a budget without actions is free anyway                                                                                                                                           |
| Systems Manager | Parameter Store is among the free features                                                                                                          | Standard parameters are free anyway                                                                                                                                                           |
| Route 53        | Up to 1,000 IP (CIDR) blocks, up to 50 AWS endpoint health checks, a hosted zone deleted within 12 hours of creation                                | No: a hosted zone that stays costs $0.50 a month                                                                                                                                              |
| ACM             | First 10,000 API calls                                                                                                                              | Not needed: the public certificate costs nothing                                                                                                                                              |
| S3, API Gateway | No always-free allowance (credits only)                                                                                                             | No                                                                                                                                                                                            |

Sources: the allowances are the product cards on the [Free Tier page](https://aws.amazon.com/free/) (the page loads them by script from AWS's own feed), read on 2026-11-29. Each one we use matches the free tier stated on that service's pricing page (CloudFront pay-as-you-go, Lambda, DynamoDB, CloudWatch, SNS and KMS), except one wording difference: the CloudWatch pricing page describes the logs allowance as "5 GB Data (ingestion, archive storage, and data scanned by Logs Insights queries)". At the volumes here it makes no difference.

Things to keep in mind:

- The allowances are per account (DynamoDB: per Region per payer account; KMS: across all Regions). Everything in the account shares them: a staging stage, load test runs, other projects.
- The DynamoDB pricing page says its free tier "uses provisioned capacity and the DynamoDB Standard table class". The price list gives the first 25 GB-month of Standard storage at $0.00 without naming a capacity mode, so we apply the 25 GB to this on-demand table. See [Not verified](#not-verified).

## Inputs

Units: 1 KB is 1,024 bytes and 1 GB is 1,048,576 KB (the S3 pricing page defines 1 TB as 2^40 bytes, which is 1,024 GB). All CloudFront traffic is priced at the United States, Mexico and Canada rates. Europe, Israel and Türkiye have the same data price and requests cost 20% more ($0.0120 instead of $0.0100 per 10,000).

| Input                          | Meaning                                                      | Value used                       | Basis                                                                                                                                                             |
| ------------------------------ | ------------------------------------------------------------ | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `page_views`                   | Post page views a month                                      | 100,000, 1,000,000 or 10,000,000 | Assumption (scenario)                                                                                                                                             |
| `posts`                        | New posts a month (one publish session each)                 | 100, 1,000 or 10,000             | Assumption (scenario)                                                                                                                                             |
| `app_visits`                   | Home page or app loads a month                               | 10% of `page_views`              | Assumption                                                                                                                                                        |
| `stored_posts`                 | Posts kept in S3 and DynamoDB                                | 12 × `posts`                     | Assumption: a year of posts                                                                                                                                       |
| `deleted_posts`                | Posts deleted a month                                        | 10% of `posts`                   | Assumption                                                                                                                                                        |
| `post_page_kb`                 | Bytes sent per post page view (compressed, headers included) | 6 KB                             | Assumption: a post page is one HTML file under 10 KB                                                                                                              |
| `app_visit_requests`           | Static requests per app visit                                | 4                                | Assumption: `index.html` (about 3 KB), the JS bundle (about 30 KB), the CSS (about 5 KB) and the icon                                                             |
| `app_visit_kb`                 | Bytes sent per app visit                                     | 40 KB                            | Assumption, same files                                                                                                                                            |
| `app_api_calls`                | API calls per app visit                                      | 1                                | Code: `GET /api/config` on every load                                                                                                                             |
| `session_api_calls`            | API calls per publish session                                | 5                                | Assumption, for example `GET /api/me`, `GET /api/posts` and `POST /api/posts`                                                                                     |
| `api_response_kb`              | Bytes sent per API response                                  | 2 KB                             | Assumption                                                                                                                                                        |
| `upload_kb`                    | Bytes sent to the API per publish session                    | 8 KB                             | Assumption: about 3 KB of Markdown plus request headers                                                                                                           |
| `functions_per_read`           | CloudFront Function runs per page or asset request           | 2                                | Code: viewer request and viewer response functions                                                                                                                |
| `miss_share`                   | Share of page and asset requests that reach S3               | 10%                              | Assumption                                                                                                                                                        |
| `lambda_gb`                    | Lambda memory                                                | 1 GB (1,024 MB)                  | Code                                                                                                                                                              |
| `lambda_seconds`               | Billed duration per invocation                               | 0.2 s                            | Assumption, used for every API call                                                                                                                               |
| `wru_per_session`              | DynamoDB write request units per publish                     | 3                                | Code (post record, index entry, rate-limit counter), each item under 1 KB                                                                                         |
| `rru_per_session`              | DynamoDB read request units per publish session              | 6                                | Code: session and user reads (strongly consistent, under 4 KB) on 3 signed-in requests                                                                            |
| `s3_puts_per_post`             | S3 PUTs per publish                                          | 2                                | Code: page HTML and Markdown JSON                                                                                                                                 |
| `s3_kb_per_post`               | S3 bytes per post                                            | 11 KB                            | Assumption: 8 KB page plus 3 KB Markdown                                                                                                                          |
| `ddb_kb_per_post`              | DynamoDB bytes per post                                      | 1 KB                             | Assumption: post record and index entry                                                                                                                           |
| `paths_per_delete`             | Invalidation paths per deleted post                          | 2                                | Code                                                                                                                                                              |
| `log_kb`                       | Log bytes per Lambda invocation                              | 1 KB                             | Assumption: one JSON request line plus Lambda's START, END and REPORT lines                                                                                       |
| `kms_per_session`              | KMS requests per publish session                             | 3                                | Assumption: one cold start (2 SecureString decrypts) and one DynamoDB table key refresh (DynamoDB refreshes the key once every 5 minutes per caller with traffic) |
| `alarm_emails`                 | Alarm and budget emails a month                              | 50                               | Assumption                                                                                                                                                        |
| `alarm_metrics`                | Metrics across all alarms                                    | 15                               | Code                                                                                                                                                              |
| `dashboards`, `custom_metrics` | Dashboards and custom metrics                                | 1 and 1                          | Code                                                                                                                                                              |

## Formula per service

Derived quantities:

```text
reads         = page_views + app_visits × app_visit_requests
api_requests  = posts × session_api_calls + app_visits × app_api_calls
cf_requests   = reads + api_requests
cf_gb         = (page_views × post_page_kb + app_visits × app_visit_kb
                 + api_requests × api_response_kb) ÷ 1,048,576
s3_gb         = (stored_posts + deleted_posts) × s3_kb_per_post ÷ 1,048,576
ddb_gb        = stored_posts × ddb_kb_per_post ÷ 1,048,576
log_gb        = api_requests × log_kb ÷ 1,048,576
```

Cost per service, with the always-free allowance. For the list price, leave the allowance out: `max(0, x - allowance)` becomes `x`. The 1,000 free invalidation paths are standard pricing, so they apply in both columns.

```text
CloudFront
  data out        = max(0, cf_gb - 1,024) × $0.085            (while cf_gb is under 10,240 GB)
  requests        = max(0, cf_requests - 10,000,000) ÷ 10,000 × $0.0100
  functions       = max(0, reads × functions_per_read - 2,000,000) ÷ 1,000,000 × $0.10
  to origin       = posts × upload_kb ÷ 1,048,576 × $0.020
  invalidations   = max(0, deleted_posts × paths_per_delete - 1,000) × $0.005
S3
  storage         = s3_gb × $0.023
  PUT             = posts × s3_puts_per_post ÷ 1,000 × $0.005
  GET             = reads × miss_share ÷ 1,000 × $0.0004
Lambda
  requests        = max(0, api_requests - 1,000,000) ÷ 1,000,000 × $0.20
  duration        = max(0, api_requests × lambda_seconds × lambda_gb - 400,000) × $0.0000133334
API Gateway
  requests        = api_requests ÷ 1,000,000 × $1.00      (a request over 512 KB counts once per 512 KB)
DynamoDB
  writes          = posts × wru_per_session ÷ 1,000,000 × $0.625
  reads           = posts × rru_per_session ÷ 1,000,000 × $0.125
  storage         = max(0, ddb_gb - 25) × $0.25
  PITR            = ddb_gb × $0.20
CloudWatch
  log ingestion   = max(0, log_gb - 5) × $0.50
  log storage     = max(0, log_gb - 5) × $0.03             (30-day retention keeps about one month)
  alarms          = max(0, alarm_metrics - 10) × $0.10
  dashboards      = max(0, dashboards - 3) × $3.00         (free ones have up to 50 metrics each)
  custom metrics  = max(0, custom_metrics - 10) × $0.30
SNS               = max(0, publishes - 1,000,000) ÷ 1,000,000 × $0.50
                    + max(0, alarm_emails - 1,000) ÷ 100,000 × $2.00
KMS               = max(0, posts × kms_per_session - 20,000) ÷ 10,000 × $0.03
SSM, Budgets      = $0
Route 53          = $0.50 per hosted zone + other_queries ÷ 1,000,000 × $0.40   (alias queries to CloudFront are free)
Domain (.io)      = $71.00 ÷ 12 a month, if renewed through Route 53
```

## Monthly cost at stated assumptions

The three scenarios use the inputs above. All of them are assumptions:

- Small: 100 new posts and 100,000 post page views a month.
- Medium: 1,000 new posts and 1,000,000 post page views a month.
- Large: 10,000 new posts and 10,000,000 post page views a month.
- In every scenario: app visits are 10% of post page views, stored posts are 12 months of new posts, 10% of new posts are deleted, 10% of page and asset requests miss the edge cache, and each Lambda invocation writes 1 KB of logs.

Each line is rounded to cents. The totals add the unrounded values from the arithmetic column and then round, so adding the rounded column can be off by a cent or two.

### Small: 100 posts and 100,000 post page views a month

| Quantity                          | Arithmetic                                                                 |     Value |
| --------------------------------- | -------------------------------------------------------------------------- | --------: |
| App visits                        | 100,000 × 10%                                                              |    10,000 |
| Page and asset requests (reads)   | 100,000 + 10,000 × 4                                                       |   140,000 |
| API requests (Lambda invocations) | 100 × 5 + 10,000 × 1                                                       |    10,500 |
| CloudFront requests               | 140,000 + 10,500                                                           |   150,500 |
| Data out                          | 100,000 × 6 KB + 10,000 × 40 KB + 10,500 × 2 KB = 1,021,000 KB ÷ 1,048,576 | 0.9737 GB |
| Stored posts                      | 100 × 12                                                                   |     1,200 |
| Deleted posts                     | 100 × 10%                                                                  |        10 |

| Service             | Line item                                  | Usage                                               | List price arithmetic                                     |       List | Always-free arithmetic                           | With free tier |
| ------------------- | ------------------------------------------ | --------------------------------------------------- | --------------------------------------------------------- | ---------: | ------------------------------------------------ | -------------: |
| CloudFront          | Data transfer out                          | 0.9737 GB                                           | 0.9737 × $0.085 = $0.08276                                |      $0.08 | 0.9737 GB is within the 1,024 GB free            |          $0.00 |
| CloudFront          | HTTPS requests                             | 150,500 requests                                    | 150,500 ÷ 10,000 × $0.0100 = $0.1505                      |      $0.15 | 150,500 is within the 10,000,000 free            |          $0.00 |
| CloudFront          | Functions (2 per read)                     | 140,000 × 2 = 280,000 invocations                   | 280,000 ÷ 1,000,000 × $0.10 = $0.028                      |      $0.03 | 280,000 is within the 2,000,000 free             |          $0.00 |
| CloudFront          | Transfer to origin (request bodies)        | 100 × 8 KB = 800 KB = 0.0007629 GB                  | 0.0007629 × $0.020 = $0.00001526                          |      $0.00 | no free allowance                                |          $0.00 |
| CloudFront          | Invalidations (deleted posts)              | 10 × 2 = 20 paths                                   | 20 paths, first 1,000 free                                |      $0.00 | same as list                                     |          $0.00 |
| S3                  | Standard storage, current and old versions | (1,200 + 10) × 11 KB = 13,310 KB = 0.01269 GB-month | 0.01269 × $0.023 = $0.0002919                             |      $0.00 | no always-free allowance                         |          $0.00 |
| S3                  | PUT requests                               | 100 × 2 = 200                                       | 200 ÷ 1,000 × $0.005 = $0.001                             |      $0.00 | no always-free allowance                         |          $0.00 |
| S3                  | GET requests (cache misses)                | 140,000 × 10% = 14,000                              | 14,000 ÷ 1,000 × $0.0004 = $0.0056                        |      $0.01 | no always-free allowance                         |          $0.01 |
| Lambda              | Requests                                   | 10,500                                              | 10,500 ÷ 1,000,000 × $0.20 = $0.0021                      |      $0.00 | 10,500 is within the 1,000,000 free              |          $0.00 |
| Lambda              | Duration, arm64, 1,024 MB                  | 10,500 × 0.2 s × 1 GB = 2,100 GB-s                  | 2,100 × $0.0000133334 = $0.028                            |      $0.03 | 2,100 GB-s is within the 400,000 free            |          $0.00 |
| API Gateway         | HTTP API requests                          | 10,500, each under 512 KB                           | 10,500 ÷ 1,000,000 × $1.00 = $0.0105                      |      $0.01 | no always-free allowance                         |          $0.01 |
| DynamoDB            | Write request units                        | 100 × 3 = 300                                       | 300 ÷ 1,000,000 × $0.625 = $0.0001875                     |      $0.00 | no free on-demand requests                       |          $0.00 |
| DynamoDB            | Read request units                         | 100 × 6 = 600                                       | 600 ÷ 1,000,000 × $0.125 = $0.000075                      |      $0.00 | no free on-demand requests                       |          $0.00 |
| DynamoDB            | Storage                                    | 1,200 × 1 KB = 1,200 KB = 0.001144 GB               | 0.001144 × $0.25 = $0.0002861                             |      $0.00 | 0.001144 GB is within the 25 GB free             |          $0.00 |
| DynamoDB            | Point-in-time recovery                     | 0.001144 GB                                         | 0.001144 × $0.20 = $0.0002289                             |      $0.00 | no free allowance                                |          $0.00 |
| CloudWatch          | Logs ingestion                             | 10,500 × 1 KB = 10,500 KB = 0.01001 GB              | 0.01001 × $0.50 = $0.005007                               |      $0.01 | 0.01001 GB is within the 5 GB free               |          $0.00 |
| CloudWatch          | Logs storage (30 days kept)                | 0.01001 GB-month                                    | 0.01001 × $0.03 = $0.0003004                              |      $0.00 | 0.01001 GB is within the 5 GB free               |          $0.00 |
| CloudWatch          | Alarms                                     | 8 alarms, 15 alarm metrics                          | 15 × $0.10 = $1.50                                        |      $1.50 | (15 - 10) × $0.10 = $0.50                        |          $0.50 |
| CloudWatch          | Dashboard                                  | 1, about 28 metrics                                 | 1 × $3.00 = $3.00                                         |      $3.00 | 1 of 3 free (up to 50 metrics each)              |          $0.00 |
| CloudWatch          | Custom metric (Publishes)                  | 1                                                   | 1 × $0.30 = $0.30                                         |      $0.30 | 1 of 10 free                                     |          $0.00 |
| SNS                 | Alarm emails                               | 50 publishes, 50 emails                             | 50 ÷ 1,000,000 × $0.50 + 50 ÷ 100,000 × $2.00 = $0.001025 |      $0.00 | within 1,000,000 publishes and 1,000 emails free |          $0.00 |
| KMS                 | Requests                                   | 100 × 3 = 300                                       | 300 ÷ 10,000 × $0.03 = $0.0009                            |      $0.00 | 300 is within the 20,000 free                    |          $0.00 |
| SSM Parameter Store | 3 standard parameters                      | standard throughput                                 | no charge                                                 |      $0.00 | no charge                                        |          $0.00 |
| AWS Budgets         | 1 cost budget, no actions                  | 1                                                   | no charge                                                 |      $0.00 | no charge                                        |          $0.00 |
| **Total**           | without a custom domain                    |                                                     |                                                           |  **$5.12** |                                                  |      **$0.52** |
| Route 53            | Hosted zone                                | 1                                                   | 1 × $0.50 = $0.50                                         |      $0.50 | no always-free allowance                         |          $0.50 |
| Route 53            | Alias queries to CloudFront                | all site lookups                                    | no charge                                                 |      $0.00 | no charge                                        |          $0.00 |
| Route 53 Domains    | .io renewal, per month                     | 1 domain                                            | $71.00 ÷ 12 = $5.917                                      |      $5.92 | same as list                                     |          $5.92 |
| **Total**           | with the custom domain                     |                                                     |                                                           | **$11.53** |                                                  |      **$6.93** |

### Medium: 1,000 posts and 1,000,000 post page views a month

| Quantity                          | Arithmetic                                                                      |     Value |
| --------------------------------- | ------------------------------------------------------------------------------- | --------: |
| App visits                        | 1,000,000 × 10%                                                                 |   100,000 |
| Page and asset requests (reads)   | 1,000,000 + 100,000 × 4                                                         | 1,400,000 |
| API requests (Lambda invocations) | 1,000 × 5 + 100,000 × 1                                                         |   105,000 |
| CloudFront requests               | 1,400,000 + 105,000                                                             | 1,505,000 |
| Data out                          | 1,000,000 × 6 KB + 100,000 × 40 KB + 105,000 × 2 KB = 10,210,000 KB ÷ 1,048,576 |  9.737 GB |
| Stored posts                      | 1,000 × 12                                                                      |    12,000 |
| Deleted posts                     | 1,000 × 10%                                                                     |       100 |

| Service             | Line item                                  | Usage                                                 | List price arithmetic                                     |       List | Always-free arithmetic                              | With free tier |
| ------------------- | ------------------------------------------ | ----------------------------------------------------- | --------------------------------------------------------- | ---------: | --------------------------------------------------- | -------------: |
| CloudFront          | Data transfer out                          | 9.737 GB                                              | 9.737 × $0.085 = $0.8276                                  |      $0.83 | 9.737 GB is within the 1,024 GB free                |          $0.00 |
| CloudFront          | HTTPS requests                             | 1,505,000 requests                                    | 1,505,000 ÷ 10,000 × $0.0100 = $1.505                     |      $1.51 | 1,505,000 is within the 10,000,000 free             |          $0.00 |
| CloudFront          | Functions (2 per read)                     | 1,400,000 × 2 = 2,800,000 invocations                 | 2,800,000 ÷ 1,000,000 × $0.10 = $0.28                     |      $0.28 | (2,800,000 - 2,000,000) ÷ 1,000,000 × $0.10 = $0.08 |          $0.08 |
| CloudFront          | Transfer to origin (request bodies)        | 1,000 × 8 KB = 8,000 KB = 0.007629 GB                 | 0.007629 × $0.020 = $0.0001526                            |      $0.00 | no free allowance                                   |          $0.00 |
| CloudFront          | Invalidations (deleted posts)              | 100 × 2 = 200 paths                                   | 200 paths, first 1,000 free                               |      $0.00 | same as list                                        |          $0.00 |
| S3                  | Standard storage, current and old versions | (12,000 + 100) × 11 KB = 133,100 KB = 0.1269 GB-month | 0.1269 × $0.023 = $0.002919                               |      $0.00 | no always-free allowance                            |          $0.00 |
| S3                  | PUT requests                               | 1,000 × 2 = 2,000                                     | 2,000 ÷ 1,000 × $0.005 = $0.01                            |      $0.01 | no always-free allowance                            |          $0.01 |
| S3                  | GET requests (cache misses)                | 1,400,000 × 10% = 140,000                             | 140,000 ÷ 1,000 × $0.0004 = $0.056                        |      $0.06 | no always-free allowance                            |          $0.06 |
| Lambda              | Requests                                   | 105,000                                               | 105,000 ÷ 1,000,000 × $0.20 = $0.021                      |      $0.02 | 105,000 is within the 1,000,000 free                |          $0.00 |
| Lambda              | Duration, arm64, 1,024 MB                  | 105,000 × 0.2 s × 1 GB = 21,000 GB-s                  | 21,000 × $0.0000133334 = $0.28                            |      $0.28 | 21,000 GB-s is within the 400,000 free              |          $0.00 |
| API Gateway         | HTTP API requests                          | 105,000, each under 512 KB                            | 105,000 ÷ 1,000,000 × $1.00 = $0.105                      |      $0.11 | no always-free allowance                            |          $0.11 |
| DynamoDB            | Write request units                        | 1,000 × 3 = 3,000                                     | 3,000 ÷ 1,000,000 × $0.625 = $0.001875                    |      $0.00 | no free on-demand requests                          |          $0.00 |
| DynamoDB            | Read request units                         | 1,000 × 6 = 6,000                                     | 6,000 ÷ 1,000,000 × $0.125 = $0.00075                     |      $0.00 | no free on-demand requests                          |          $0.00 |
| DynamoDB            | Storage                                    | 12,000 × 1 KB = 12,000 KB = 0.01144 GB                | 0.01144 × $0.25 = $0.002861                               |      $0.00 | 0.01144 GB is within the 25 GB free                 |          $0.00 |
| DynamoDB            | Point-in-time recovery                     | 0.01144 GB                                            | 0.01144 × $0.20 = $0.002289                               |      $0.00 | no free allowance                                   |          $0.00 |
| CloudWatch          | Logs ingestion                             | 105,000 × 1 KB = 105,000 KB = 0.1001 GB               | 0.1001 × $0.50 = $0.05007                                 |      $0.05 | 0.1001 GB is within the 5 GB free                   |          $0.00 |
| CloudWatch          | Logs storage (30 days kept)                | 0.1001 GB-month                                       | 0.1001 × $0.03 = $0.003004                                |      $0.00 | 0.1001 GB is within the 5 GB free                   |          $0.00 |
| CloudWatch          | Alarms                                     | 8 alarms, 15 alarm metrics                            | 15 × $0.10 = $1.50                                        |      $1.50 | (15 - 10) × $0.10 = $0.50                           |          $0.50 |
| CloudWatch          | Dashboard                                  | 1, about 28 metrics                                   | 1 × $3.00 = $3.00                                         |      $3.00 | 1 of 3 free (up to 50 metrics each)                 |          $0.00 |
| CloudWatch          | Custom metric (Publishes)                  | 1                                                     | 1 × $0.30 = $0.30                                         |      $0.30 | 1 of 10 free                                        |          $0.00 |
| SNS                 | Alarm emails                               | 50 publishes, 50 emails                               | 50 ÷ 1,000,000 × $0.50 + 50 ÷ 100,000 × $2.00 = $0.001025 |      $0.00 | within 1,000,000 publishes and 1,000 emails free    |          $0.00 |
| KMS                 | Requests                                   | 1,000 × 3 = 3,000                                     | 3,000 ÷ 10,000 × $0.03 = $0.009                           |      $0.01 | 3,000 is within the 20,000 free                     |          $0.00 |
| SSM Parameter Store | 3 standard parameters                      | standard throughput                                   | no charge                                                 |      $0.00 | no charge                                           |          $0.00 |
| AWS Budgets         | 1 cost budget, no actions                  | 1                                                     | no charge                                                 |      $0.00 | no charge                                           |          $0.00 |
| **Total**           | without a custom domain                    |                                                       |                                                           |  **$7.96** |                                                     |      **$0.76** |
| Route 53            | Hosted zone                                | 1                                                     | 1 × $0.50 = $0.50                                         |      $0.50 | no always-free allowance                            |          $0.50 |
| Route 53            | Alias queries to CloudFront                | all site lookups                                      | no charge                                                 |      $0.00 | no charge                                           |          $0.00 |
| Route 53 Domains    | .io renewal, per month                     | 1 domain                                              | $71.00 ÷ 12 = $5.917                                      |      $5.92 | same as list                                        |          $5.92 |
| **Total**           | with the custom domain                     |                                                       |                                                           | **$14.38** |                                                     |      **$7.18** |

### Large: 10,000 posts and 10,000,000 post page views a month

| Quantity                          | Arithmetic                                                                            |      Value |
| --------------------------------- | ------------------------------------------------------------------------------------- | ---------: |
| App visits                        | 10,000,000 × 10%                                                                      |  1,000,000 |
| Page and asset requests (reads)   | 10,000,000 + 1,000,000 × 4                                                            | 14,000,000 |
| API requests (Lambda invocations) | 10,000 × 5 + 1,000,000 × 1                                                            |  1,050,000 |
| CloudFront requests               | 14,000,000 + 1,050,000                                                                | 15,050,000 |
| Data out                          | 10,000,000 × 6 KB + 1,000,000 × 40 KB + 1,050,000 × 2 KB = 102,100,000 KB ÷ 1,048,576 |   97.37 GB |
| Stored posts                      | 10,000 × 12                                                                           |    120,000 |
| Deleted posts                     | 10,000 × 10%                                                                          |      1,000 |

| Service             | Line item                                  | Usage                                                     | List price arithmetic                                     |       List | Always-free arithmetic                               | With free tier |
| ------------------- | ------------------------------------------ | --------------------------------------------------------- | --------------------------------------------------------- | ---------: | ---------------------------------------------------- | -------------: |
| CloudFront          | Data transfer out                          | 97.37 GB                                                  | 97.37 × $0.085 = $8.276                                   |      $8.28 | 97.37 GB is within the 1,024 GB free                 |          $0.00 |
| CloudFront          | HTTPS requests                             | 15,050,000 requests                                       | 15,050,000 ÷ 10,000 × $0.0100 = $15.05                    |     $15.05 | (15,050,000 - 10,000,000) ÷ 10,000 × $0.0100 = $5.05 |          $5.05 |
| CloudFront          | Functions (2 per read)                     | 14,000,000 × 2 = 28,000,000 invocations                   | 28,000,000 ÷ 1,000,000 × $0.10 = $2.80                    |      $2.80 | (28,000,000 - 2,000,000) ÷ 1,000,000 × $0.10 = $2.60 |          $2.60 |
| CloudFront          | Transfer to origin (request bodies)        | 10,000 × 8 KB = 80,000 KB = 0.07629 GB                    | 0.07629 × $0.020 = $0.001526                              |      $0.00 | no free allowance                                    |          $0.00 |
| CloudFront          | Invalidations (deleted posts)              | 1,000 × 2 = 2,000 paths                                   | (2,000 - 1,000) × $0.005 = $5.00                          |      $5.00 | same as list                                         |          $5.00 |
| S3                  | Standard storage, current and old versions | (120,000 + 1,000) × 11 KB = 1,331,000 KB = 1.269 GB-month | 1.269 × $0.023 = $0.02919                                 |      $0.03 | no always-free allowance                             |          $0.03 |
| S3                  | PUT requests                               | 10,000 × 2 = 20,000                                       | 20,000 ÷ 1,000 × $0.005 = $0.10                           |      $0.10 | no always-free allowance                             |          $0.10 |
| S3                  | GET requests (cache misses)                | 14,000,000 × 10% = 1,400,000                              | 1,400,000 ÷ 1,000 × $0.0004 = $0.56                       |      $0.56 | no always-free allowance                             |          $0.56 |
| Lambda              | Requests                                   | 1,050,000                                                 | 1,050,000 ÷ 1,000,000 × $0.20 = $0.21                     |      $0.21 | (1,050,000 - 1,000,000) ÷ 1,000,000 × $0.20 = $0.01  |          $0.01 |
| Lambda              | Duration, arm64, 1,024 MB                  | 1,050,000 × 0.2 s × 1 GB = 210,000 GB-s                   | 210,000 × $0.0000133334 = $2.80                           |      $2.80 | 210,000 GB-s is within the 400,000 free              |          $0.00 |
| API Gateway         | HTTP API requests                          | 1,050,000, each under 512 KB                              | 1,050,000 ÷ 1,000,000 × $1.00 = $1.05                     |      $1.05 | no always-free allowance                             |          $1.05 |
| DynamoDB            | Write request units                        | 10,000 × 3 = 30,000                                       | 30,000 ÷ 1,000,000 × $0.625 = $0.01875                    |      $0.02 | no free on-demand requests                           |          $0.02 |
| DynamoDB            | Read request units                         | 10,000 × 6 = 60,000                                       | 60,000 ÷ 1,000,000 × $0.125 = $0.0075                     |      $0.01 | no free on-demand requests                           |          $0.01 |
| DynamoDB            | Storage                                    | 120,000 × 1 KB = 120,000 KB = 0.1144 GB                   | 0.1144 × $0.25 = $0.02861                                 |      $0.03 | 0.1144 GB is within the 25 GB free                   |          $0.00 |
| DynamoDB            | Point-in-time recovery                     | 0.1144 GB                                                 | 0.1144 × $0.20 = $0.02289                                 |      $0.02 | no free allowance                                    |          $0.02 |
| CloudWatch          | Logs ingestion                             | 1,050,000 × 1 KB = 1,050,000 KB = 1.001 GB                | 1.001 × $0.50 = $0.5007                                   |      $0.50 | 1.001 GB is within the 5 GB free                     |          $0.00 |
| CloudWatch          | Logs storage (30 days kept)                | 1.001 GB-month                                            | 1.001 × $0.03 = $0.03004                                  |      $0.03 | 1.001 GB is within the 5 GB free                     |          $0.00 |
| CloudWatch          | Alarms                                     | 8 alarms, 15 alarm metrics                                | 15 × $0.10 = $1.50                                        |      $1.50 | (15 - 10) × $0.10 = $0.50                            |          $0.50 |
| CloudWatch          | Dashboard                                  | 1, about 28 metrics                                       | 1 × $3.00 = $3.00                                         |      $3.00 | 1 of 3 free (up to 50 metrics each)                  |          $0.00 |
| CloudWatch          | Custom metric (Publishes)                  | 1                                                         | 1 × $0.30 = $0.30                                         |      $0.30 | 1 of 10 free                                         |          $0.00 |
| SNS                 | Alarm emails                               | 50 publishes, 50 emails                                   | 50 ÷ 1,000,000 × $0.50 + 50 ÷ 100,000 × $2.00 = $0.001025 |      $0.00 | within 1,000,000 publishes and 1,000 emails free     |          $0.00 |
| KMS                 | Requests                                   | 10,000 × 3 = 30,000                                       | 30,000 ÷ 10,000 × $0.03 = $0.09                           |      $0.09 | (30,000 - 20,000) ÷ 10,000 × $0.03 = $0.03           |          $0.03 |
| SSM Parameter Store | 3 standard parameters                      | standard throughput                                       | no charge                                                 |      $0.00 | no charge                                            |          $0.00 |
| AWS Budgets         | 1 cost budget, no actions                  | 1                                                         | no charge                                                 |      $0.00 | no charge                                            |          $0.00 |
| **Total**           | without a custom domain                    |                                                           |                                                           | **$41.38** |                                                      |     **$14.98** |
| Route 53            | Hosted zone                                | 1                                                         | 1 × $0.50 = $0.50                                         |      $0.50 | no always-free allowance                             |          $0.50 |
| Route 53            | Alias queries to CloudFront                | all site lookups                                          | no charge                                                 |      $0.00 | no charge                                            |          $0.00 |
| Route 53 Domains    | .io renewal, per month                     | 1 domain                                                  | $71.00 ÷ 12 = $5.917                                      |      $5.92 | same as list                                         |          $5.92 |
| **Total**           | with the custom domain                     |                                                           |                                                           | **$47.79** |                                                      |     **$21.40** |

### Grid of scenarios

Monthly total without a custom domain, shown as "with always-free tiers / list price". Same inputs as above.

| New posts a month |  100,000 views | 1,000,000 views | 10,000,000 views |
| ----------------- | -------------: | --------------: | ---------------: |
| 100               |  $0.52 / $5.12 |   $0.74 / $7.91 |   $9.66 / $35.81 |
| 1,000             |  $0.54 / $5.17 |   $0.76 / $7.96 |   $9.69 / $35.86 |
| 10,000            | $5.78 / $10.69 |  $6.00 / $13.48 |  $14.98 / $41.38 |

### Fixed costs

These do not change with traffic:

| Item                                       | List price a month | With always-free tiers |
| ------------------------------------------ | -----------------: | ---------------------: |
| 15 alarm metrics                           |              $1.50 |                  $0.50 |
| 1 dashboard                                |              $3.00 |                  $0.00 |
| 1 custom metric (Publishes)                |              $0.30 |                  $0.00 |
| SNS topic, budget, SSM parameters          |              $0.00 |                  $0.00 |
| **Monitoring total**                       |          **$4.80** |              **$0.50** |
| Route 53 hosted zone (custom domain)       |              $0.50 |                  $0.50 |
| .io renewal through Route 53 ($71.00 ÷ 12) |              $5.92 |                  $5.92 |
| **Custom domain total**                    |          **$6.42** |              **$6.42** |

So at Small, fixed monitoring is $4.80 of the $5.12 list price, and $0.50 of the $0.52 with free tiers.

### What would change the picture

- **A viral post.** Say one post gets 10,000,000 extra views in a Medium month. After the first request at each edge location they are all cache hits: no Lambda, no API Gateway, no DynamoDB, and almost no S3 GETs. The extra views add 10,000,000 requests, 57.22 GB (10,000,000 × 6 KB = 60,000,000 KB ÷ 1,048,576) and 20,000,000 function runs. At list price that is $10.00 + $4.86 + $2.00 = $16.86 more (Medium goes from $7.96 to $24.82). With the free tier it is $3.51 more ($0.76 to $4.26), because the free requests and function runs are used up while the data stays under 1 TB.
- **App visits reach Lambda.** Every app load calls `GET /api/config`, which is not cached. In Large, app visits make 1,000,000 of the 1,050,000 API requests, so they drive the Lambda, API Gateway and log lines. Caching that response at the edge would remove most of them.
- **Deleted posts.** Each deleted post invalidates 2 paths. The first 1,000 paths a month are free, so up to 500 deletes a month cost nothing; after that each path is $0.005. In Large, 1,000 deletes make 2,000 paths and $5.00, a third of the Large total with free tiers. Deleting an account with many posts adds 2 paths per post.
- **Cache misses.** We assume 10% of page and asset requests reach S3. Every deploy invalidates `/*`, which empties the edge caches. Even if every request reached S3, the Large S3 GET line would be 14,000,000 ÷ 1,000 × $0.0004 = $5.60 instead of $0.56.
- **Where readers are.** If all requests were billed at Europe rates, the requests line would be 20% higher. Data transfer costs the same in both regions.
- **Staging in the same account.** It shares every always-free allowance. Its own 15 alarm metrics would cost 15 × $0.10 = $1.50 a month, because production already uses the 10 free alarm metrics.
- **CloudFront additional metrics.** Turning them on adds up to 8 metrics, up to $2.40 a month at list price. With the Publishes metric that makes 9 custom metrics, within the 10 free ones if AWS counts them there (not verified).
- **Lambda headroom.** At 1,024 MB and 0.2 s per call, the 400,000 free GB-seconds cover 2,000,000 API requests a month (400,000 ÷ 0.2), and the 1,000,000 free requests run out first.

### Flat-rate plans compared

CloudFront cost alone (the CloudFront lines in the tables above) against the smallest plan whose allowance fits:

| Scenario                   | CloudFront requests |  Data out | CloudFront pay-as-you-go, with free tier | CloudFront list price | Plan that fits                       | Plan price |
| -------------------------- | ------------------: | --------: | ---------------------------------------: | --------------------: | ------------------------------------ | ---------: |
| Small                      |             150,500 | 0.9737 GB |                                    $0.00 |                 $0.26 | Free                                 |         $0 |
| Medium                     |           1,505,000 |  9.737 GB |                                    $0.08 |                 $2.61 | Pro (Free allows 1 million requests) |        $15 |
| Medium with the viral post |          11,505,000 |  66.96 GB |                                    $3.59 |                $19.48 | Business (Pro allows 10 million)     |       $200 |
| Large                      |          15,050,000 |  97.37 GB |                                   $12.65 |                $31.13 | Business (Pro allows 10 million)     |       $200 |

At these assumptions pay-as-you-go with the always-free tier costs less in every scenario. A plan would also cover the Route 53 hosted zone ($0.50) and give S3 storage credit (S3 storage is cents here). Whether a plan covers invalidation fees is not stated (see [Not verified](#not-verified)). What a plan buys is a ceiling: traffic above the allowance never adds charges, and AWS WAF is included. That could matter for a site that can go viral, as long as slower delivery above the allowance is acceptable.

## Measured vs assumed

- **Measured:** the prices, read from AWS pricing pages and price list files on 2026-11-29, and the counts taken from the code (CloudFront Functions per request, S3 PUTs per publish, alarm metrics, invalidation paths per delete).
- **Assumed:** every traffic, size and duration input: page views, posts, app visits, bytes per request, cache misses, Lambda duration, deletes, log bytes, cold starts and alarm emails.

To replace the assumptions with real numbers later, use only monthly totals for the whole stack, never per-post or per-user data:

1. CloudFront: the free default metrics `Requests` and `BytesDownloaded` in CloudWatch (namespace `AWS/CloudFront`, dimension `Region=Global`, in us-east-1), summed over the month. They replace `cf_requests` and `cf_gb` directly, so you do not need to split page views from app visits. `BytesUploaded` gives the transfer to origin, and `FunctionInvocations` gives the function runs.
2. Lambda `Invocations` and average `Duration`, and API Gateway `Count`: they replace `api_requests` and `lambda_seconds`.
3. DynamoDB `ConsumedWriteCapacityUnits` and `ConsumedReadCapacityUnits` summed over the month, and the table size.
4. S3 `BucketSizeBytes` and `NumberOfObjects` (daily and free; already on the dashboard), and CloudWatch Logs `IncomingBytes` for the API log group.
5. The Publishes metric for posts a month.
6. AWS Cost Explorer, grouped by service and usage type, and the monthly AWS bill, to check the model.

Keep the measured numbers private: do this outside the repo and do not add them to this document. Do not turn on CloudFront access logs or real-time logs, and do not add per-post or per-user metrics or dimensions to get these numbers. The totals above are enough.

## Not verified

- Whether CloudFront additional metrics count against the 10 free CloudWatch metrics. The CloudFront guide says they are billed at the CloudWatch metric rate and does not say.
- Whether a CloudFront flat-rate plan covers invalidation fees. The guide says a plan covers "your CloudFront distribution" and does not list invalidations.
- Whether the DynamoDB 25 GB free storage applies to on-demand tables. We applied it (see [Always-free tiers](#always-free-tiers)). At the sizes here it is worth at most $0.03 a month.
- How metrics from a log metric filter are billed. We priced Publishes as one custom metric.
- Which usage type Lambda logs are billed under (custom logs or logs from AWS services). Both are $0.50 per GB at these volumes.
- Which registrar holds longtweet.io. The $71.00 a year applies only to a renewal through Route 53.
- The Free Tier page itself does not show the July 15, 2025 date; we took it from the S3 and API Gateway pricing pages.
- Not modeled: sign-ups and sign-ins (a few DynamoDB writes each), the DynamoDB deletes and S3 delete markers of deleted posts, HTTP to HTTPS redirects, crawlers and bots, Route 53 queries that are not alias queries, deploys (CDK uploads the app files and invalidates `/*`, which is 1 path), CloudTrail, the staging stage, load test runs, AWS Support and taxes.
