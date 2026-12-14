# Bugs / correctness suspicions

> **Interim home — must reach zero before a release to `latest`.** Bugs belong in **GitHub
> Issues**, but the repo won't use Issues until pre-release. So this file is the stop-gap tracker
> in the meantime. It is the **one file in `proposals/` that should be gone by that release** —
> i.e. *no known bugs* at ship. A `-alpha.N` on `next` may ship with entries open. After that,
> file bugs as GitHub Issues, not here.

<sub>Last cleared 2026-07-19: the HIGH baseline-trust hole (`backup` trusting a local
`--since` baseline whose remote snapshot a `forget` + `cleanup --delete` had since removed —
publishing a snapshot referencing a deleted object) was fixed by trusting the baseline **iff
it still exists remotely**: `uploadSnapshot` HEADs the baseline's remote snapshot before
believing it, and on a miss drops the baseline and LISTs the store as a first backup would.
The same check also covers a baseline snapshotted locally but never uploaded. The deletion
rework's interlock — subtracting deletion-record hashes from any trusted baseline — landed
with the path-scoped `delete`
([ADR-0064](../docs/adr/0064-path-scoped-delete-deletion-record.md)). The name-only HEAD that
fix introduced has since become a byte-identity GET
([ADR-0084](../docs/adr/0084-snapshot-identity-byte-equality.md), 2026-08-14).</sub>

---

<sub>An **adversarial durability audit of the 1.0 format freeze** (2026-08-12, Claude Fable at
xhigh reasoning, reading `88fbc70`) contributed five entries; its brief was the one failure that
matters — *a backup that reports success but cannot be restored*. Each entry was pinned by a
deterministic current-behaviour test in the model-based suite ([test/model/](../test/model/)),
and **all five are fixed, 2026-08-14**, their pinning tests flipped to the correct behaviour: a
file mutated *during* its upload stored as wrong bytes under a right hash, by `putFile`'s
streamed-digest check ([ADR-0083](../docs/adr/0083-streamed-digest-upload-guard.md)); `backup`
exiting 0 with unreadable files, by setting `process.exitCode = 1` whenever the pass recorded
`#ERROR` rows; the pair rooted in snapshot *names* not identifying snapshots — another machine's
same-name snapshot vouching for a never-uploaded baseline, and a retried manifest PUT harvesting
a 412 from its own lost-response success — by keying both checks on byte-identity with the local
file ([ADR-0084](../docs/adr/0084-snapshot-identity-byte-equality.md)); and the mtime-precision
staleness escape (a same-size rewrite that puts the old mtime back, confirmed on real NTFS), by
distrusting any size+mtime match whose ctime postdates the baseline's instant
([ADR-0085](../docs/adr/0085-ctime-cross-check-on-hash-reuse.md)). The audit's full report —
state model, reproduction sequences, and the **ruled-out** list (what was attacked and which
guard held) — is kept **outside the repo** as `s3cab-durability-audit-2026-08-12.pdf`; the state
model is now [docs/design/repository-protocol.md](../docs/design/repository-protocol.md).
Headline result: the objects-first/snapshot-last invariant **holds under process termination at
every step** — what broke was concurrency and time. One of the five fixes was itself wrong and
was corrected 2026-08-21: ADR-0085 compared ctime against the *header's* instant, minted at pass
**start**, so on a volume where reading a file moves its ctime — the Windows Cloud Files filter
driver behind OneDrive Files On-Demand, measured 8/8 — every file a pass hashed was distrusted by
the next one, for ever (97% of a 3,026-row sample, 1.8 TB re-read per run, none of it changed).
The check is now opt-in (`S3CAB_CHECK_CHANGE_TIME`) and weighs against the run's start again;
by default the escape is documented in [guide/backup.md](../guide/backup.md), with `--rehash` as
the recourse ([ADR-0094](../docs/adr/0094-change-time-check-opt-in.md)).</sub>

