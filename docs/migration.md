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
  It only writes to the new stack's table and bucket, by exact name from
  that stack's outputs (or an explicit config file); ARNs, access point
  aliases and the legacy names are refused.
- It never reads DynamoDB. `longtweet-users` holds X OAuth tokens and is
  never read. Everything the migration needs is in the public post pages.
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
  - **The migration lock.** A run or a rollback holds the key
    `locks/migration` from before its first write until it ends. While it
    exists, the app's write routes (publish, delete a post, delete an
    account) answer 503 with `Retry-After`, and the scheduled account
    deletion sweep stands down and leaves its jobs for later; reading,
    signing in and exporting stay open. The run waits after taking the lock until every app
    instance has seen it and writes in flight have finished.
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
    cannot be fenced: the lease is checked immediately before every PUT
    and every DELETE (for a DELETE, again after the fenced lock is read
    back), and each post ends with a fenced commit of its record. The AWS
    SDK does not retry S3 PUTs and DELETEs (they go through a client with
    `maxAttempts` 1): a retry would skip that check and could create a
    second version. The run retries a PUT itself only after an S3 error
    that proves the PUT was refused before anything was stored, after
    looking for its own write id and checking the lease again; after any
    other failure it never sends it again (see "When a run stops" below). A run that lost its lock writes
    and deletes nothing more. If it stops for another reason (the journal
    fails) before a post's commit, it deletes the blob versions it just
    wrote, by version id.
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
- A dry run writes nothing anywhere: not to the target (not even a lock
  file), not even a local report. It prints to the terminal.
- It never publishes anything: no index, feed or sitemap of posts. Every
  rebuilt page carries `<meta name="robots" content="noindex, nofollow">`,
  and the run fails if one does not.

## The plan

1. **Snapshot.** Copy every object of the old bucket, exactly as stored,
   into the staging snapshot bucket (or a local folder). Read-only on the
   source.
2. **Dry run on staging.** Run the migration against the staging stack with
   `--dry-run`. It reads the snapshot and the target, writes nothing, and
   prints the plan and the checks.
3. **Run on staging and check the counts.** Run it for real. The count
   check must pass (see below). Save the run manifest and the report; they
   stay private, outside git.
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
4. Dry run against production, then the real run. The real run holds the
   migration lock for its whole length, so nothing can be published or
   deleted on the new stack while it writes (the new stack answers 503 to
   those requests; nobody is using it yet at this point). The count check
   must pass. Keep `run-manifest.json` and `report.json` privately.
5. Open rebuilt pages on the production stack's own CloudFront address and
   compare them with the old pages.
6. Rico points `longtweet.io` at the new distribution.
7. Leave the old bucket, tables and distribution untouched for as long as
   rollback should stay possible.

After cutover, do not run the migration against production again: authors
can delete their posts on the new stack, and a rerun from an old snapshot
would bring a deleted post back. (A rerun never removes posts; it reports
migrated posts the snapshot no longer has, and that check fails.)

### Rollback

- **Of a cutover:** point `longtweet.io` back at the old distribution, and
  Rico re-enables posting on the old API. The migration never modified the
  old stack, so it is exactly as it was.
