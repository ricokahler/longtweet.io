# Migrating the 2020 posts

Every post on the old site lives at `longtweet.io/<id>`, and those links are
shared all over X. The migration rebuilds every one of those posts in the
new design, in the new data model, at the same URL. The words on each page
stay exactly the same.

The code is in `scripts/migration/`. It never talks to the old stack on its
own: it works from a snapshot, and the only command that reads the old
bucket is the snapshot exporter, run by hand with a narrow read-only role
(see [aws-access.md](aws-access.md)).

## What it never does

- It never writes to, deletes from or changes the old bucket (`longtweet.io`)
  or the old tables (`longtweet-posts`, `longtweet-users`, `longtweet-login`).
  It only writes to the new stack’s table and bucket, taken from the same stack outputs as the migration ledger connection. Legacy resource names and S3 access point aliases are refused.
- It never reads the legacy DynamoDB tables. The source data comes from the exported public post pages.
- It never touches CloudFront or DNS. Moving `longtweet.io` to the new stack
  is a separate, manual step that Rico does.
- It never overwrites a post, user or handle it did not write, and it never
  deletes a post. Two things keep the app and the migration apart:
  - **The post record is the claim on a post id.** The app's publish creates
    `posts/<id>` (only if absent) before it writes any blob, and so does the
    migration: it claims the record first, in state `publishing` with this
    run's write id, writes the index entry and the blobs only while the
    record carries that claim, and then commits the record (`live`). An id
    the app holds is never touched; an id the migration holds cannot be
    published over.
  - **Maintenance and the migration lock.** Enable maintenance before an
    apply, resume or rollback. The DynamoDB maintenance flag persists if
    a worker exits or its lock expires. The app reads the flag and lock
    from DynamoDB. Publish, post and account deletion answer 503 with
    `Retry-After`, and the account deletion sweep stands down. Reading,
    signing in and exporting stay open. Each writer also holds
    `locks/migration` and waits for app caches and writes in flight.
    Every write is also conditional on exactly what was read (create only if
    absent, compare-and-set on the value or the blob ETag otherwise).
  - **The lock is a fencing token.** Each lock takes the next number from
    `locks/migration-token`, in the same transaction that creates it. Every
    key-value write of a run or a rollback is one transaction with a check
    that `locks/migration` still holds exactly that run's lock (DynamoDB
    `TransactWriteItems` with a `ConditionCheck`; the memory and fs
    adapters do the same in process). So a run that was paused (stopped,
    swapped out, a laptop lid) and woke up after its lock expired and a
    successor took it writes nothing to the key-value store. Blob writes
    cannot be fenced atomically. The tool reads the fence and checks the lease immediately before each PUT and DELETE. Each post ends with a fenced commit of its record. The AWS
    SDK does not retry S3 PUTs and DELETEs (they go through a client with
    `maxAttempts` 1): a retry would skip that check and could create a
    second version. The run retries a PUT itself only after an S3 error
    that proves the PUT was refused before anything was stored, after
    looking for its own write ID and rereading the fence. A timeout or unknown outcome stops the run and leaves that write for reconciliation. A run that lost its lock stops target writes and deletes. A ledger failure also stops new target writes and leaves unresolved writes for manual review.
  - **A run never adopts a blob it did not write.** Whenever it writes a
    post at all, it writes every blob of it again, as its own version under
    its own claim, even when the bytes are unchanged. So a page another
    run left behind is never part of this run's post, and that run's
    rollback cannot take it away.
  - **Legacy site files are append-only.** The shared images under
    `legacy/` are created only if absent (If-None-Match), never replaced
    and never deleted, neither when a post is undone nor by rollback. They
    are immutable public files, so one left behind is harmless. One that
    exists with other content is reported and fails the run.
  - **The lease.** A heartbeat renews the lock every minute. Its stored
    expiry is the last heartbeat plus the 10-minute lease plus a 2-minute
    margin for clocks that disagree, and the app keeps its write routes
    closed until then (or until the lock is deleted). The run stops itself
    once half the lease (5 minutes) has passed without a successful
    heartbeat, by its monotonic clock or the wall clock, whichever moved
    more. From then on it is dead for good: no heartbeat can revive it
    (one sent later, or one whose answer comes back later, is not counted),
    and every later write and delete refuses. A crashed run's lock expires
    on its own 12 minutes after its last heartbeat.
  - **A folder target never runs beside the dev server.** The fs adapter
    assumes one process per data folder, so there is no lease to wait out:
    a run or a rollback takes the folder's own lock, `<folder>/.server.pid`,
    for as long as it has the folder open, and refuses to start while a
    live process holds it (exit 2). Holding it also keeps the dev server
    from starting meanwhile. A lock left by a process that is gone is
    replaced with a warning. Only one run or rollback writes to a folder at
    a time (`.migration/lock`). A dry run takes no lock: it reads through
    the adapter's read-only view, which never recovers, converts or writes
    anything, and it refuses (exit 2, naming the files) while a crash is
    left to recover in the folder.