<sub>The model-based test suite itself (prompt #3, 2026-08-14) found three more, **all fixed
2026-08-14**, each pinned by a test that now asserts the correct behaviour: a truncated stored
manifest parsing as a valid empty snapshot while `verify` called the store healthy, by the
end-of-file trailer ([ADR-0082](../docs/adr/0082-snapshot-end-trailer.md)); case-colliding manifest
paths restoring to one silently-overwritten file with exit 0 — the same hazard APFS's
unicode-normalisation folding poses for NFC/NFD neighbour paths — by keying collision detection
on the filesystem's own equivalence rather than lowercasing
([ADR-0086](../docs/adr/0086-restore-collision-filesystem-equivalence.md)); and the latent
percent-encoding of non-ASCII S3 keys (`parseS3Uri` took `new URL(...).pathname`, so a set
named `café` — reachable only if `validateSetName`'s `[a-z0-9-]+` charset is ever loosened —
stored its manifests under `snapshots/caf%C3%A9/…`, breaking
[guide/format.md](../guide/format.md)'s promise that keys are `snapshots/<set>/…`), by parsing
the URI as a plain string split so keys reach the bucket verbatim; only the Tier 2 inspector
could see that one, since every seam call encoded identically
([test/model/conformance/store-semantics.test.mjs](../test/model/conformance/store-semantics.test.mjs)).</sub>

<sub>The two **minute-resolution name** entries are fixed, 2026-08-18, and they wanted opposite
answers. The *deletion record* stopped refusing: a second `delete` finishing inside the same
minute used to abort with "wait for the next minute" as the entire remedy — two people sharing a
bucket hit it, and CI hit it for real (2026-08-15, run
[31852887331](https://github.com/allens/s3cab/actions/runs/31852887331), two workflow runs from a
stack of back-to-back merges overlapping on the shared bucket, since serialized by the `s3
integration` job's own repo-wide `concurrency` group). A record's name is read by nobody —
`readDeletionRecords` LISTs the prefix and unions every file — so the refusal it inherited from
the snapshot name grammar bought nothing; a taken name now takes the next one (`-2`, `-3`, …),
the PUT stays conditional on every attempt, and the read side accepts `<timestamp>[-<n>].tsv`
([ADR-0087](../docs/adr/0087-deletion-record-suffix-on-collision.md)). The *snapshot* kept
refusing, because there the name is an identity users type and refusing a repeat is what stops an
accidental double-run rewriting history — what changed is the message. Confirmed live,
multi-process (2026-08-14, crash tier — *"same set, same snapshot name"* in
[test/crash/concurrency.test.mjs](../test/crash/concurrency.test.mjs)): the loser of the manifest
no-clobber race failed with *"Snapshot '…' is already backed up"*, true of the **name** and false
of the loser's **data**, which its objects-first upload had already stored. `uploadSnapshotFile`
now branches on
[ADR-0084](../docs/adr/0084-snapshot-identity-byte-equality.md)'s byte comparison: *identical* is
this run's own retried PUT and still succeeds quietly, while the two losing outcomes — *different*
(another machine's snapshot holds the name) and *absent* (that snapshot deleted between the 412
and the read) — share **one** past-tense message, since the user's situation and remedy are the
same in both: the name *was* taken when we wrote it, the files are stored, re-run to record them
under the next minute's name. The past tense is what lets one wording cover a snapshot that is no
longer there. Nothing remains: two live machines on one
set is a **settled** discouraged-but-tolerated state, never locked out
([ADR-0024](../docs/adr/0024-set-name-is-the-whole-identity.md)), which is precisely why the
loser's message — not a lock — was the thing to fix.</sub>

<sub>The **mtime-precision entry** from clean-room run 2 (its finding 2) is resolved 2026-08-20, and
the resolution was to change the *promise*, because the code has no fix. `restore` hands the row's
`mtime` to `fs.utimes`, which takes **seconds as a binary64** in every spelling — a `Date` becomes
`getTime() / 1000` — and near a 2026 epoch one ULP of that double is 2⁻²² s ≈ **238ns**, so a
fraction of a second like `.674` is not representable at all. Measured under node 26: ext4 records
`…674000024`, and NTFS is **exact**, the error falling below its 100ns tick — which is why a defect
present since the first restore was invisible on the platform the work is done on. The 24ns sits
*inside* one ULP, no arithmetic in userland closes it, and `fs` exposes no nanosecond setter, so
there is nothing to fix within builtins
([ADR-0005](../docs/adr/0005-builtins-over-dependencies.md)). What was false was
[guide/format.md](../guide/format.md)'s "a restore reproduces the *stored* value exactly"; it now
promises the *millisecond*, tells a reader to compare at that resolution and no finer, and says the
two can disagree below it without either being wrong. Both consequences the paragraph draws were
always true and are unchanged — `fileProps` rounds the exact nanoseconds to the millisecond, so
674.000024ms renders `.674Z`, a restored tree compares clean against its snapshot and re-backing it up re-uploads
nothing. Two things worth keeping. Run 2's C++ restorer set times through a nanosecond interface and
was **exact**: 1261 of its 1269 files differed from s3cab's own restore, the 8 matches being
precisely the `.000` values, so s3cab was the imprecise side and a spec demanding an exact match
would have asked other implementations to reproduce our defect. And the two runs agreeing to the
nanosecond was never corroboration — run 1's Python restorer went through the same float seconds, so
they shared the flaw. Only a comparison against the *stored* value could show it, which is the
argument for `compare.py` reading `st_mtime_ns`.</sub>

<sub>The **Windows date-range entry** is resolved 2026-10-27 the same way, by changing the
promise, because the fix lies two layers below s3cab. On Windows `statSync` reads a modification
time before 1970, or from 2106-02-07T06:28:16Z on, as another date inside that range —
`1969-12-31T23:59:59.0005Z` as `2106-02-07T06:28:15.001Z` (`mtimeNs` `4294967295000500000n`, so
`{ bigint: true }` doesn't help), 2200-12-31 as 2064-11-22 — while NTFS holds the true time
(measured under node 26.10.0; Linux reads both correctly). libuv's `uv_stat_t` keeps seconds in
`uv_timespec_t`'s `long tv_sec`, 32 bits on Windows, and `uv__filetime_to_timespec` narrows the
FILETIME's 64-bit count into it; Node's `FillStatsArray` then casts it to `unsigned long` on
`_WIN32` ([nodejs/node#43714](https://github.com/nodejs/node/pull/43714)), trading every date
before 1970 for 2038 to 2106. What comes out is the seconds modulo 2³², a valid date in range, so
s3cab can't detect it, and no builtin reads the true time. Widening `tv_sec` breaks libuv's 1.x
ABI: [libuv#3864](https://github.com/libuv/libuv/issues/3864) is fixed on master for an
unreleased v2, after which Node must also drop its cast. Until both ship,
[guide/backup.md](../guide/backup.md) says such a date is backed up wrong, and restore's
read-back skips these times on Windows (`readableOnWindows`, `src/lib/restore.mjs`).</sub>

<sub>An **adversarial audit of the bucket locks and the basic-form names** (2026-10-29, Claude
Fable 5.1, reading `9bb5b53`; brief: the 2026-08-12 one plus *a cleanup or delete that removes
content a snapshot still needs*) **contributed no entry.** Attacked by reading:
[ADR-0112](../docs/adr/0112-bucket-locks.md)'s write-first/look-second with the 412 read-back
(own bytes = own lock, so a lost PUT response is never taken for someone else's lock); the lock
held until every in-flight DELETE has settled (`eachInFlight` rejects only after the batch, so
`finally` never removes the lock under a delete still on the wire); `finally` removal on every
exit the process survives, with the `unlock` command printed when the removal fails; Ctrl+C
parked only inside the snapshot write, and every prompt (`cleanup`, `delete`, `forget`) outside
a lock; clock skew, which only orders the key names — nothing keys on a lock's instant and locks
never expire; a versioned bucket, where a removed lock is a delete marker, LIST hides it and a
no-overwrite PUT over it succeeds; a lock whose `PID` is privileged, which `process.kill(pid, 0)`
answers with EPERM and reads as alive (measured on both systems: EPERM for pid 4 on Windows and
pid 1 on Linux, ESRCH for a pid nobody has); cleanup's top-up read of new snapshot keys under its
lock, and `forget` taking no lock because it deletes manifests, never objects; compaction's merge
PUT before the absorbed records' deletes; and [ADR-0113](../docs/adr/0113-names-in-iso-basic-form.md)'s
one parse point (`snapshotNames`'s fixed-width regex, so lexical order is chronological order
and a forget audit's seconds-wide name can never read as a snapshot). Attacked by **running**,
Windows and WSL2 on one PC against one bucket (a path-style mock S3 both sides' SDKs talked to),
where `BY` is the same `allen@balmain` on both and only `OS`/`PIDNS` tell them apart: a dead lock
from either side is kept by the other and by a fresh pid namespace, and swept only by its own
system; a holder killed with `kill -9` (WSL) or `Stop-Process -Force` (Windows) is refused
everywhere while alive and, once dead, still refused everywhere but its own system, which sweeps
it; a pid live on the other system is never consulted, since `OS` differs first; a pid reused
inside one system reads as alive — a refusal, the ADR's accepted gap — and `unlock --dry-run`
from either side lists both locks with their system. One measurement refines the ADR's
*container or WSL restart* line: `unshare --pid` gives a fresh namespace the **same** inode a
dead one had (`pid:[4026532224]` twice over), so a lock from a dead namespace can be judged in a
new one, where its `PID` 1 is the judge itself and reads alive — again a refusal, never a live
lock removed; a container running s3cab as pid 1 therefore can't clear its own predecessor's lock
without `unlock`. Two bare-metal Linux machines sharing one `user@machine` share the initial
namespace's constant inode too, so they judge each other's locks — the ADR's accepted two-machines
case, unchanged. **From reading only, not a run:** macOS (`darwin`, no `PIDNS`, the same `kill 0`
semantics by Node's docs) and WSL1 (whether `/proc/self/ns/pid` exists there is unverified).
Pinned: `delete <hash>` mid-backup refused by the upload lock
([test/model/model.findings.test.mjs](../test/model/model.findings.test.mjs)), the twin of the
cleanup-mid-backup pin; for that the Tier 1 fake gained a HEAD that answers a stored object's
size, which let the review's second pin land beside it: a deletion record subtracts a hash from a
trusted baseline only while its object is absent (presence wins), a path the stubbed HEAD had
never let the model tier reach.</sub>

<sub>An **adversarial audit of `restore` and `extract`** (2026-11-04, Claude Fable 5.1, reading
`202171e0`; brief: a write outside the place asked for, or exit 0 over a wrong tree) found three
defects, **all fixed 2026-11-05** by [ADR-0116](../docs/adr/0116-restore-rechecks-its-target.md),
each needing something else writing in the output folder. **No attack from a snapshot alone
worked.** Run on Windows 11 (NTFS) and WSL2 (ext4) through the real reader and writes, faked only
at the bucket: `..`, `.`, empty and trailing segments in every path form, NUL, tab and CR (the
reader refuses them); a POSIX name holding `\` under a Windows output (`placeUnder`); dot- and
space-only names, which land verbatim inside `out`; NTFS streams (`putsColonInName`); `\\?\`,
`\\.\` and `//?/GLOBALROOT`; `@SET DIR` games; the 8.3 short name of a junction; a junction or
symlink at a folder or a file before the run, with and without `--overwrite`; case and NFC/NFD
twins; objects that lie about their bytes or size; absences with and without a deletion record;
`--from-file` oddities; `extract --name` values and item spellings; exit codes; and an in-place
cross-OS restore. **From reading only, not a run:** macOS, Windows 10, FAT/exFAT, paths past
`MAX_PATH`, and a symlink owned by another user under `protected_symlinks`. The full list is the
deleted `proposals/audit-restore-2026-11-04.md`, in git history.</sub>

<sub>Two **cold durability audits** (2026-11-05: one on Claude Opus 5.5 reading `4fb7dd7f`, one
begun on Opus 5.5 and measured on Claude Fable 5.1 reading `e55eb35a`; brief: the 2026-08-12 one
plus *a health or status report that says all is well over a store that can't restore*)
contributed eight entries, one found by both, **seven fixed 2026-11-05** and one recorded as an
open limit below. Each was pinned by a failing test, in the model-based suite
([test/model/model.durability.test.mjs](../test/model/model.durability.test.mjs),
[test/model/model.durability-audit.test.mjs](../test/model/model.durability-audit.test.mjs)) or
beside its command ([src/commands/snapshot.clock.test.mjs](../src/commands/snapshot.clock.test.mjs)),
each now asserting the correct behaviour. The one lost backup: a run finishing beside a
`--resume` run renamed the lock *name* into place, so it published the resumed run's
half-written file — exit 0 on a first backup, the long pass most likely to look stuck — and
unlinked its own rows; the comment saying Windows blocks this through the open handle was
measured false (Node opens with delete sharing). `withSnapshotFile` now takes the work file's
identity from its own handle and refuses, publishing nothing, when the name no longer means that
file ([ADR-0092](../docs/adr/0092-recover-the-interrupted-work-file.md), amended). The four
health reports that lied, settled by
[ADR-0117](../docs/adr/0117-health-reports-count-only-what-they-checked.md): `verify` said "all
verified ✓", exit 0, over an empty bucket and over a set whose every snapshot was gone
(`readReferencedObjects` dropped a set with no names before anything reported it) — now exit 1,
`nothing to verify ✗` and a `no snapshots` finding, a set not yet backed up reading the same on
purpose; `verify` passed an object a lifecycle rule had moved to `GLACIER` or `DEEP_ARCHIVE`,
where `restore` fails — the LIST's storage class now reaches a per-path `archived` finding;
`status` said "up to date" whenever nothing was left to upload, the latest snapshot not in the
bucket (a rename or deletion whose objects were all stored) — now only when the latest snapshot
*is* the backed-up one; and `upload --snapshot` exited 0 over `#error` rows, so the retry a failed
backup names hid the file it couldn't read — `upload` now lists them and exits 1, and the
upload-failed error counts them. The one silent loss in `cleanup`: its top-up compared the two
`snapshots/` listings by key, so a key re-published with different rows inside its scan-to-lock
window (`forget` then `backup --debug` in the same minute) kept its stale references and the new
rows' objects were deleted — now by key and ETag ([ADR-0112](../docs/adr/0112-bucket-locks.md)
step 4). And the clock warning compared true instants, which move *forward* at the end of
daylight saving and on a move west, the two cases [guide/format.md](../guide/format.md) names —
it now compares the names, which are what sort
([ADR-0072](../docs/adr/0072-timestamps-utc-in-files-local-in-names.md) check A). **Ruled
out**, by running unless noted: hostile snapshot bodies (zero bytes, a cut gzip, garbage after
the trailer, two members, plain text, an unknown row type), each a `verify` finding, a `restore`
refusal and a succeeding next backup; 300 fuzzed odd names restored byte-identical, with tab, LF,
CR and invalid UTF-8 refused loudly; nested and doubled roots refused; process death at every
request boundary of backup, multipart, cleanup and forget (`test:crash`, 21/21 on the real
bucket), `--resume` then restoring byte-identically; a mid-transfer mutation, an incomplete
multipart, drift mid-backup and a manifest PUT with a lost response (ADR-0083/0084); Ctrl+C at
the last row parks and publishes nothing; parked rows feed only the lookup, never `stored`;
`takeover`'s crash points and a differing same-name local snapshot; `forget` holder-gated and
never touching objects; the deletion record's record-first order, presence winning on HEAD,
compaction merging before it deletes; same size and mtime (ADR-0094); random 40-step sequences,
300 seeds across Windows and WSL. **Not defects, worth knowing**: `verify` is silent on an
invalid deletion record (`cleanup` refuses on it, and a missing object then reads as damage);
`verify` is green on a snapshot with `#error` rows by design; the trailer's `FILES`/`SIZE` aren't
checked (gzip's CRC makes damage unreachable there, and the values are for people); while a
baseline is trusted, `backup` doesn't re-upload an object lost to outside damage (ADR-0084's
trade; `verify` catches it); a first backup over a key already holding wrong-size bytes uploads
nothing, and `verify` flags it; a damaged remote snapshot pulled by `takeover` makes every later
`backup` fail loudly; a file over about 160 GiB exceeds 10,000 parts and fails loudly;
`test:crash` runs only by hand, not in CI. **Read only, not run**: macOS; the eight against a
real bucket (none depends on anything S3 does); a kill between the work file's rename and the
manifest PUT with a second run started in the gap; a bucket name that doesn't exist;
`INTELLIGENT_TIERING`'s archive tiers, which a LIST can't show.</sub>

<sub>An **adversarial read of those fixes** (2026-11-09, reading `9902ff4f` at `83965f37`) found
seven defects, each pinned by a failing test in
[test/model/model.adversarial-506.test.mjs](../test/model/model.adversarial-506.test.mjs) and
**all fixed 2026-11-10**, settled in
[ADR-0117](../docs/adr/0117-health-reports-count-only-what-they-checked.md) (§1, §3, §5) and
[ADR-0112](../docs/adr/0112-bucket-locks.md) step 4. Three deleted content a snapshot needed:
`cleanup`'s top-up treated a key it had listed but never read (gone under the scan, then
uploaded again with the same bytes) as known, so that snapshot's objects were deleted — it now
compares only against what the scan read; `cleanup` read a set whose snapshots were gone as
referencing nothing and deleted its whole store — it now refuses while any set has no
snapshots; and `cleanup` stopped reading snapshot files in a folder whose name isn't a set's
(`snapshots/photos_2025/`) — it reads every folder again, while `verify` and `list --remote`
keep to set names. Four health reports misled: `verify` said all verified when a set's marker
went with its snapshots (now s3cab's config copy names the set too); `verify` stayed at exit 1
forever once a set's snapshots were all forgotten (forgetting the last one now takes the set
out of the bucket); and `status` said `up to date` over another machine's snapshot under the
latest one's name (now byte for byte, ADR-0084) and over a snapshot taken after the clock went
back (now named as not backed up). **Suspicions, not proven:** `ownsWorkFile`'s `dev`/`ino`
check on a filesystem without stable file numbers (FAT, exFAT, SMB without file IDs, CIFS
`noserverino`) or after ext4 reuses a freed inode; a stat fault during a takeover still
unlinking the other run's work file (two faults at once); a store whose listed ETag doesn't
follow content turning the top-up back into a comparison by key; archive tiers listed under
other names by S3-compatible stores; ListObjectsV2's `OptionalObjectAttributes=RestoreStatus`
possibly letting `archived` clear on a restored copy without a HEAD per object; and a move east
with the clock set back, which the clock warning no longer fires on. Measured on Windows 11 and
NTFS only, with no real bucket.</sub>

<sub>Three **adversarial reads** (2026-11-14, Claude Fable 5.2 at xhigh, each reading `36798921`)
contributed the entries below marked with their read, each proved by a failing test or an exact
reproduction; the tests land with the fixes. None used a real bucket.</sub>

<sub>The **security read** (brief: where credentials and the Roles Anywhere keys are read, stored,
printed and sent, the modes of the files holding them, and what the identities `s3cab aws`
provisions may do; Windows 11 and WSL2) found twelve, all **fixed 2026-11-24**. Of the last
five, `--endpoint` now warns of a plain `http://` host that isn't loopback, and the Roles Anywhere
CA key is no longer kept. **Sound**, measured or read: keys never
arrive as flags and the secret prompt echoes nothing; `provider` and `list` show the key ID's last
four characters and `list --json` never the secret; without `S3CAB_DEBUG` a rejected request
prints only the reply's code and message, and the debug argument dump holds no secret;
`pushSetConfig` never sends `env`, and `takeover` and `reattach` never write one; s3cab starts no
child process and never writes `~/.aws`; a set naming a profile signs in as it under exported
shell keys; on Linux the home, `roles-anywhere/`, `sets/` and each set folder are `700` and the
secret files `600` (umask `022`); the user template has no `AWS::IAM::AccessKey`, the Roles
Anywhere one embeds only the public CA certificate, and its role trusts one anchor by
`aws:SourceArn`; `bucketPolicy` grants exactly the calls `s3.mjs` makes, with no wildcard and no
`DeleteObjectVersion`; the client key is never sent; bucket and set names can't escape the home
(`assertPathSegment`); objects carry no host, user or path metadata; snapshot headers, lock files
and `forget`'s audit files hold no credential; a bucket snapshot name can't steer a download out
of the set's folder. **Suspicions, not run:** an in-place `restore` writes wherever a snapshot
written with a leaked key says, inside its own `@SET DIR`s (never over an existing file without
`--overwrite`); `restore --overwrite` on Windows probably swaps a file's own permissions for its
folder's inherited ones; a `credential_process` can start with a set's secret in its environment
when a shell profile wins. macOS not run.</sub>

<sub>The **read of [#512](https://github.com/allens/s3cab/pull/512) and
[#513](https://github.com/allens/s3cab/pull/513)** (brief: break each fix, and check each statement
#512 added to [guide/format.md](../guide/format.md) against the code; NTFS, and WSL2 on ext4 and
on the `/mnt` drives) found six and updated a seventh. Three are **fixed 2026-11-17**, pinned
in [src/commands/restore.downloads.test.mjs](../src/commands/restore.downloads.test.mjs),
[src/lib/walk.test.mjs](../src/lib/walk.test.mjs) and
[src/lib/snapshot.retargeted-root.test.mjs](../src/lib/snapshot.retargeted-root.test.mjs).
Restored from Linux onto a disk that ignores case, the second of two case twins was skipped or
written over the first, exit 0, since glibc's `realpath` spells a path as typed; and a twin of a
file another program had resized was no longer a collision, since the record was keyed by size.
Restore now tells a written file by its device and inode
([ADR-0086](../docs/adr/0086-restore-collision-filesystem-equivalence.md), amended), and
`realPath` in `src/lib/walk.mjs` spells each name of a member directory as its parent lists it.
And a member directory that is a link, pointed elsewhere during the walk, got a `@SET DIR` naming
the new target over rows under the old one; the walk now hands back the roots it read. **Held:** the hard-link landing refuses a
file, a folder, a file link, a dangling link, a junction and a case twin with `EEXIST` on NTFS,
ext4 and a `/mnt` drive; names Windows reserves or trims (`NUL`, `CON`, a trailing dot or space)
don't read as already there; a temp held open without delete-sharing lands the file, and a second
write over it is reported in the way, not an abort; a skip wins over a hash already missing or
withheld; a dedup copy from a landed file that changed, vanished or became a folder;
`assertWalkableDirs` through an 8.3 short name too; gzip streams joined into one text, and two
joined snapshots, a cut snapshot followed by a zero and other trailing bytes refused; the deletion
record's `.` end line across about thirty shapes; listing pages (2,500 snapshots, 1,200 records);
a file row equal to a `@SET DIR` refused across about twenty shapes; a file gone after its folder
is listed gets an `#error` row. **Suspicions, not run:** the landing's no-hard-link fallback on
FAT or exFAT (no such volume here) and `link`'s `EEXIST` on APFS are unmeasured; a file replaced
in the microseconds after it lands gets the snapshot's time and reads `restored`; NFS answering
`EEXIST` to a retried link that succeeded; `removeMade` removing an empty folder another program
made just before `mkdirSync`; a hand-edited `@SET DIR` with a doubled separator or a `.` segment
isn't matched against rows, which no spec sentence forbids.</sub>

<sub>The **read of the deletion paths** (brief: `cleanup`, `forget`, `delete`, `unlock`, and
backup's and upload's writes, deleting something a user still needs or misreporting what they
kept or removed; read cold from `src/commands.mjs`, no ADR; model tier) found five, all
**fixed 2026-11-16**, pinned in
[test/model/model.adversarial-deletes.test.mjs](../test/model/model.adversarial-deletes.test.mjs).
`upload --snapshot before-migration` published `snapshots/<set>/before-migration.tsv.gz`, which
no `cleanup` counts, so the objects only it named were deleted once the dated snapshots went.
`readSnapshot` now reads only a dated name, as the listing does, so `upload` refuses it (and
`--since` too), and `compare` no longer reads an undated file either. And a compaction that
kept no row wrote no file, freeing index 1 for a `delete`, whose record a second cleanup that
had listed the old index 1 then deleted: backups went on listing that file without storing
it. The merge is now written even empty, so the highest index never goes
([ADR-0090](../docs/adr/0090-deletion-record-format-compaction.md)). And `find --set` left out
the warning that content also backs a file in another set, so a `delete` of a hash it listed
removed that set's copy unwarned; the warning now reads every attached set in the bucket. And
forgetting a set's only snapshot took the set out of the bucket under a running backup of it,
which then published nothing; `forget` now takes the delete lock to take a set out, and keeps
the set while a backup of it runs ([ADR-0112](../docs/adr/0112-bucket-locks.md)). And two
cleanups, or two `delete`s, that crossed each said it deleted the same objects; S3's DELETE
answers alike whether or not the key was there, so the reports now say the objects are no
longer stored, which is true of both. **No
`cleanup` deleted an object a dated snapshot still names**, beside a backup on another machine or
killed partway. **Held:** cleanup's scan order against a snapshot published mid-scan; its top-up
under the lock (a new set, a key republished with the same or other bytes, a snapshot gone and
back, a missing ETag); its refusals (an unreadable, cut or refused snapshot, a damaged record,
missing objects, a set with no snapshots); the upload and delete locks in both orders, with
`--wait` and a dead process's lock; every delete in flight settling before the lock goes; a
backup's trust in its baseline; parked hashes feeding only hashing; a kill partway through
`backup`, `delete`, `cleanup` and `forget`; `forget` deleting only exact names checked against the
bucket, its retire never touching `snapshots/<set>/`; conditional snapshot PUTs; `upload --file
--force` hash-checked; `delete` taking only a full SHA-256 and refusing the empty file's; the
record's slot allocation under racing writers, and two compactions with no `delete` between;
`unlock` removing exactly the ids given. **Suspicions, not run:** `forget` retiring a set just as a
backup publishes would leave a snapshot with no holder or config; a `cleanup` failing while it
compacts says nothing of the orphans it already deleted; `delete --wait` counts from its check
before the wait; a store answering 404 twice for a snapshot it holds would
have that snapshot's objects deleted (S3 doesn't); `removeRemoteSet` deletes every key under
`.s3cab/sets/<set>/`, whatever else might be there.</sub>

<sub>The **read of the fixes merged since those reads** (2026-12-04, Claude Fable 5.2 at xhigh,
reading `4e10c04b`; brief: break each fix in #514, #520, #521, #523, #524, #527, #528 and #535,
by an input or a state where its defect still happens or the fix itself loses or misreports
data, and check each statement they added to [guide/format.md](../guide/format.md); Windows 11,
and WSL2 on ext4, a `/mnt` drive and loop-mounted vfat and exFAT images; no real bucket) found
seven while reading those fixes, two of them older than the fixes, and one in passing, the
entries below marked with what they read, each naming its failing tests. It also ran the share
case of the home reached under a second path, and added a proxy's 404 to the fast-clock entry.
**Held:**
compaction under crossing compactions and a crossing `delete`, its already-compact shortcut,
and an empty merge kept at the highest index, which by induction never goes, and no index is
used twice; `forget` taking a set out: the write-then-list on both sides, a backup starting
before or after the retire lock or publishing between `forget`'s listing and its lock, and a
dead process's lock removed only for the same system; `upload --snapshot` and `--since` reading
exactly the names the listing reads; cleanup's top-up feeding compaction's keep-set; a backup's
trust in its baseline beside a `forget`; restore's twins by case, Unicode form and trailing dot
against what vfat and exFAT fold (measured: both give twins one device and inode, exFAT keeps
a trailing space as its own name), a false "ours" only ever loud; device and inode unique
on NTFS, `\\wsl.localhost` and an SMB share; the landing's no-hard-link fallback on vfat and
exFAT, which lands a plain file; `realPath` spelling each name as its folder lists it; the home
left out under a relative, trailing-separator, other-case, linked or drive-root `S3CAB_HOME`,
by `upload --dir`, `setup` and a `takeover`'s `dirs.txt`; the walk and the `@SET DIR` rows
coming from one resolution; the sentences these fixes added to the guide (instants, snapshot
names, row types, drive letters, `DIR` matching, a `START` after its lock, `#error` exit
codes); restore's fetch taking every 404 for a miss and no 403, 410 or redirect; redaction of
each shape AWS echoes a token in, under any header spelling, with the reply itself out of the
debug dump; a set's keys clearing all seven exported credential variables; env files made
`0600` before the secret is written; an overwrite on ext4 keeping `0600`, `0755` and `0444`
and dropping set-user-ID; `envLine` over 30,000 fuzzed sequences of edits; `validateEndpoint`'s
loopback spellings, wrong only toward a needless warning; a new identity's three files; the
90-day and takeover statements. As documented, so not listed: an identity made before #528
keeps its `ca.key`, to delete by hand, and on Windows `restore --overwrite` stops at a
read-only file (`EPERM` from the rename), as the guide says of a write refused for no
permission. **Suspicions, not run:** a member link, or a subfolder swapped for one,
retargeted into the home mid-walk; an empty `S3CAB_HOME`, which makes the working directory
the home; two Linux machines with one `user@machine`, and a Windows container judging the
host's pids; a reused inode, or a 128-bit ReFS file ID, read as a twin; `ẞ` against `ß` in a
twin's spelling; ext4's case folding, 8.3 short names, and FAT or exFAT on Windows; a
`takeover` crossing a `forget` whose `assertHeld` ran before its prompt; a 200 with a foreign
body for `.info`, which would delete the claim as the 404 does, or for a lock; a store
answering `If-None-Match: *` with a 200; a cleanup not seeing a live upload lock through the
same `listLocks`; a provider echoing the token under a field the redactor doesn't know, or in
a list; an AWS error inside an `AggregateError`; a root-run overwrite leaving a user's files
root-owned; a destination's mode tightened while its content downloads; a byte-order mark in
an env file; a full disk after `writeOwnerOnly` truncates; an `endpoint_url` in
`~/.aws/config`, used with no http warning; a set with an endpoint and no keys signing with
the shell's token there. macOS not run.</sub>

<sub>The **read of set holding and endpoint choice** (2026-12-04, Claude Fable 5.2 at xhigh,
reading `4e10c04b`; brief: a machine writing snapshots into a set it doesn't hold, two machines
both acting as a set's holder, a hold lost with no way back s3cab names, a `backup` landing in
another bucket, endpoint or set and still reporting success, and a set's keys or config reaching
another set or machine; read cold from `src/commands.mjs`, no ADR until the findings were
drafted; model tier on Windows 11 and WSL2, no real bucket) found five, all **fixed 2026-12-13**,
pinned in
[test/model/model.adversarial-holding.test.mjs](../test/model/model.adversarial-holding.test.mjs)
and, for the endpoint, [src/lib/env.test.mjs](../src/lib/env.test.mjs). `forget` checked the
holder once, before its scan and prompt, so after a takeover elsewhere in between the old holder
deleted the new holder's snapshots, and could retire the set; it now checks again before
deleting and inside the retire lock. `takeover` did nothing on a set this machine held, so a
cloned machine and its original both went on publishing; it now claims again, with a new
`CLAIMED` ([ADR-0108](../docs/adr/0108-set-ownership.md) §8, amended). `setup` took the name of a
set whose `snapshots/<set>` keys had all gone, overwrote its config copy, and `cleanup` then
deleted what the lost snapshots referenced; `setup` now refuses a name that copy holds, and
`takeover` and `reattach` accept such a set, so any machine can retire it (§10, amended). That
also closed the review of #525's entry on a set another tool retired: `cleanup`'s refusal now
names that route. A set's `AWS_ENDPOINT_URL` lost to an `AWS_ENDPOINT_URL_S3` exported in the
shell, which it now replaces. And an empty `claim`, as a write cut short leaves, held a set whose
marker named no holder, and `list` showed it held; a missing or empty `OWNER` or `CLAIMED` now
matches nothing. Two more it drafted repeat entries from the review of #525: the pair deleted
when the endpoint alone changes, and an endpoint only the SDK sees. **Held**, read unless marked:
`backup`, `upload --snapshot` and
`forget` on a set this machine doesn't hold are refused and name `takeover`, as is a holder whose
claim is stale after a retire or cut short against a whole marker; a set's bucket comes from its
own `env`, so an exported `S3CAB_BUCKET` can't move it; `pushSetConfig` runs only in a run that
passed the holder check, and never sends `env`; a snapshot pulled from another machine, or one
of the same name, is trusted as a baseline only when the bucket's copy is byte-identical; two
takeovers that cross leave the last writer's pair the only one that matches; every set prefix
ends in `/`, so `photos` never lists `photos-2024`; set names Windows reserves (`aux`, `nul`,
`con`, `com1`) set up and hold on Windows 11 (measured). Measured and left out: two homes with
one `user@machine` (this machine's Windows and WSL2 give the same) that take a set over within
one second both hold it, which takes a script. **Suspicions, not run:** the pair deleted on an
endpoint change is still unmeasured, the fake having no endpoints; a set attached with
`reattach` or `takeover` on another provider keeps none of the endpoint or keys the shell lent
it, so a later shell decides where it goes; `backup`'s closing `pushSetConfig` after a takeover
in its last moments overwrites the new holder's config copy; an `exclude.txt` that `takeover`
pulls from Windows onto Linux is refused for `**\node_modules\`, but `**\*.tmp` reads as an
escaped `*` and matches nothing; a pulled `dirs.txt` of Windows paths is relative on Linux;
`assertHeld`'s `rmSync` on a read-only or locked `claim` on Windows throws in place of the
refusal; `backup ""` falls to the only set. macOS not run.</sub>

<sub>The **read of deletion and verify** (2026-12-14, Claude Fable 5.2, reading `934dcdd3`;
brief: `delete`, `forget`, `cleanup` or `verify` deleting an object or snapshot a live snapshot
still needs, deleting or forgetting more than it says, leaving the repository torn, or `verify`
passing a repository that isn't sound, beside a backup or another machine; read cold, no ADR and
nothing under `proposals/` until the findings were drafted; unit tests at the commands' lib
seams on Windows 11, no real bucket) found five, the entries below marked with it, and one more
route into the fast-clock entry. A sixth it drafted, `forget` after a takeover, was fixed the
day before in [#547](https://github.com/allens/s3cab/pull/547). **No command deleted an object
a live snapshot names** while every tool follows the spec. **Held**, read: the upload and delete
locks, write first and look second on both sides, with `--wait`; cleanup's plan against a
backup, `upload --snapshot`, `upload --dir`, a second cleanup, a `delete`, a `forget`, and a
`forget` and a backup reusing the name, each between its scan and its lock; a backup's trust in
a forgotten, replaced or record-damaged baseline; compaction under crossing compactions and a
crossing `delete`; a set taken out beside a backup of it; `verify`'s headline against its exit
code. As documented, so not listed: a snapshot under any key but a dated one directly in its
folder protects nothing, and two machines with one `user@machine` remove each other's locks.
The real suite and macOS not run.</sub>

**Open:**

- **A 404 that no store sent still reads as "gone" to every reader but restore's fetch** (read
  of [#535](https://github.com/allens/s3cab/pull/535)). The SDK itself names a 404 `NotFound`
  when it has no body, a well-formed HTML page or an XML error with no `<Code>`, and
  `isObjectNotFound` in `src/lib/s3.mjs` takes that name. The comment on `isAnyNotFound` says
  these readers are kept off a proxy's 404, which holds only for `NoSuchBucket` and for a body
  the XML parser refuses. Such an answer to the `.info` read has `assertHeld` delete this
  machine's claim. To a lock read, `listLocks` drops the listed lock, so a `backup` runs past a
  `cleanup`'s delete lock and publishes a snapshot naming content the cleanup then deletes,
  both exit 0. To both of `cleanup`'s reads of a listed snapshot, in a set with another
  readable one, it deletes what only that snapshot names. And `verify` exits 0 without reading
  that snapshot. Failing tests in
  [src/lib/s3.adversarial-404.test.mjs](../src/lib/s3.adversarial-404.test.mjs) (the real SDK
  against a loopback server) and
  [test/model/model.adversarial-404.test.mjs](../test/model/model.adversarial-404.test.mjs),
  Windows 11 and WSL2. The three bodies are made up: which proxy sends which wasn't looked into.
- **`find`'s warning that an object also backs a file in another set reads only this computer's
  snapshot files** (read of [#514](https://github.com/allens/s3cab/pull/514)). `find` in
  `src/commands/find.mjs` hands `findInSnapshots` the sets attached here, and `otherPaths` in
  `src/lib/find.mjs` reads each one's local snapshot folder. So it is silent for a set this
  computer hasn't attached, and for an attached set's snapshot that is in the bucket and not on
  this disk, and `delete` checks nothing itself: the object goes, and that set's `restore`
  exits 0 without the file, calling it deleted on purpose. [guide/find.md](../guide/find.md)
  says "the other sets in the same bucket are still read" and that what is on disk is what is
  in the bucket, and [guide/maintenance.md](../guide/maintenance.md) that `find` names a set
  you didn't search when it holds the object. Failing tests in
  [test/model/model.adversarial-find.test.mjs](../test/model/model.adversarial-find.test.mjs),
  Windows 11 and WSL2.
- **s3cab's home reached under a second path is backed up, keys and all,** when it isn't named
  `.s3cab` (review of [#523](https://github.com/allens/s3cab/pull/523)). `walkFiles` and
  `inHome` in `src/lib/walk.mjs` know the home by the one path `realPath` gives it, so a bind
  mount (`/mnt/me` over `/home/me`, home `/home/me/state`), a Windows folder mount of a lettered
  volume, or a share named two ways (`\\localhost\D$\Backups`) walks into it. Device and inode
  would catch it, except on mounts that number every entry 0, and cost a `stat` per folder in the
  walk. The share was run on Windows 11: with the home at `C:\…\keys` and the member directory
  named `\\localhost\C$\…`, `walkDirs` listed `keys\env`. The two mounts are unmeasured. Rare.
- **The AWS SDK warns of two credential sources when a set's profile meets exported keys**
  (review of [#527](https://github.com/allens/s3cab/pull/527)). `applyEnv` in `src/lib/env.mjs`
  leaves the shell's keys beside a set's profile, for a profile with
  `credential_source = Environment`, and the SDK's `defaultProvider` then prints its "Multiple
  credential sources detected" warning once per run, telling the user to unset one. The profile
  wins (`auth.shell-keys.test.mjs`), so only the advice is wrong. Filtering it means handing the
  chain a logger that drops that one message.
- **`provider` says a set's keys or profile are cleared or replaced, and they stay in use, when
  the line was written by hand as `export KEY=value`** (read of
  [#527](https://github.com/allens/s3cab/pull/527) and
  [#528](https://github.com/allens/s3cab/pull/528)). `removeEnvKey` and `updateEnvFile` in
  `src/lib/env-file.mjs` find a key's line with `^KEY=`, and `parseEnv` also reads
  `export KEY=…`, an indented line and `KEY = …`. So `provider --unset keys` and
  `provider --profile` leave the secret in the file and in use while saying it is cleared or
  replaced, a new secret is added on a second line with the old one left beside it, and after
  `provider --keys --endpoint` on a set with `export AWS_PROFILE=personal` the set signs in
  with that profile at the new endpoint. The matching is older than both fixes, and needs a
  hand-edited file. Failing tests in
  [src/lib/env-file.adversarial-spellings.test.mjs](../src/lib/env-file.adversarial-spellings.test.mjs),
  [src/commands/provider.adversarial-export-spelling.test.mjs](../src/commands/provider.adversarial-export-spelling.test.mjs)
  and
  [src/commands/provider.adversarial-export-profile.test.mjs](../src/commands/provider.adversarial-export-profile.test.mjs),
  Windows 11 and WSL2.
- **A set whose profile isn't in the AWS config signs in with the machine's own role, and s3cab
  reports the profile** (read of [#527](https://github.com/allens/s3cab/pull/527)). The SDK's
  chain takes a profile it can't resolve as "try the next link", on to a container's or an
  instance's role, so `resolveCredentials` in `src/lib/auth.mjs` returns that role's
  credentials, the "isn't in your AWS config" error never fires, and `credentialsUsed` names
  the profile. Older than #527. Needs a server or a CI job with a role of its own, which a
  desktop lacks. Failing test in
  [src/lib/auth.adversarial-machine-role.test.mjs](../src/lib/auth.adversarial-machine-role.test.mjs),
  with container credentials served on loopback, Windows 11 and WSL2.
- **`S3CAB_RA=1` exported in the shell overrides a set's saved keys** (read of
  [#527](https://github.com/allens/s3cab/pull/527)). `applyEnv` in `src/lib/env.mjs` clears
  the shell's `AWS_*` credential variables when a set brings keys, but not the Roles Anywhere
  marker, which `resolveCredentials` checks before the whole chain. As run, the sign-in fails
  with a message that blames the set; with an identity saved for a bucket of the same name it
  would sign the set's requests, not run. No guide tells anyone to export the marker, so low.
  Failing test in
  [src/lib/auth.adversarial-shell-marker.test.mjs](../src/lib/auth.adversarial-shell-marker.test.mjs),
  Windows 11 and WSL2.
- **An error reply the SDK can't parse that shows a token header crashes s3cab's error
  report** (read of [#524](https://github.com/allens/s3cab/pull/524)). The SDK keeps such a
  body on the error as `$responseBodyText`, a read-only field, and `redactFields` in
  `src/lib/error.mjs` assigns the redacted text to it. That `TypeError` is thrown inside the
  top-level `catch` in `src/s3cab.mjs`, so Node's dump of it replaces `ERROR: …`, under
  `S3CAB_DEBUG` too. No token is printed. Run against a stand-in server whose error page lists
  the request's headers; a real `SignatureDoesNotMatch` reply cut off mid-body should do the
  same, not run. Loud, low. Failing tests in
  [src/lib/error.adversarial-readonly-field.test.mjs](../src/lib/error.adversarial-readonly-field.test.mjs),
  Windows 11 and WSL2.
- **An overwritten file keeps its group's permission bits but not its group** (read of
  [#527](https://github.com/allens/s3cab/pull/527)). `writeFileAtomic` in
  `src/lib/atomic-file.mjs` gives the temp the old file's mode, and the temp is a new file,
  in the restoring user's own group or the folder's. So a file `0640` for one group comes back
  `0640` for another: the old group is locked out, and where users share a primary group,
  that group can now read it. By reasoning, never wider than what the code before #527 left
  under the same umask. Failing test in
  [src/lib/atomic-file.adversarial-group.test.mjs](../src/lib/atomic-file.adversarial-group.test.mjs),
  WSL2 on ext4; it skips on Windows and for a user in no second group. macOS not run.
- **A leftover temp, once backed up, is reported restored and then removed** (read of
  #512/#513). `writeFileAtomic` removes whatever holds the temp's name before it writes, and the
  walk backs such a file up like any other. Since #513 a temp can outlive its run as a second hard
  link to the restored file (measured on Windows, with a holder that doesn't share delete), and an
  in-place restore then backs it up. NTFS lists a leading `.` first, so the temp's row lands first
  and is removed when its file lands: both read `restored`, one file is on disk. On a network
  share the real file isn't restored at all. What is lost is s3cab's own leftover; the report is
  wrong.
- **A file that arrives during its download and is gone a moment later is reported `skipped`,
  exit 0, with nothing on disk** (read of #512/#513). The `DestinationExistsError` branch of
  `restoreTargets` maps everything that isn't a folder or a file of this run's to `skipped`,
  nothing included. The window is microseconds.
- **One folder named twice in a set under two spellings isn't caught as an overlap** (read of
  #512/#513), so the snapshot holds every file twice: `walkDirs` in `src/lib/walk.mjs` stops only
  when it builds one path twice. Measured for `\\wsl.localhost\Ubuntu` and
  `\\wsl.localhost\ubuntu`, and `C:\…` with `\\localhost\C$\…`.
  [guide/format.md](../guide/format.md) says "a link, a junction or a difference in case can't
  make one directory two"; the second case is two server names, which it doesn't cover. An
  in-place restore reports the second row `skipped`, exit 0, where the spec says it "collides or
  restores twice"; nothing is lost. Unmeasured, a third: a Linux mount that ignores case and
  gives its folders one inode number (0 on some SMB and FUSE mounts). There `realPath` in
  `src/lib/walk.mjs` can't tell which folder `PHOTOS` is, so it keeps the name as typed:
  `Photos` and `PHOTOS` stay two, and in a set naming `PHOTOS` a link to `Photos/x` gets an
  `#error` row as outside the backup.
- **A link to a `.s3cab` folder, or into s3cab's home, typed in another case counts as backed
  up** on a Linux disk that ignores case (review of
  [#520](https://github.com/allens/s3cab/pull/520)). glibc's `realpath` keeps `.S3CAB` as
  typed, `backupMatcher` in `src/lib/walk.mjs` compares `.s3cab` and the home's path exactly,
  and `checkLink` rechecks with the disk's spelling only a target that seems outside.
  `walkFiles` skips the real folder, so the file the link points to is in no snapshot and no
  `#error` row says so. Unmeasured; rare.
- **A resumed restore on a mount that numbers every file 0 calls each existing file a
  collision** (review of [#521](https://github.com/allens/s3cab/pull/521)). `occupant` in
  `src/lib/restore.mjs` knows a file this run wrote by device and inode, and some SMB and FUSE
  mounts give every entry inode 0. Once the first file lands, every destination already there
  matches it: `collided`, exit 1, instead of `skipped`, and `--overwrite` replaces none. Loud,
  and nothing is lost. Unmeasured.
- **Zero bytes after a snapshot's gzip stream are mostly refused, where
  [guide/format.md](../guide/format.md) says they're ignored** (read of #512/#513).
  `readSnapshotFile` and `parseCompressedSnapshotStream` in `src/lib/snapshot-file.mjs` accept the
  padding only when it ends inside the chunk the stream ended in; otherwise a raw `ABORT_ERR`,
  `ERR_STREAM_PREMATURE_CLOSE` or `ECONNRESET`. Loud, and padded snapshots come only from a block
  or tape copy of a bucket.
- **A holder's pair is deleted when the endpoint alone changes** (review of
  [#525](https://github.com/allens/s3cab/pull/525)). The pair is kept per set, in
  `~/.s3cab/sets/<set>/claim`, but the endpoint comes from the shell when the set's env names
  none, and `assertHeld` in `src/lib/set-marker.mjs` deletes the pair on any mismatch. A shell
  that exports `AWS_ENDPOINT_URL` for a local server with a bucket of the same name makes a
  `backup` read that server's missing `.info` and delete the real pair; back on AWS the
  machine must take its own set over. guide/format.md says to key the pair by set, bucket and
  endpoint. Unmeasured.
- **`provider` shows and guards only the endpoint a set's own file names** (review of
  [#545](https://github.com/allens/s3cab/pull/545)). `readProviderConfig` in
  `src/lib/provider.mjs` reads the set's `env` alone, but requests go wherever the S3 library
  resolves, `endpoint_url` in `~/.aws/config` included (`customEndpoint` in `src/lib/s3.mjs`).
  So a set whose `AWS_PROFILE` names a profile with an `endpoint_url` shows no endpoint in
  `provider`, while `backup` writes `@SET ENDPOINT` for it. And `provider --roles-anywhere`
  refuses a custom endpoint only when the set's file names one: with `[default]` pointed at R2,
  the next backup signs with Roles Anywhere credentials and sends them to R2. Not run.

- **A landed file removed before restore reads it back aborts the run with a raw `ENOENT`,**
  from the `lstat` in `restoreTargets` (`src/lib/restore.mjs`) that records the file's device and
  inode, rather than a per-file report. Needs something else writing in the output folder, and it
  is loud, so low.
- **In-place restore on Linux takes a `//server/share/x` row as absolute** (`isAbsolute` is true),
  where the refusal message promises it wouldn't be. `mkdir //server/share` fails `EACCES` for a
  non-root user and aborts the run; as root it would write under `/server/share/`. Exit nonzero.
- **A deleting machine's fast clock, or an `upload --snapshot` of an old snapshot, makes a later
  real loss read as deliberate.** A `#deleted` row explains an absence when its instant is later
  than every referencing snapshot's `START`, so a row dated after a backup that stored the
  content again — `delete` from a clock 10 minutes fast, then the holder's `backup` of the same
  file at true time +5; or an old snapshot uploaded after the delete — covers that object for
  good: lost afterwards, `verify` says "deleted … expected, not damage", exit 0, and `restore`
  exits 0 without it (the control at +15 reads `missing`). A `delete` whose DELETE pass fails
  after its record is written leaves the same shape, a row for a present object. So does
  forgetting the snapshot that ruled a row out, with no clock wrong (read of deletion and
  verify): delete, back the file up again, forget that newer snapshot, and the row explains
  the older snapshot's reference again, to an object that is stored
  (`explainingDeletions` in `src/lib/referenced.mjs` asks only the snapshots in the bucket now;
  run as a unit test of it with `verifySet`). `restore` asks only the snapshot it restores
  (`recordFor` in `src/lib/restore.mjs`), so it calls that loss deliberate even while the newer
  snapshot is there and `verify` calls it missing. And with such
  a row, the object need not be lost: since [#535](https://github.com/allens/s3cab/pull/535)
  `restore` takes any 404 on its fetch for a miss, so a proxy's 404 page for an object the
  bucket holds restores nothing, reports the file deleted on purpose and exits 0, where it
  used to stop the run
  ([test/model/model.adversarial-404.test.mjs](../test/model/model.adversarial-404.test.mjs)).
  [guide/format.md](../guide/format.md) and
  [ADR-0064](../docs/adr/0064-path-scoped-delete-deletion-record.md) say so; the fix is the
  record saying when content was stored again — a format change, open pre-1.0. Pinned as a
  `todo` in
  [test/model/model.durability-audit.test.mjs](../test/model/model.durability-audit.test.mjs).
  Run in the model tier, Windows and WSL.
- **A UTF-16 `exclude.txt` with LF endings silently matches nothing.** It is read as UTF-8, so
  every pattern is NUL-laden garbage: no `#excluded` row, exit 0, `tree --excluded` says "Nothing
  was excluded", and the `@CLIENT EXCLUDE` rows record the garbage. Nothing on the read path
  recognizes UTF-16 or a NUL. With CRLF endings the same file is refused, but only because the CR
  trips `unusableExcludeError`, whose message shows the patterns as spaced characters and advises
  writing `?`. Run on Windows and Linux.
- **A trailing `# comment` on a pattern line is part of the pattern.** `top.log # keep this out`
  matches nothing, silently. [guide/exclude.md](../guide/exclude.md) says only that lines starting
  with `#` are comments, so this is documented by implication. It is listed because a pattern a
  user reads as right does nothing, and no `#excluded` row is there to miss. Run on Linux.
- **`setup` accepts a member directory whose path holds a tab or a CR**, and every `backup`
  then refuses it. An LF splits the entry in `dirs.txt`, and a leading or trailing tab or CR
  is trimmed off, naming a different folder. Loud, so low.
- **`upload --dir` on a folder a snapshot can't name gives the wrong advice.** It doesn't meet
  `backup`'s member-directory check. A folder whose name holds a tab gets the per-file error,
  listing every file under it and suggesting a rename of those files or an exclude pattern,
  neither of which helps. A folder reached through a link whose real path has no UTF-8 form
  fails on a raw `ENOENT` from `scandir`. Loud, and only a seed, so low. Run in WSL.
- **A deletion record numbered past 2^53 is misread, and misnumbers the next one.**
  `listDeletionRecordFiles` and `writeDeletionRecord` in `src/lib/deletion-record.mjs` carry
  `<n>` as a `Number`. Reading, a larger `<n>`, or one from 1e21 up, which prints as `1e+21`,
  rebuilds as another key: its GET misses, the record counts as invalid, and the hashes it
  lists read as `missing`, exit 1. Writing is worse. Next to a record at exactly 2^53, `i++`
  never passes 2^53, whose PUT is refused, so `s3cab delete` sends PUTs forever. Next to one
  from 1e21 up, the new record lands at `objects.deleted-1e+21.tsv`, which no reader lists, and
  the objects it records are deleted with nothing to explain them: restore and verify report
  them as damage. Only a hand-placed key gets there. Unmeasured.
- **`backup` can give one path two rows**, which [guide/format.md](../guide/format.md) says
  stops the run. `walkDirs` in `src/lib/walk.mjs` checks only file paths for repeats, and
  stops at the first kept file it reaches twice. So a member directory walked twice, named
  twice or nested in another and not left out of its walk, writes its `#excluded` and
  `#error` rows twice when it holds no kept file: `walkDirs([d, d], ["*.tmp"])`, with no
  kept file in `d`, returned one `#excluded` path twice and one junction's `#error` path
  twice. Patterns match relative to each member directory, so one walk can also keep a file
  the other leaves out: with `/a` and `/a/b` in the set and `*.tmp` excluded, `/a`'s walk
  keeps `/a/b/x.tmp` and `/a/b`'s gives it an `#excluded` row, so a file row and a `#` row
  share one path, nothing thrown. And `errorLine` and `writeSnapshot` in
  `src/lib/snapshot-file.mjs` spell out a tab, CR or LF in a `#` row, so a link named `x<TAB>y`
  beside a real `x␉y` gives two rows one path, where the link gets an `#error` row (its target
  outside the backup) or is left out. A reader restores the same files either way.
  The repeated directory was run on Windows; the other two cases are from the code.
- **A restore onto a drive this machine lacks blames every name.** On Windows `mkdirSync`
  there fails `ENOENT` (`Q:\out\C\a`, measured), which `isRefusedName` in
  `src/lib/restore.mjs` takes for the disk refusing the name. So `--output` on a missing drive,
  or restoring in place a backup from a drive this machine lacks, reports every row as a name
  the destination won't create, exit 1, instead of stopping on the first. Nothing is written.
  The full restore wasn't run.
- **A restore onto FAT or exFAT on Linux stops at the first name the disk refuses** (found in
  passing by the read of 2026-12-04, not in a fix it read). A name holding any of `: ? * | " <`
  or a backslash gets `EINVAL` there, from the landing's `rename` or from `mkdir`, and
  `isRefusedName` in `src/lib/restore.mjs` counts only `ENOENT` and `ENAMETOOLONG`. So the
  error is thrown raw and every file after it is left unrestored, where the name should be
  reported and the rest restored. Loud. Failing test in
  [test/model/model.adversarial-refused-name.test.mjs](../test/model/model.adversarial-refused-name.test.mjs),
  which skips unless `TMPDIR` is on such a disk; run in WSL2 on loop-mounted vfat and exFAT
  images.
- **A user or machine name holding a CR or LF goes into `.info` and locks as it is.**
  [guide/format.md](../guide/format.md) says to write them as `␍` and `␊`, as snapshots and
  deletion records do through `showControlChars`, but `formatInfo` in `src/lib/set-marker.mjs`
  and `formatLock` in `src/lib/locks.mjs` take `userAtMachine` raw. A Linux host name can hold
  an LF (`sethostname` in an unprivileged namespace, measured), and `OWNER` and `BY` are then
  cut at it when read: s3cab still matches its own pair, but never takes its own dead locks
  for its own, so never removes them. Rare, and on the safe side.
- **A restore writes through a volume mounted on a folder in `<output>`**, which
  [guide/format.md](../guide/format.md) counts as a junction, so in the way. `linkedFolder` in
  `src/lib/restore.mjs` asks `lstatSync(…).isSymbolicLink()`, and libuv's Windows `lstat`
  (`fs__readlink_handle` in `src/win/fs.c`) takes only a junction to `\??\<drive>:\` for a
  link: one to `\??\Volume{GUID}` it reads again as a plain folder. Each file under the mount
  lands on the mounted volume, exit 0. From libuv's source, unmeasured: mounting a volume
  needs an administrator.
- **`cleanup --force` deletes every object in a bucket that names no set** (read of deletion
  and verify). `planCleanup` in `src/lib/cleanup.mjs` refuses over a set with no snapshots only
  while a marker, a folder or s3cab's config copy still names the set. Once everything under
  `snapshots/` and `.s3cab/` is gone and `objects/` isn't, as a lifecycle rule on the wrong
  prefixes or a copy of `objects/` alone leaves a bucket, nothing is referenced and nothing
  refuses, so a scheduled `cleanup --force` deletes the store. Until then each holder could
  publish its local snapshots again with `upload --snapshot`. `verify` calls the same bucket
  "nothing to verify" and exits 1; `cleanup` has no such rule. A bucket seeded with
  `upload --file --bucket` before its first set is the same state. Run as a unit test of the
  command: three stored objects and no set, all three deleted.
- **Two `forget` runs that cross each count the other's snapshots as keeping the content**
  (read of deletion and verify). `forget` in `src/commands/forget.mjs` reads every set's
  snapshots once, before its prompt, takes no lock and lists nothing again before it deletes.
  Two holders whose sets share content, forgetting at about the same time, are each shown
  little or nothing unrestorable, since the other set still references it; after both answer
  `y` nothing does, `cleanup` deletes it, and each audit record says the removal cost
  nothing. The gap is as long as the prompt sits. From the code, not run.
- **`verify` reports missing files on a sound repository when a `cleanup` crosses it** (read of
  deletion and verify). `verify` in `src/commands/verify.mjs` never reads `scanBucket`'s
  `invalidRecords`. A compaction between its listing of the deletion record and its read
  takes a listed file away, the rows are lost to that run, and every deliberately deleted
  file is reported `missing`, exit 1. A `forget` and a `cleanup` between its read of a
  snapshot and its `objects/` LIST do the same for that snapshot's files. A second run is
  clean, and nothing in the first names the cause. A damaged record file is as quiet: its
  refused rows turn their files into `missing` and the report doesn't say the record is why.
  No run passes over damage. From the code, not run.
- **A `forget` that fails part-way leaves no audit record** (read of deletion and verify).
  `forget` in `src/commands/forget.mjs` writes the record after its delete loop and after
  `takeOut`. When a later delete or the retire throws, the snapshots already deleted are gone,
  the set's folder holds no `forget-unrestorable-<timestamp>.txt`, and the error names no
  snapshot; the next run's "Snapshot 'X' is not backed up" is the first the user hears of it.
  Run as a unit test of the command, the second delete failing.
- **`cleanup` deletes a key under `objects/` that isn't a hash, and counts it an orphaned
  object** (read of deletion and verify). `listStoredObjects` in `src/lib/objects.mjs` yields
  every key under the prefix, and one that isn't a lowercase SHA-256 can never be referenced:
  `objects/README.txt`, `objects/tmp/part-1`, an uppercase key another tool wrote. Under
  `snapshots/<set>/`, `removeRemoteSet` leaves a key s3cab didn't write and names it. Run:
  `planCleanup` returns all three.

The list must reach zero before a release to `latest`, at which point this file is deleted
rather than kept empty. Anything found before Issues open goes back in the list here.