- **Of a migration run** (on staging, or on production before cutover):

  ```sh
  npm run migrate:rollback -- --manifest data/migration/runs/<run id>/run-manifest.json
  ```

  A rollback runs under the migration lock, like a run, and its key-value
  writes are fenced the same way. Roll runs back newest first.

  **A post is undone as a whole, or not at all.** Its record, index entry,
  content and page all follow the record: they are undone only while the
  record still carries one of this run's write ids (or the post is gone).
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
  expose older bytes. It stays claimed as `publishing`, is reported, and
  the next run writes it again. Before it changes anything in a post, rollback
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
  journal records the version id of every blob the run wrote. Rollback, and
  the undo of a half-written post during a run, delete exactly that
  version. The previous version becomes current again (or the key is gone,
  if the run created it), and a later write by anyone else, even with the
  same bytes, is its own version and stays current. A post's blobs follow
  its record: they are only removed while the record still carries this
  run's claim, so a post that a later run or the app has taken keeps its
  page. The folder target keeps blobs the same way: each write is an
  immutable version, with a pointer to the current one.

  Before anything is written, the run checks that the bucket has versioning
  enabled and exits otherwise. A write whose response has no version id,
  or the literal version id `null` (what S3 answers while versioning is
  suspended), cannot be undone exactly, so the run stops there. Rollback
  never deletes a version `null`: a post whose journal names one is refused
  as a whole.

  A conditional write can fail, or time out, after it really landed (an SDK
  retry of a successful PUT gets "precondition failed"). So on any failed
  condition or error, the run looks for its own write id in the target (for
  blobs, in every version of the key) before deciding; if it is there, the
  write is journaled as applied with its version id. Rollback does the same
  search for writes that have no journaled outcome, so one that landed is
  found even under a later write.

  Key-value records are undone only while they still carry that run's write
  id: keys the run created are deleted, keys it replaced get their previous
  value back (saved in the run folder's `backups/`), newest first, each
  step conditional on exactly the value just read. So:

  - a key another run or the app wrote since, even with the same content,
    is kept;
  - a key deleted since stays deleted (rollback never recreates one);
  - a key the run did not change was never written or journaled, so it is
    never touched;
  - a key that still has the run's write id but different content (the app
    edited it and kept the field) is kept and listed, unless you add
    `--include-changed`.

  Add `--dry-run` to see the list first.

  Every write is journaled in `written.jsonl` (and synced to disk) before it
  is made, with its outcome after. A blob replacement is journaled as
  uncertain before it is sent, and only an outcome that confirms the
  version it replaced clears that. Rollback refuses a post with an
  uncertain replacement, or with any write that has no outcome in the
  journal (a blob create included: a version not listed yet is no proof
  that the PUT did not land). That second check uses the journal alone,
  before anything is read or listed, so no error elsewhere can hide it.
  Both exit 3, and the next run writes that post again.
  If a run crashed before it saved `run-manifest.json`, pass
  `written.jsonl` instead: a write whose outcome was never recorded is
  resolved from the write id in the target (undone only if it happened and
  is still this run's).

  When a run stops:

  - **The migration lock is lost** (it expired, or a successor took it):
    the run writes and deletes nothing more, not even its own blob versions.
    Posts it had not committed stay claimed as `publishing`, with the blob
    versions it wrote; the next run writes every blob of such a post again
    as its own version and commits it, and a rollback of the stopped run
    undoes what it wrote.
  - **The journal cannot be written** (the lock still held): the run stops
    at once, and deletes, by version id and after a lease check, the blob
    versions of posts it had not committed, unless a post has an uncertain
    write (below), which it leaves claimed as `publishing`.
  - **A PUT fails without proof that it was refused**: a lost connection,
    a timeout, or any S3 error other than the ones S3 returns before it
    stores anything (`AccessDenied`, `SignatureDoesNotMatch`,
    `InvalidArgument`, `EntityTooLarge`, `PreconditionFailed` and the
    like; `RequestTimeout`, `InternalError`, `ServiceUnavailable` and
    `SlowDown` are not among them). It may have landed, or still land, so
    it is never sent again. The post is not undone, stays claimed as
    `publishing`, and is reported; a later run reconciles it. A PUT refused
    with one of those errors is sent again, up to 3 times, each after a
    search for its write id and a lease check.
  - **A key-value write fails without a refusal** (a timeout, a lost
    connection, an internal error; a post's final commit among them): it
    may have landed, or still land, even if a read right after does not
    show it. Only a refusal from DynamoDB (a failed condition, a cancelled
    transaction, a validation error) proves it will not. Otherwise nothing
    of the post is undone (its blobs stay, even under a record that may now
    be live), and it is reported; the next run reads the record and either
    finds the post done or writes it again.

## Residual risk

S3 writes cannot be fenced by DynamoDB. A run checks its lease immediately
before every S3 request, but a process that is suspended for more than half
the lease between that check and the request (a laptop lid closed at that
very moment, a VM paused) could still land one stale write after a
successor took over. What keeps that unlikely and repairable:

- the run stops itself once half its lease has passed without a heartbeat,
  and nothing revives it;
- a successor can only take the lock once the lease and a 2-minute margin
  have passed since the last heartbeat;
- run migrations from a machine that will not sleep: AWS CloudShell or a
  CI runner, not a laptop;
- every run reads back every post it migrated and checks it, so a stale
  write shows up as a failed check, and a rerun repairs it.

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

```sh
# Plan only: reads the snapshot and the target, prints, writes nothing anywhere.
npm run migrate -- --snapshot s3://STAGING_SNAPSHOT_BUCKET/snapshots/<id>/ \
  --target stage:staging --dry-run

# The real run. The table and bucket come from the LongTweet-staging stack outputs.
npm run migrate -- --snapshot s3://STAGING_SNAPSHOT_BUCKET/snapshots/<id>/ \
  --target stage:staging

# The same, with the two names given explicitly in a JSON file:
#   {"table": "<new stack table>", "bucket": "<new stack site bucket>", "region": "us-east-1"}
npm run migrate -- --snapshot <snapshot> --target config:target.json

# Try it on a laptop, into a local copy of the new stack (the dev server's data folder).
# Stop the dev server first: the run refuses a folder the server is running on.
npm run migrate -- --snapshot data/migration/snapshots/<id> --target folder:data
```

Other flags: `--report-dir` picks a new, empty folder for the journal, run manifest and
report (not allowed with `--dry-run`), `--batch-size` sets how many posts
are rebuilt and written at a time (memory stays bounded; default 50),
`--site-url` and `--site-name` set what the pages show (default
`https://longtweet.io` and `Long Tweet`).

The credentials for a `stage:` or `config:` target are the new stack's, not
production's old account resources: the run reads the stack outputs and
writes the table and the site bucket (`posts/`, `content/` and `legacy/`).
On the new stack only, the identity that runs it needs:

- `cloudformation:DescribeStacks` on the `LongTweet-<stage>` stack;
- `dynamodb:GetItem`, `PutItem`, `UpdateItem`, `DeleteItem`,
  `ConditionCheckItem` (the fence in every write's transaction) and `Query`
  on the table;
- on the site bucket itself: `s3:ListBucket` (without it S3 answers 403
  instead of 404 for a key that does not exist yet, and the first read of
  every new post would fail), `s3:GetBucketVersioning` (the check before
  the first write) and `s3:ListBucketVersions` (to find its own writes and
  the versions before them);
- on the bucket's objects: `s3:GetObject`, `s3:GetObjectVersion` (to read
  the write id of an older version), `s3:PutObject`, and
  `s3:DeleteObjectVersion` for rollback and for undoing a half-written
  post. The app's own role does not have that last one, on purpose.

A dry run needs only the read permissions in that list.

Before the first write, and in a dry run too, the command checks the
target: the bucket must have versioning enabled (the stack turns it on), a
missing key must read as "not found" rather than "denied", and versions
must be listable. If any of that fails it says which permission or setting
is missing and exits without writing anything.

A run is idempotent. Each key is compared by content (ignoring the write
id) with what the target holds and is not written or journaled when it
already matches; a second run with the same snapshot writes nothing. There
is no flag to rewrite unchanged keys.

Exit codes: 0 when every check passed, 1 when a check failed, 2 when the
run stopped (the target failed its check, the lock is held by another run,
the journal or the lock was lost, or it crashed), 64 for bad arguments.
Rollback exits 3 when it kept keys that changed after the run or refused a
post that cannot be undone exactly (a version it replaced has expired or
was not confirmed right after the write, or a `null` version id). It exits 2 when its lock is lost; run it again.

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