- It never brings back a post its author deleted on the new stack: the
  tombstone the app leaves at `posts/<id>` is respected and reported.
- A dry run writes one Postgres run row and prints to the terminal. It leaves the target and local report directory untouched.
- It never publishes anything: no index, feed or sitemap of posts. Every
  rebuilt page carries `<meta name="robots" content="noindex, nofollow">`,
  and the run fails if one does not.

## The plan

1. **Snapshot.** Copy every object of the old bucket, exactly as stored,
   into the staging snapshot bucket (or a local folder). Read-only on the
   source.
2. **Dry run on staging.** Run the migration against the staging stack with
   `--dry-run`. It reads the snapshot and the target, records the run and prints the plan and the checks.
3. **Run on staging and check the counts.** Follow the [runbook](runbook.md#rehearsing-the-legacy-post-migration) to back up the target and apply. The count check must pass. Keep any local report private and outside git.
4. **Review by Rico.** Rico reads the report (failed posts, text
   mismatches, posts with external images, copies, handle conflicts) and
   opens a sample of rebuilt pages on staging next to the originals: his
   own post, a post without a title, a right-to-left post, a very long post,
   a post with images.
5. **Production cutover.** Steps below.
6. **Rollback** if needed. Steps below.

### Production cutover

1. Deploy the production stack. It has its own bucket and table; nothing
   points `longtweet.io` at it yet.
2. Rico stops new posts and deletions on the old site (a change to the old
   API that only Rico makes). From here on the old bucket does not change.
3. Take the final snapshot with the snapshot-copy role, then delete the
   role.
4. Dry run against production, enable maintenance, then apply. The new
   stack answers 503 to publish and delete requests while maintenance is on. The count check
   must pass. Verify the recorded backups and check the run in the private dashboard.
5. Open rebuilt pages on the production stack's own CloudFront address and
   compare them with the old pages.
6. Lift maintenance after verification and settlement. Rico points
   `longtweet.io` at the new distribution.
7. Leave the old bucket, tables and distribution untouched for as long as
   rollback should stay possible.

Run the production import before cutover. New posts or deletions after cutover make the exact source and destination count check fail. A rerun leaves tombstones and posts absent from the export in place.

### Rollback

- **Of a cutover:** point `longtweet.io` back at the old distribution, and
  Rico re-enables posting on the old API. The migration never modified the
  old stack, so it is exactly as it was.
- **Of a migration run** (on staging, or on production before cutover):

  ```sh
  npm run migrate:rollback -- --target stage:staging --run "$apply_run"
  ```

  A rollback runs under the migration lock, like a run, and its key-value
  writes are fenced the same way. Roll runs back newest first.

  Before undoing a post, rollback checks the current DynamoDB items, S3 page and content, and S3 predecessors. A newer write to any component leaves the whole post in place and fails the rollback.
  A blob version is deleted only if its `lt-write-id` is this run's own,
  with the lease and the fenced lock checked immediately before the
  DELETE. Legacy site files are never deleted.
  If a later run claimed the post again, every key of it is that run's,
  including an index entry the later run found unchanged and left with
  this run's write id. A user's record and handle are kept while any post
  still on the stack belongs to them (posts of other runs, the app's, or
  this run's posts that were kept).

  **The rollback window is 30 days.** The new stack expires old blob
  versions 30 days after they stop being current. Undoing a run that
  _replaced_ pages (a repair run) needs the exact versions it replaced.
  The run reads the key (S3 GetObject) right before each PUT and journals
  that version id; right after the PUT it lists the versions and confirms
  the one immediately below its own is exactly that version. If it is not
  (a version was removed or slipped in meanwhile), the write is marked as
  not undoable exactly. A post with such a write is never undone by the
  run either, even if a later step of it fails: deleting the write could
  expose older bytes. The run leaves it claimed as `publishing` and reports it for manual review. Before it changes anything in a post, rollback
  lists the versions of each blob the run replaced, current or not
  (delete markers are not versions), and checks that the version
  immediately below ours is still exactly that one. If any blob of the
  post fails either check, the whole post is refused, listed, and the
  command exits 3. Undoing a run that only _created_ pages has no such
  limit.

  Every write the migration makes carries a write id: a `_migration`
  field (`{ runId, writeId }`) in key-value records, and `lt-write-id`
  metadata on blobs.

  Blobs (pages, content, legacy images) live in a versioned bucket, and the
  journal records the pre-migration version and the planned SHA-256 for
  each blob. Rollback removes every version above that predecessor after
  checking that each one carries the run ID and contains the planned
  bytes. The exact predecessor becomes current again. If the run created
  the key, rollback removes it. A foreign version above the predecessor,
  even with identical bytes, keeps the whole post in place. The folder
  target also keeps each write as an immutable version.

  Before anything is written, the run checks that the bucket has versioning
  enabled and exits otherwise. A write whose response has no version id,
  or the literal version id `null` (what S3 answers while versioning is
  suspended), cannot be undone exactly, so the run stops there. Rollback
  never deletes a version `null`: a post whose journal names one is refused
  as a whole.

  On a failed condition, the tool reads the current version. It confirms
  the blob only when the run ID and body SHA-256 match the plan. A timeout
  stops the run and leaves the PUT pending in the ledger.

  Key-value records are undone only while they still carry that run's write
  id: keys the run created are deleted, keys it replaced get their previous
  value back from the ledger backup, newest first, each
  step conditional on exactly the value just read. So:

  - a key another run or the app wrote since, even with the same content,
    is kept;
  - a key deleted since stays deleted (rollback never recreates one);
  - a key the run did not change was never written or journaled, so it is
    never touched;
  - an edit that preserves a write ID also keeps the entire post and is listed for review.

  Add `--dry-run` to see the list first.

  The Postgres ledger records each write intent before the target write and its outcome afterward. Rollback reads these entries and previous DynamoDB values from Postgres. An optional local report can provide the run ID. A post with any uncertain write is listed for manual review and left alone. Rollback exits 3 when it encounters such a post.

  If the process loses its lock or the ledger becomes unavailable, it stops writing. Resume with the same apply run ID, export and target. Resume verifies pending outcomes against fenced DynamoDB markers or the S3 run ID and SHA-256. It reuses the confirmed steps. Rollback leaves any unresolved post for manual review.

## Residual risk

The tool sends one S3 PUT at a time and rereads the DynamoDB fence immediately before and after each attempt. Every PUT uses `If-None-Match: *` for a new key or `If-Match` with the ETag of the current version recorded under the fence. A 412 stops retries for that PUT. [S3 conditional writes on versioned buckets](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)

The source hash fixes the run's plan. Every PUT for a key in that run must send byte-identical content, which the tool checks against the ledger hash before sending. S3 refuses an old precondition when the current ETag differs. If both attempts land because the bytes have the same ETag, the displaced PUT can only create a byte-identical extra version of the run's planned content. Resume, verification and rollback identify those versions by run ID and SHA-256.

**Threat model.** Assume S3 commits or rejects a PUT within `T_settle = 30 minutes` of dispatch, measured from the ledger's database-clock send mark. That window far exceeds the CLI's one-minute request deadline and its retry budget, and allows for S3's own request timeout. AWS describes `RequestTimeout` as a socket inactivity error and publishes no PUT commit deadline there. Under this operating assumption, a final version listing started after `T_settle` that contains no version for the attempt means the PUT was not applied. A PUT that commits later remains a residual risk, as does the gap between the last fence check and dispatch described in [PR #44](https://github.com/ricokahler/longtweet.io/pull/44). [AWS S3 RequestTimeout](https://docs.aws.amazon.com/AmazonS3/latest/developerguide/ErrorResponses.html)

The ledger records an attempt as armed before building the request and records the send mark before the final fence check. An attempt that never reached the send mark can be cleared immediately. If the final check stops the runner before the SDK call, it records a never-dispatched receipt for that attempt. A visible version, an S3 412, a never-dispatched receipt or the final listing settles the attempt. All runs share the guard. A new apply, replay, rollback, completion or maintenance lift waits for unresolved attempts. Resume can settle its own pending attempts before taking any write step. It rereads the predecessor under the current fence before replaying with the same bytes. Settlement reads have a 60-second deadline. A read timeout releases the worker lock and preserves maintenance and the pending record.

Use `npm run migrate:maintenance -- on --target stage:staging` before changing the target. If a worker stops, resume it or run `npm run migrate:maintenance -- settle --target stage:staging` to check pending attempts without writing S3 objects. Then run `npm run migrate:maintenance -- off --target stage:staging` once verification is finished. The last command refuses while a PUT is unresolved, even after 30 minutes if the final listing has yet to run. Attempts carried over from older ledger versions without a trustworthy dispatch timestamp get a full window from the schema upgrade.

If the runner loses its fence after a PUT, it stops before committing the post. The ledger uses the runner’s fence to preserve outcomes already confirmed by a successor.

These checks also limit stale writes:

- the run stops itself once half its lease has passed without a heartbeat,
  and nothing revives it;
- automatic takeover waits for the lease and a 2-minute margin after the last heartbeat;
- run migrations from a machine that will not sleep: AWS CloudShell or a
  CI runner, not a laptop;
- every run reads back every post it migrated and checks it, so a stale
  write shows up as a failed check for investigation.

## Commands

Install once with `npm ci` at the repo root. All output goes under
`data/migration/` by default, which git ignores. Snapshots, reports and stats
contain user data or private numbers: never commit them or paste them into
issues.

### Snapshot

```sh
# Old bucket to the staging snapshot bucket (needs the LongTweetSnapshotCopy role).
# Writes s3://STAGING_SNAPSHOT_BUCKET/snapshots/<id>/.
npm run migrate:snapshot -- --bucket longtweet.io --out s3://STAGING_SNAPSHOT_BUCKET

# Old bucket to a local folder. Writes data/migration/snapshots/<id>/.
npm run migrate:snapshot -- --bucket longtweet.io --out data/migration/snapshots

# A copy of the old bucket already in staging, under a prefix.
npm run migrate:snapshot -- --bucket STAGING_COPY_BUCKET --prefix copy/ --out data/migration/snapshots
```

It lists every key (`ListObjectsV2`), downloads each object (`GetObject`)
and checks the byte count against the listing and the MD5 against the
ETag, retrying a few times. The `--out` bucket must be a plain bucket name
(not the source, not the legacy bucket, not an alias).

Every snapshot gets its own folder or prefix, `<id>`: when it was taken
plus a random suffix (`2026-11-29T17-20-00Z-3f9a1c2b`), so two exports never
share one, even in the same second, and a refresh never overwrites an
earlier snapshot. Once every object is verified, the exporter writes
`manifest.json` and then `complete.json` (the manifest's sha256). A
snapshot is only readable when both are there and agree, so a refresh that
fails, or crashes between the two, can never be mistaken for a complete
one. Interrupted? Run the same command again: it resumes that unfinished
snapshot (checking local files it already has by sha256, and finishing the
publishing step if the crash came during it). Once a snapshot is complete,
the next run starts a new one.

Snapshot layout:

```
manifest.json          {format, source, takenAt, completedAt, objectCount, totalBytes, keys}
complete.json          {format, manifestSha256}, written last
pages/<id>.html.gz     a post stored gzipped, byte for byte
pages/<id>.html        a post stored as plain HTML (some old posts are)
pages/<name>[.gz]      anything else, with '.' and '~' in the key percent-encoded
                       (main.css is pages/main%2Ecss.gz)
```

Each `keys` entry has the key, file, size, ETag, sha256, LastModified,
content type and encoding. The key-to-file mapping is one to one (no two
keys can share a file), keys that differ only by letter case get a hash in
their file name so a snapshot also works on macOS, and duplicate keys or
files are rejected before a manifest is written or read.

### Stats (private)

```sh
npm run stats -- --snapshot data/migration/snapshots/<id>
npm run stats -- --snapshot s3://STAGING_SNAPSHOT_BUCKET/snapshots/<id>/
```

Prints total posts, distinct authors, posts and active posters per month,
posts per year, the language mix and the median post length. It stays a
local tool: the output is for Rico only. Traffic is not in a snapshot; total
traffic and cost come from the metrics in policy 1 of
[aws-access.md](aws-access.md).

### Migrate

See the [runbook](runbook.md#rehearsing-the-legacy-post-migration) for staging and production commands, backup requirements, verification and rollback. Use `--report-dir` with apply to save a local copy of the report and write entries. The Postgres ledger is authoritative. `--batch-size` bounds import work. `--concurrency` controls read-only dry-run checks. `--site-url` and `--site-name` control the rebuilt page metadata.

A `stage:` target reads the table, bucket, cluster and migration secret from the same stack outputs. A `config:` file selects the stack with `{"stage":"staging","region":"us-east-1"}`. The region is optional. `folder:` supports read-only planning with `MIGRATION_CLUSTER_ARN` and `MIGRATION_SECRET_ARN`. AWS apply checks both backup timestamps against the verified export and the original apply start recorded from the database clock.

The operator needs these permissions on the destination stage.

- `cloudformation:DescribeStacks` on its stack when using a stage target.
- `rds-data:ExecuteStatement` on its owner cluster and `secretsmanager:GetSecretValue` on its migration credential.
- `dynamodb:GetItem` and `Query` on the table. Apply and rollback also need `PutItem`, `UpdateItem`, `DeleteItem` and `ConditionCheckItem` for fenced writes.
- `s3:ListBucket`, `GetBucketVersioning` and `ListBucketVersions` on the site bucket. Use `s3:GetObject` and `GetObjectVersion` for the required objects. Apply and rollback need `s3:PutObject` and `DeleteObjectVersion` on the affected prefixes.
- `dynamodb:DescribeBackup` and `rds:DescribeDBClusterSnapshots` to verify the backup identifiers supplied to apply.

The tool checks bucket versioning and can read back post records and pages. A post is skipped when its current record and page match a confirmed import of the same source hash. Apply checks the source count against ledger successes plus skips, live DynamoDB posts and current S3 post pages. Exit 0 means all checks passed. Exit 1 means a migration check failed. Exit 2 means the command stopped or failed preflight. Exit 64 indicates bad arguments. Rollback exits 3 if it found uncertain or conflicting writes it had to leave for review.

## How a post maps to the new model

From each page: the id is the S3 key (the URL), the author's X user id comes
from `data-user`, the handle from the byline, the title from the visible
`h1` (a page without one stays untitled, whatever its `<title>` says), the
date from the metadata block at the top of the page, and the body is the
`<article>` exactly as markdown-it rendered it in 2020.

| New record                 | From the old page                                                                                                                                                                                                                        |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `posts/<id>`               | `PostRecord` with `provider: 'x'`, `authorId: x-<X user id>`, the byline handle, the title (empty when there was none), the date, `lang` detected from the text with `langSource: 'detected'`, `uiLocale: 'en'`, `source: 'legacy-2020'` |
| `content/<id>.json`        | `bodyHtml`: the old article HTML, sanitized again with a strict allowlist; `markdown`: a Markdown conversion of it, for export and future edits                                                                                          |
| `posts/<id>` page blob     | rendered by the app's own `publishPost`, the same way a new post is                                                                                                                                                                      |
| `user-posts/x-<X id>/<id>` | the index entry, written by `publishPost`                                                                                                                                                                                                |
| `users/x-<X id>`           | one per author: handle from their newest post, `createdAt` from their first                                                                                                                                                              |
| `handles/x:<handle>`       | points at the user; when two authors' newest posts use the same handle (X handles get recycled), the one who used it last gets it                                                                                                        |
| `legacy/<name>`            | root-level site images that old posts embed (Rico's own post uses three), served by the new routing at their old paths                                                                                                                   |

Details:

- The allowlist is exactly what markdown-it could produce (paragraphs,
  headings, lists, quotes, code, emphasis, strikethrough, links, images,
  tables, line breaks). Any other tag is dropped and its text kept.
- Images on the old site stay inline. Every other image becomes a link
  labelled with its alt text, exactly like images in new posts, so a post
  page never loads anything from another site. The report lists every post
  this affects.
- Links get the same `rel` as links in new posts.
- The language is detected from the text. When detection is unsure (short
  posts, and Hebrew, which the detector does not know), the first strong
  character decides the direction: such a post gets `und-Hebr`, `und-Arab`
  and so on, and renders right to left.
- A user record that already exists on the new stack (the author signed in
  before the migration ran) is kept as it is.
- Two URLs can hold the same post (one old post was copied to a second
  key). Both URLs keep working; the report lists such copies.

## The checks

Every run prints these and saves them in `report.json`; any failure makes
the run exit 1.

- The manifest lists `objectCount` keys, and every one was read with the
  right size and sha256 (a missing page fails here).
- Every object is classified: post, malformed post, single-page app shell,
  site file, folder marker or nested key. Nothing is dropped silently.
- Posts in = written + skipped + deleted on the new stack + failed, with a
  reason for every failure.
- Every post's exact URL, `/<id>`, goes to that post through the new
  router's own code (an id like `privacy` would reach the privacy page, so
  it fails).
- Every inline image resolves through the new router to a file the target
  has.
- Every migrated post (written or unchanged) is read back from the target:
  the record and the page must be the ones rebuilt, and the page must carry
  robots noindex, nofollow.
- No post failed or is missing from the target. There is no way to accept
  failures: a failed post fails the run.
- The target and the snapshot hold the same migrated posts (none missing,
  none stale).
- Every migrated author has a user.
- The legacy site files were written.

The report also gives distinct authors, the earliest and latest post dates,
and lists for Rico's review.

**Title and text fidelity.** For every post, the visible title (or its
absence) must be the same on both pages, and the visible text of the old
article and of the article on the rebuilt page must be identical after
whitespace is collapsed. One rule decides what an image reads as, on both
sides: its alt text, or with none, its URL for an external image (which
becomes a link with that label) and nothing for a site or data: image. A
post that fails is not written and is listed with the first difference. Separately, the Markdown is rendered
again with the new app's renderer and compared the same way; a difference
there is listed but does not block the post, because the page uses the
stored HTML.
