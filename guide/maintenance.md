# Looking after a backup

Four commands keep a repository healthy over the years: **`verify`** checks your backups are
still restorable, **`forget`** removes a snapshot you no longer want, **`delete`** removes a
file or folder you no longer want from *every* backup, and **`cleanup`** reclaims the
storage that frees up. Alongside them sits the thing that makes all of it safe to get wrong
— **bucket versioning** — and underneath them two plumbing commands,
[`hashes` and `upload`](#the-building-blocks-hashes-and-upload).

You can ignore this page for a long time. Backups just accumulate, and that's fine. Come back
when you want to know they're sound, or when the bill starts to matter.

## Is my backup still good? (`verify`)

```console
> s3cab verify my-backups
Contacting the cloud…
my-backups: 3 sets, 8,462 objects checked — all verified ✓
```

`verify` reads every snapshot in the repository and confirms that each file it references is
actually stored, at the size recorded for it. It answers the only question that matters of a
backup you haven't needed yet: **if I asked for this back, would I get it?**

It's cheap and safe to run often:

- **No downloads.** It compares listings, so there's no egress and no bill to speak of — it
  never fetches your file contents.
- **Read-only.** It never writes to the bucket, and needs only list + read permission.
  Permission to read the bucket's versioning setting (`s3:GetBucketVersioning` on AWS) adds
  the versioning check below; without it, that line says it couldn't check.
- **Scriptable.** It exits non-zero if any set has findings, if the bucket's
  [versioning](#versioning-why-any-of-this-is-safe) has been switched off — or if there was
  nothing to check: a bucket with no set at all (`nothing to verify ✗`, most likely the wrong
  bucket name), or a set with no snapshots. So `s3cab verify my-backups || alert` is the
  whole cron job. A set you've set up but not yet backed up counts as "no snapshots" until
  its first backup.

The operand is the **bucket**, not a set — one repository checked per run — because the cost
is one listing of the whole store either way. Findings are still reported per set:

```console windows
> s3cab verify my-backups
Contacting the cloud…
my-backups: 3 sets, 8,462 objects checked — 1 set with findings ✗

  photos   2 files with problems
    C:\Users\me\Photos\beach.jpg    missing      (in snapshots 20251110T2104, 20251111T0830, 20260612T0915)
    C:\Users\me\Photos\report.pdf   wrong size   (recorded 1,250,000 bytes, stored 0)
```

```console posix
> s3cab verify my-backups
Contacting the cloud…
my-backups: 3 sets, 8,462 objects checked — 1 set with findings ✗

  photos   2 files with problems
    /home/me/Photos/beach.jpg    missing      (in snapshots 20251110T2104, 20251111T0830, 20260612T0915)
    /home/me/Photos/report.pdf   wrong size   (recorded 1,250,000 bytes, stored 0)
```

The findings on a file:

| Finding        | Meaning                                                                     |
| -------------- | --------------------------------------------------------------------------- |
| **missing**    | a snapshot references content that isn't in the store — that file won't restore |
| **wrong size** | the content is stored, but not at the size recorded for it — it's damaged    |
| **archived**   | the content is stored, but a lifecycle rule moved it to an archive storage class (`GLACIER`, `DEEP_ARCHIVE`) that a restore can't read; the finding stays until it's moved back to an instant-access class — a temporary restored copy doesn't clear it |

Two more are about a set's snapshots rather than its files. One reports a snapshot that
**couldn't be read** at all. That one matters beyond the set it names: if s3cab can't read a
snapshot, it doesn't know what that snapshot referenced — which is why `cleanup` refuses to
run at all until it's resolved (see below). The other, **no snapshots**, reports a set that is
in the bucket with no snapshots at all — set up and never backed up, or every snapshot gone —
so there is nothing to restore from and nothing to verify. `cleanup` won't delete anything
while a set reads that way either. A set you retired on purpose never does: forgetting its
last snapshot takes it out of the bucket ([below](#removing-snapshots-forget)).

`verify` also asks the bucket whether [versioning](#versioning-why-any-of-this-is-safe) is
on, and says nothing when it is. The rest of the time it adds a `versioning` line under the
headline:

- **suspended** — versioning was on and has been switched off. This is a finding: `forget`,
  `delete` and `cleanup` can't be undone until it's back on, and nothing else will tell you.
  When every set is clean the headline reads `versioning suspended ✗`.
- **off** — versioning has never been on for this bucket. A note, not a finding.
- **couldn't check** — the bucket refused to say, with its reason in parentheses. A note,
  not a finding:
  - `NotImplemented` usually means a provider that doesn't offer versioning.
  - `AccessDenied` means your credentials lack `s3:GetBucketVersioning`. For an identity
    `s3cab aws` set up before s3cab needed it, run `s3cab aws <bucket>` again and redeploy
    the identity stack it writes. For any other (an SSO permission set, a provider's key),
    add the permission to its policy yourself.

A note leaves the exit code alone, since a state that won't change shouldn't ring the alarm on
every run.

Findings are rare and mean something genuinely went wrong — a bucket edited by another tool,
a lifecycle rule that expired live objects, or storage damage. Versioning is what gets you out
of it: the previous version of the object is usually still there.

One absence is *not* a finding: files you removed with `delete` (below). Those are reported
separately, with the date they were deleted, and don't affect the exit code — a decision you
made on purpose shouldn't ring the alarm forever:

```console
> s3cab verify my-backups
Contacting the cloud…
my-backups: 3 sets, 8,165 objects checked — all verified ✓

  photos   312 files deleted from backups (s3cab delete — deleted 2026-07-19; expected, not damage)
```

## Removing snapshots (`forget`)

A snapshot is a point in time. When you don't want to keep one any more:

```console windows
> s3cab forget --set photos 20260501T0800
Contacting the cloud…
Unrestorable preview — what you could no longer restore once these are gone:

  snapshot            files   size
  20260501T0800          18  2.6GB
                      ────────────
  total unrestorable     18  2.6GB

Full list:
  C:\Users\me\.s3cab\forget-unrestorable-preview.txt
Forget snapshot '20260501T0800' from set 'photos' (bucket my-backups)? This cannot be undone. [y/N] y
Forgetting removes snapshots, not the objects they point at; reclaim unreferenced ones with:
  s3cab cleanup my-backups
Record of this removal:
  C:\Users\me\.s3cab\sets\photos\forget-unrestorable-20260612T141502.txt
Snapshot '20260501T0800' forgotten from set 'photos'.
```

```console posix
> s3cab forget --set photos 20260501T0800
Contacting the cloud…
Unrestorable preview — what you could no longer restore once these are gone:

  snapshot            files   size
  20260501T0800          18  2.6GB
                      ────────────
  total unrestorable     18  2.6GB

Full list:
  /home/me/.s3cab/forget-unrestorable-preview.txt
Forget snapshot '20260501T0800' from set 'photos' (bucket my-backups)? This cannot be undone. [y/N] y
Forgetting removes snapshots, not the objects they point at; reclaim unreferenced ones with:
  s3cab cleanup my-backups
Record of this removal:
  /home/me/.s3cab/sets/photos/forget-unrestorable-20260612T141502.txt
Snapshot '20260501T0800' forgotten from set 'photos'.
```

Before it asks, `forget` works out **what you'd be the last to hold** — files that, once
these snapshots are gone, no surviving snapshot anywhere in the bucket holds, so `restore`
could never produce them again. That's what **unrestorable** means here. The counts go on
screen and the full list of files goes in a file, always, whose path is the last line before
the question. It's written first, so answering **no** still leaves you the list to read — fix
your selection and run again without waiting for the check twice.

Careful with what that list is, though: it's what you could no longer *restore* — and so
what becomes **reclaimable** — not what's about to be deleted. `forget` removes snapshots and nothing else, so every file on it stays
stored — and stays on your bill — until a `cleanup`.

Name as many as you like in one run — it's one question, not one per snapshot, and the
preview covers the whole selection:

```console windows
> s3cab forget --set photos 20260501T0800 20260508T0800 20260515T0800
Contacting the cloud…
Unrestorable preview — what you could no longer restore once these are gone:

  snapshot                   files     size
  20260501T0800                 18    2.6GB
  20260508T0800                  7  940.0MB
  20260515T0800                  0       0B
  shared across 3 snapshots     23    3.1GB
                             ──────────────
  total unrestorable            48    6.6GB

Full list:
  C:\Users\me\.s3cab\forget-unrestorable-preview.txt
Forget 3 snapshots ('20260501T0800', '20260508T0800', '20260515T0800') from set 'photos' (bucket my-backups)? This cannot be undone. [y/N] y
Forgetting removes snapshots, not the objects they point at; reclaim unreferenced ones with:
  s3cab cleanup my-backups
Record of this removal:
  C:\Users\me\.s3cab\sets\photos\forget-unrestorable-20260612T141807.txt
3 snapshots forgotten from set 'photos'.
```

```console posix
> s3cab forget --set photos 20260501T0800 20260508T0800 20260515T0800
Contacting the cloud…
Unrestorable preview — what you could no longer restore once these are gone:

  snapshot                   files     size
  20260501T0800                 18    2.6GB
  20260508T0800                  7  940.0MB
  20260515T0800                  0       0B
  shared across 3 snapshots     23    3.1GB
                             ──────────────
  total unrestorable            48    6.6GB

Full list:
  /home/me/.s3cab/forget-unrestorable-preview.txt
Forget 3 snapshots ('20260501T0800', '20260508T0800', '20260515T0800') from set 'photos' (bucket my-backups)? This cannot be undone. [y/N] y
Forgetting removes snapshots, not the objects they point at; reclaim unreferenced ones with:
  s3cab cleanup my-backups
Record of this removal:
  /home/me/.s3cab/sets/photos/forget-unrestorable-20260612T141807.txt
3 snapshots forgotten from set 'photos'.
```

The **shared** line is content that more than one of the snapshots you named holds, and
nothing else does — it's only lost because they're all going together. Forget any one of
them alone and it stays referenced. That's why the check looks at the whole list at once
rather than one snapshot at a time.

Two things worth knowing about the numbers. They're **bucket-wide**: if another backup set
stores the same file, it isn't counted, because forgetting this snapshot still leaves it
restorable from there. And **files and sizes don't scale together** — s3cab stores one copy
of identical content however many files point at it, so a thousand lost copies of one file
free the space of one.

Working the list out means reading every snapshot in the bucket, which takes a moment on a
large repository. That's the reason to name several snapshots in one run: it's one read for
the batch, not one per snapshot. If you don't want it — you know what you're deleting, or
you're in a script (where it's required: there's no terminal to answer the prompt) —
**`--force`** skips the check and the confirmation together:

```console
> s3cab forget --set photos 20260501T0800 --force
```

### The two files it leaves behind

The preview above is `~/.s3cab/forget-unrestorable-preview.txt`, and it's replaced every time
you run a check — it's there to help you answer the question in front of you, and it's of no
use once you have.

Once you say **yes**, though, s3cab also keeps a permanent copy in the set's own folder:

```
~/.s3cab/sets/photos/forget-unrestorable-20260612T141807.txt
```

That one is a record of what you forgot and what it cost you, and it isn't overwritten or
tidied up — it's there for the day you wonder where a file went. They're small text files;
delete them yourself whenever you like. A `--force` run keeps a record too, saying plainly
that the check was skipped, so a bypass never leaves a silent gap.

Forgetting **every snapshot a set has retires the set**: it leaves the bucket too, so
`verify` stops reporting it and its name is free again. The prompt says so before you answer.
Backing it up again later starts with `s3cab takeover <set>` on a machine that still has the
set, or with `setup` on any other. If a backup or upload of the set is running, the set stays,
and `forget` says how to take it out if that run leaves no snapshot. If `forget` stops before
the set has gone, run it
again at a terminal: with no snapshot left, it asks to take the set out of the bucket. The
bucket can't tell that set from one whose snapshots were lost, so answer no if they were: once
the set is out, `cleanup` deletes what only they referenced. For the same reason `--force`
won't take a set out this way.

`forget` removes only the snapshots themselves — **the files they referenced stay stored**. That's
deliberate: other snapshots probably reference the same content, and working out what's now
unreferenced is a whole-repository question. Reclaiming it is `cleanup`'s job, which `forget`
reminds you of when it finishes. The preview tells you what *would* be reclaimable; `cleanup`
is what actually frees it.

It asks first, at a terminal, naming exactly what it's about to remove. In a script (no
terminal) it refuses unless you pass `--force` — the same explicit-intent rule the other
destructive commands follow, since blocking a script on a prompt would be worse. Like
`restore`, it always takes `--set`: a destructive command should never guess its target. Every name is checked against what's really backed up
**before anything is removed**, so a typo is an error listing the real ones — never a
half-finished run that already removed the names before it.

Local snapshots need no command at all — the files are the API. Delete the file.

## Deleting files from every backup (`delete`)

`forget` drops a *moment*; `delete` drops a *thing*. When a file or folder turns out to be
something you'll never want back — raw footage you've finished with, a huge download that
slipped into a backed-up folder, a file with a leaked password in it — excluding it only
stops *future* backups. `delete` removes its content from the backups you've already taken.

It's a two-step job, on purpose: something this destructive deserves an exact list, not a
pattern match. [`find`](find.md) is the search — it turns a name into the **content
hashes** that back it, one per line, with everything it knows about them in comments. You
review that file, cut anything you want to keep, and hand it back:

```console windows
> s3cab find raw-footage\ > footage.txt
> s3cab delete --bucket my-backups --from-file footage.txt
Contacting the cloud…
Deleting 297 objects (48.1GB) from every backup in 'my-backups'.

This permanently removes the content above from every backup in 'my-backups'.
Type the bucket name to proceed: my-backups
Record of this removal — verify and restore read it to tell deliberate removal from damage:
  s3://my-backups/objects.deleted-1.tsv
my-backups: 297 objects (48.1GB) are no longer stored. Snapshots were not modified.
```

```console posix
> s3cab find raw-footage/ > footage.txt
> s3cab delete --bucket my-backups --from-file footage.txt
Contacting the cloud…
Deleting 297 objects (48.1GB) from every backup in 'my-backups'.

This permanently removes the content above from every backup in 'my-backups'.
Type the bucket name to proceed: my-backups
Record of this removal — verify and restore read it to tell deliberate removal from damage:
  s3://my-backups/objects.deleted-1.tsv
my-backups: 297 objects (48.1GB) are no longer stored. Snapshots were not modified.
```

Hashes can also go straight on the command line
(`s3cab delete --bucket my-backups <hash>...`) when there are only a few. Either way the operands must *be* hashes — a path or
anything else is an error pointing you at `find`, never a guess.

This is the most destructive thing s3cab can do — it removes content that your snapshots
still reference, from **every backup, every set, every machine sharing the bucket** — so it
has the strongest confirmation in the tool: you type the bucket name back, not just `y`.
`--dry-run` (`-n`) shows what would go and stops; scripts must state their intent with
`--force` (there's no prompt to answer without a terminal).

Three things to understand about what it does:

- **Your snapshots are not rewritten.** Every snapshot file stays exactly as it was — an
  accurate record of what the disk looked like that day. The *content* behind the hashes is
  what's removed, and a **deletion record** is written into the bucket
  (`objects.deleted-1.tsv` at the root) saying so. That record is why the rest of the tool
  stays calm: `verify` reports the gap as expected rather than as damage, and `restore`
  skips those files gracefully, telling you when they were deleted.
- **A hash is the content, wherever it lives.** Backups store one copy of identical
  content however many names, sets and machines share it — so deleting a hash removes that
  content from all of them. `find` warns when an object also backs files *outside* what you
  searched for, and prints every path; when a set you didn't search holds it, at any path,
  it names that set, and `s3cab find` without `--set` shows its paths. The review is where
  you catch the copy you still want. (One refusal is built in: the hash of the *empty file*
  backs every zero-byte file in the repository, and `delete` won't take it.)
- **It frees space directly.** Unlike `forget`, there's nothing left for `cleanup` to sweep
  — the objects themselves are deleted (softly: versioning keeps them recoverable for the
  usual window, below).

A hash the bucket doesn't hold — already deleted, or pasted from the wrong bucket — is
reported and skipped, never a failure. And if you back the file up again later, it simply
re-uploads on the next `backup`: deleting is never a ban, just a removal.

### Under the hood

What a `delete` run actually does, in order:

1. Checks the list: every operand (and every column-one entry of `--from-file`) must be a
   64-character hash, and the empty file's hash is refused outright.
2. Asks the store about each hash — one cheap HEAD per object, nothing downloaded. Hashes
   it doesn't hold are reported and skipped; the sizes that come back are the real figure
   in the summary.
3. Prints the summary and asks for the typed confirmation (`--dry-run` stops here).
4. Writes the deletion record — a new `objects.deleted-<n>.tsv`, never overwriting an
   existing one — *before* deleting anything, so even a run that dies halfway leaves every
   gap explained.
5. Deletes the objects. Snapshots, as ever, untouched.

## Reclaiming storage (`cleanup`)

Forgetting snapshots doesn't free space by itself. Once nothing references a piece of content,
it becomes an **orphan** — still stored, paid for, pointed at by nothing. `cleanup` finds
them:

```console
> s3cab cleanup my-backups
Contacting the cloud…
Delete 46 orphaned objects (6.6GB) from bucket 'my-backups'? This cannot be undone. [y/N] y
my-backups: 46 orphaned objects (6.6GB) are no longer stored.
```

**It asks before it acts.** At a terminal the question itself carries the count and the
space it holds, so there is nothing to scroll back for — a plain `y/N`, because everything
it removes is content nothing references any more. Its own report lands last. To look
without touching anything, `-n` (`--dry-run`) reports and stops:

```console
> s3cab cleanup my-backups --dry-run
Contacting the cloud…
Dry run — nothing deleted. Re-run without --dry-run to reclaim (add --force when there's no terminal).
my-backups: 8,508 objects stored, 46 orphaned (6.6GB reclaimable)
```

In a script — no terminal to answer the prompt — state the intent with `--force`, which
reclaims without asking:

```console
> s3cab cleanup my-backups --force
```

Orphans come from exactly two places: snapshots you forgot, and backups that crashed
part-way (uploads that landed before the run stopped). Both are harmless — they only cost
storage.

An acting run (never a dry run) also does one piece of quiet housekeeping: it **compacts
the deletion record** that `delete` writes (above), merging the `objects.deleted-*` files
into one and dropping entries no snapshot references any more — once the last snapshot
listing a deleted file is forgotten, nothing can ever ask why it's absent. It tells you on
the way out when it did.

### The safety rules

`cleanup` removes file content (it and `delete` are the only two commands that do), so it's
hedged:

- **It never runs beside a backup.** A backup stores content *before* the snapshot that
  references it, so mid-backup that content looks exactly like an orphan. Every backup and
  upload, from any machine, holds a lock in the bucket while it runs, and `cleanup` refuses to
  go ahead while one is there — checked just before it deletes anything, and naming the run,
  its set and its machine. `--wait` makes it wait instead, looking again every half minute
  until the last one has finished. The locks are explained
  [below](#locks-backups-and-clean-ups-take-turns).
- **A backup that finishes while it plans is safe too.** Once `cleanup` holds its lock, it
  reads any snapshot that landed since it counted, and takes that snapshot's objects off the
  list before deleting anything. It tells you when that kept something.
- **An unreadable snapshot stops the run** — both modes, even the dry run. If a snapshot won't
  read, its references are unknown, so everything it alone referenced would *look* orphaned.
  Rather than report numbers that are lies, `cleanup` stops and sends you to `verify`.
- **Missing objects make reclaiming refuse.** If verify-style faults are already present, the
  repository is losing data and this is not the moment to reclaim. A `--dry-run` still reports.
  (Content removed by `delete` doesn't count — its absence is recorded and deliberate.)
- **A set with no snapshots makes reclaiming refuse.** Its snapshots may have been lost, and
  then everything only they referenced would look orphaned, and deleting it would make the
  loss permanent. The message names the set: upload its snapshots again from the machine that
  holds it, back it up if it never has been, or retire it from any machine with `takeover` and
  then `forget`. A set you retired with `forget` is out of the bucket and doesn't count.
- **Every snapshot file under `snapshots/` protects what it references**, even one in a folder
  no set owns (say, a set renamed by hand in the bucket). `verify` and `list --remote` only
  report sets, but `cleanup` won't delete content any snapshot file still names.

Everything it deletes is an orphan — content some live snapshot needs is never a candidate, so
`cleanup` cannot break a restorable backup.

## Locks: backups and clean-ups take turns

A backup or upload and a `cleanup` or `delete` never run at the same time, on any of the
machines sharing a bucket. Each holds a small file under `locks/` in the bucket for as long
as it runs, and refuses to go ahead while the other kind's lock is there. A `cleanup` or
`delete` checks just before it deletes anything, after its scan and after you confirm, so at
a terminal the refusal comes after the question:

```console
> s3cab cleanup my-backups
Contacting the cloud…
Delete 46 orphaned objects (6.6GB) from bucket 'my-backups'? This cannot be undone. [y/N] y
ERROR: Can't clean up right now — a backup or upload is running on bucket 'my-backups', and cleaning up while it runs could delete files it needs:
  backup of set 'music' by me@DESKTOP (linux, pid:[4026531836], pid 18311), started 2026-06-12T13:18:43.123Z (3m 12s ago) — upload-20260612T131843.123Z

Try again once it has finished, or run the same command again with --wait to let this run wait for it.
If it was stopped without finishing and left its lock behind, remove the lock with:
  s3cab unlock --bucket my-backups
```

Backups don't block each other, and neither do a `cleanup` and a `delete`. A `backup` that
meets a running `cleanup` refuses the same way, with no `--wait`: a scheduled backup fails
loudly and the next schedule tries again. A `forget` that takes a set out of the bucket holds
the same lock as a `cleanup` for the moment that takes.

A lock is removed when its command finishes, and a failed run takes its lock with it. So does
a backup stopped with Ctrl+C while it reads and uploads files: it saves its progress and ends
cleanly. Any other stop that cuts a run short leaves its lock: a crash, a machine that lost
power, a process killed outright, or Ctrl+C at any other moment, which can't be sure the
run's last requests have finished. And a lock never expires on its own, because its age says
nothing about whether the run is alive — a first backup of a large set runs for hours. What
does say so is the process: a lock names its computer, its system and its process, so a
leftover is cleared by whoever can tell the run is dead:

- **A leftover from this system** is removed by the next `backup`, `upload`, `cleanup` or
  `delete` run on it, which can see its process is gone. It says so as it does. Windows and
  WSL on one computer are two systems, and so are two WSL distributions or two containers. A
  WSL distribution or container counts as a new system after it restarts, so a lock it left
  before the restart is `unlock`'s.
- **A leftover from any other system** — another computer, one that is gone, or one nothing
  will run on for a while — is `unlock`'s. It shows every lock and asks:

  ```console
  > s3cab unlock --bucket my-backups
  2 locks in bucket 'my-backups':
    backup of set 'photos' by me@LAPTOP (win32, pid 18204), started 2026-10-27T14:02:05.123Z (2d ago) — upload-20261027T140205.123Z
    cleanup by me@DESKTOP (linux, pid:[4026531836], pid 9120), started 2026-10-29T09:10:00.004Z (5h ago) — delete-20261029T091000.004Z

  A lock whose command is still running keeps a cleanup, delete or forget from removing what that backup needs — or a backup from storing what that cleanup is removing. Remove one only when you know its command has stopped.
  Remove these 2 locks? [y/N] y
  ```

  Name ids to remove only those; `--dry-run` just lists. A script names the ids and passes
  `--force` — never `--force` alone, so nothing removes a lock nobody looked at.

Two more things worth knowing, both for people sharing a bucket:

- **Seed, then back up, with no clean-up in between.** Objects put in with
  `s3cab upload --dir` are referenced by nothing until the first backup of that set lands, so a
  `cleanup` run meanwhile deletes them, and the backup uploads them again. Time lost, never
  data.
- **Upgrade every machine before the first clean-up.** s3cab versions before 0.2 take no lock,
  and this version no longer keeps young objects as a safety margin: a clean-up from a new
  version can delete what an old version is uploading right now.

To get a clean-up in on a bucket where backups keep starting, an admin can deny `s3:PutObject`
on `<bucket>/locks/upload-*` to the identities that back up: new backups refuse, running ones
finish, the clean-up runs, and the deny comes off. That needs a provider whose policies can
deny, as AWS's can; elsewhere `--wait` is the only way in.

## Versioning: why any of this is safe

**Turn on bucket versioning.** `s3cab aws` does it for you; if you made the bucket by hand,
do it yourself. It is the single thing that converts every mistake on this page from permanent
to recoverable. `verify` tells you when it's off ([above](#is-my-backup-still-good-verify)).

With versioning on, `forget`, `delete`, and `cleanup` all issue **soft** deletes:
S3 writes a delete marker and the bytes live on as a noncurrent version. So a `cleanup`
you regret, a `delete` that took more than you meant, a snapshot you shouldn't
have dropped — even a leaked key used maliciously — can be recovered. The least-privilege identity `s3cab aws` generates is deliberately allowed to
delete objects but **not** object *versions*, which means a stolen credential can add to your
backup, and whatever it deletes or overwrites can be recovered for as long as the window
below lasts.

The trade-off is that **reclaimed space doesn't free immediately**. Those noncurrent versions
are still stored until a lifecycle rule expires them — 90 days in the generated template.
That deferral *is* the safety net, not a bug: it's your window to notice and undo. It is also
the limit: once it passes, a version is gone for good. A backup trusts that what it stored
before is still there, so `verify` is what notices damage; run it more often than the window.
If you reclaim a large amount and watch the bill, expect it to drop when the window elapses,
not today. [The cloud-bucket guide](aws.md#the-security-model) covers the full model, and
[how to change the window](aws.md#what-it-sets-up).

## The building blocks: `hashes` and `upload`

Two plumbing commands sit underneath the ones above. Most people never run them: they're for
composing your own checks, and for putting content into the store directly.

`hashes` lists a repository's stored objects, one SHA-256 per line, to stdout. It's the same
listing `verify` and `cleanup` compare snapshots against, so ordinary shell tools can
reproduce their work by hand:

```console
> s3cab hashes my-backups               # one hash per line
> s3cab hashes my-backups > have.txt    # …or into a file
```

`upload` is the writing half, and does the jobs `backup` combines — a backup is a `snapshot`
plus an `upload`. It puts a single file into the store at `objects/<hash>`, seeds the store
from a folder, or uploads everything a snapshot references and then the snapshot file, last:

```console windows
> s3cab upload photos --file C:\Users\me\Photos\beach.jpg   # one file into the set's bucket
> s3cab upload photos --dir C:\Users\me\Photos\2026         # a folder's files, no snapshot
> s3cab upload photos --snapshot 20260612T0915              # that snapshot's files, its snapshot file last
> s3cab upload --bucket my-backups --file beach.jpg         # a bucket that isn't one of your sets
```

```console posix
> s3cab upload photos --file /home/me/Photos/beach.jpg  # one file into the set's bucket
> s3cab upload photos --dir /home/me/Photos/2026        # a folder's files, no snapshot
> s3cab upload photos --snapshot 20260612T0915          # that snapshot's files, its snapshot file last
> s3cab upload --bucket my-backups --file beach.jpg     # a bucket that isn't one of your sets
```

- **Content already stored is skipped**, since identical bytes always land at the same key.
  `--force` re-uploads a single file anyway, which is how a damaged copy gets repaired
  ([getting files back](restore.md#if-some-content-is-missing-from-the-backup)).
- **A set supplies its own bucket and sign-in.** `--bucket` is the escape hatch: it puts a
  single file (`--file`) into a bucket that isn't one of your sets, signed in with your
  ambient AWS setup.
- **Seeding with `--dir`?** Run no clean-up before that set's first backup
  ([above](#locks-backups-and-clean-ups-take-turns)). `--dir` refuses s3cab's home and any
  folder inside it, as a backup does ([what a set backs up](backup.md#what-a-set-backs-up)).

## A routine, if you want one

There's no wrong answer, and none of this is required. A reasonable rhythm:

| When            | Do                                    | Why                                        |
| --------------- | ------------------------------------- | ------------------------------------------ |
| Every backup    | nothing                               | `backup` is the whole job                  |
| Occasionally    | `s3cab verify <bucket>`               | confirm it would actually restore          |
| Now and then    | `s3cab backup <set> --rehash`         | catch the rare edit that hides its change — see [backing up](backup.md#when-that-rule-is-fooled) |
| When space matters | `s3cab forget` old snapshots (several at once), then `s3cab cleanup <bucket>` | drop what you don't want, then reclaim it |
| When one thing is the space | `s3cab find <path> > list.txt`, review, then `s3cab delete --bucket <bucket> --from-file list.txt` | drop that thing from every backup, keeping the snapshots |

Automatic retention rules — keep-last, daily/weekly/monthly — aren't built yet. They'll be
built on top of `forget` and `cleanup` once real usage shows the shapes people actually want.
Until then, retention is you deciding which snapshots to drop.
