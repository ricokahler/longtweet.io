# AWS access for the migration

Two IAM policies, both in the production account. `ACCOUNT_ID` and
`STAGING_SNAPSHOT_BUCKET` are placeholders to fill in.

Neither policy can change anything in production. The migration tooling in
this repo never calls AWS on its own: every command that touches AWS is run
by hand, with credentials for one of these identities.

## Policy 1: LongTweetProductionStatsRead

Attach to a read-only identity in the production account. Its only purpose
is the numbers for Rico's private stats: total traffic, cost and table item
counts.

It cannot read any post, user record, log line or secret. The explicit Deny
keeps that true even if broader permissions are attached to the same
identity by mistake, because in IAM an explicit Deny always wins.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ReadTrafficMetrics",
      "Effect": "Allow",
      "Action": [
        "cloudwatch:GetMetricData",
        "cloudwatch:GetMetricStatistics",
        "cloudwatch:ListMetrics"
      ],
      "Resource": "*"
    },
    {
      "Sid": "ReadCloudFrontSetup",
      "Effect": "Allow",
      "Action": ["cloudfront:ListDistributions", "cloudfront:GetDistribution"],
      "Resource": "*"
    },
    {
      "Sid": "ReadCost",
      "Effect": "Allow",
      "Action": ["ce:GetCostAndUsage", "ce:GetCostForecast", "ce:GetDimensionValues"],
      "Resource": "*"
    },
    {
      "Sid": "ReadTableCountsOnly",
      "Effect": "Allow",
      "Action": "dynamodb:DescribeTable",
      "Resource": [
        "arn:aws:dynamodb:us-east-1:ACCOUNT_ID:table/longtweet-posts",
        "arn:aws:dynamodb:us-east-1:ACCOUNT_ID:table/longtweet-users",
        "arn:aws:dynamodb:us-east-1:ACCOUNT_ID:table/longtweet-login"
      ]
    },
    {
      "Sid": "NeverReadDataLogsOrSecrets",
      "Effect": "Deny",
      "Action": [
        "s3:GetObject",
        "s3:ListBucket",
        "dynamodb:GetItem",
        "dynamodb:BatchGetItem",
        "dynamodb:Query",
        "dynamodb:Scan",
        "dynamodb:ExportTableToPointInTime",
        "logs:GetLogEvents",
        "logs:FilterLogEvents",
        "logs:StartQuery",
        "lambda:GetFunction",
        "lambda:GetFunctionConfiguration",
        "lambda:ListFunctions",
        "ssm:GetParameter",
        "ssm:GetParameters",
        "ssm:GetParametersByPath",
        "secretsmanager:GetSecretValue"
      ],
      "Resource": "*"
    }
  ]
}
```

What each part is for:

- **ReadTrafficMetrics**: request and byte counts from CloudWatch. CloudFront
  metrics live in us-east-1 with the dimension `Region=Global`. The S3 object
  count comes from the `AWS/S3` `NumberOfObjects` metric, so the bucket never
  has to be listed.
- **ReadCloudFrontSetup**: finds the distribution id to query metrics for.
- **ReadCost**: monthly cost and forecast. Cost Explorer must be enabled in
  the account, and each Cost Explorer API call costs $0.01.
- **ReadTableCountsOnly**: `DescribeTable` returns a table's approximate item
  count. DynamoDB refreshes that number about every six hours, so it can lag.
  `DescribeTable` returns table metadata only, never items.
- **NeverReadDataLogsOrSecrets**: no object reads or bucket listing, no item
  reads, queries, scans or exports, no logs, no Lambda code or environment
  (which hold secrets), no parameters or secrets.

## Policy 2: LongTweetSnapshotCopy

Attach to a temporary role in the production account, with one-hour
sessions, used once to copy the legacy bucket into a snapshot bucket in the
staging account. Delete the role after the copy.

Why this is the narrowest path: every post page is already public at
`longtweet.io/<id>`, and each page carries the author's X user id, handle,
title, date and text. So the migration needs no database reads at all. The
only new thing this role exposes is the list of post ids. The X tokens in
`longtweet-users` never leave DynamoDB, because this role cannot read
DynamoDB.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListPostKeys",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::longtweet.io"
    },
    {
      "Sid": "ReadPostPages",
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::longtweet.io/*"
    },
    {
      "Sid": "WriteSnapshotToStaging",
      "Effect": "Allow",
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::STAGING_SNAPSHOT_BUCKET/snapshots/*"
    },
    {
      "Sid": "NoWritesToProduction",
      "Effect": "Deny",
      "Action": ["s3:PutObject", "s3:DeleteObject", "s3:PutBucketPolicy"],
      "Resource": ["arn:aws:s3:::longtweet.io", "arn:aws:s3:::longtweet.io/*"]
    },
    {
      "Sid": "NoDatabaseOrSecrets",
      "Effect": "Deny",
      "Action": [
        "dynamodb:*",
        "ssm:GetParameter*",
        "secretsmanager:*",
        "lambda:GetFunction*",
        "lambda:ListFunctions"
      ],
      "Resource": "*"
    }
  ]
}
```

What each part is for:

- **ListPostKeys** and **ReadPostPages**: exactly the two calls the exporter
  makes (`ListObjectsV2` and `GetObject`). The exporter's code builds no
  other command for the source bucket, and its tests check that.
- **WriteSnapshotToStaging**: the exporter writes
  `snapshots/<id>/pages/...`, `snapshots/<id>/manifest.json` and `snapshots/<id>/complete.json`
  into the staging bucket, and nothing else.
- **NoWritesToProduction**: even with a mistake elsewhere, the role cannot
  write, delete or change the policy of the production bucket.
- **NoDatabaseOrSecrets**: no DynamoDB at all, and no secrets or Lambda
  configuration.

The staging bucket also needs a bucket policy that lets this role put
objects under `snapshots/`, because the role lives in another account. For
example (`PRODUCTION_ACCOUNT_ID` is the production account, and the role
name is whatever the temporary role is called):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "SnapshotCopyFromProduction",
      "Effect": "Allow",
      "Principal": {
        "AWS": "arn:aws:iam::PRODUCTION_ACCOUNT_ID:role/LongTweetSnapshotCopy"
      },
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::STAGING_SNAPSHOT_BUCKET/snapshots/*"
    }
  ]
}
```

The command run with this role:

```sh
npm run migrate:snapshot -- --bucket longtweet.io --out s3://STAGING_SNAPSHOT_BUCKET
```

The role cannot read the staging bucket back, so the exporter keeps its
progress in a local journal (`data/migration/STAGING_SNAPSHOT_BUCKET.progress.jsonl`)
and resumes from it if the copy is interrupted.
