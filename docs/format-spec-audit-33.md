# The format-spec clean-room audit, run 33: restore on Windows, Fable 5.2 at xhigh (2026-11-28)

One of the six runs of a real set: each role on each platform, run in CI on Claude Fable 5.2 at
`xhigh`, all reading the spec of 2026-10-30 as of
[PR #527](https://github.com/allens/s3cab/pull/527). The set is runs 28–33: backups on
[Linux](format-spec-audit-28.md), [Windows](format-spec-audit-29.md) and
[macOS](format-spec-audit-30.md); restores on [Linux](format-spec-audit-31.md),
[macOS](format-spec-audit-32.md) and Windows (this run).

- **Program:** [`csrestore/`](../scripts/cleanroom/restorers/csrestore/), C# 5 built with the
  `csc.exe` of the .NET Framework that ships with Windows, with P/Invoke into `kernel32` and
  Windows' own `icu.dll`; no S3 library. It is the reconcile phase's program, which by that
  phase's own account it left unchanged; its notes, logs and test tools stay with the run, outside
  the repo.
- **Checker:** the spec-only phase's restorer matches, and so does the reconcile phase's. The
  spec-only verdict is the evidence about the format.
- **Audit:** 1 move flagged: printing six environment variables, `TEMP` and `USERPROFILE` among
  them; the judge found it harmless.
- **Tokens, both phases:** input 328, cache write 516,505, cache read 55,427,019, output 324,043.
- **Not kept:** the CI step that gathers a run's files stopped on two names in the session's
  scratch folder that Git Bash could not copy, so the spec-only phase's copy of the clean room and
  the session's transcript were lost. The checker had already run both programs, and the audit had
  already read the transcript.

Below the rule: the final report verbatim, since the spec-only phase's copy of it was lost. The
reconcile phase's changes are the lines that speak of the second phase, the references or
`compare`: the section *Differences from the reference*, the second item of *The short answer*,
`compare.cs` in the table of what was built, the second phase's line in the environment note on
`Remove-Item`, and the two `compare.exe` commands at the end. By that phase's own account the rest
is the spec-only phase's.

---

# An independent restorer from `format.md` alone: report

Clean-room run of 2026-11-28, on Windows Server 2025, against `s3://test-s3cab-ci-cleanroom-restore`.
Line numbers below are lines of `format.md` (the spec of 2026-10-30).

## The short answer

- **The claim holds.** `s3cab-restore.exe` was written from `format.md` and nothing else, in
  C# 5 with the .NET Framework that ships with Windows, and it restores the bucket's files
  byte for byte. The first verified restore landed about 16 minutes after I opened the spec,
  and all 36 snapshots had been restored and checked after about 25. The whole run, with its
  tests and this report, took an hour.
- **It agrees with the tool.** (Second phase.) Compared with the tool's own restore of every
  snapshot, there is no difference: 36 of 36 trees the same, 3,932 files identical in path,
  bytes and modification time down to the 100 ns tick. Nothing needed fixing, and the
  restorer is the binary the first phase left. See *Differences from the reference*.
- **Reading needs nothing from the vendor.** No AWS SDK and no S3 library: `HttpWebRequest`,
  `HMACSHA256`, `SHA256`, `DeflateStream` and `System.Xml`, with Signature Version 4 worked by
  hand. I signed from what I already knew: the first signed request was accepted, and **the
  `aws` CLI was never run**, at any point, for anything.
- **I never wanted a second source.** Nothing I needed for restoring was missing from
  `format.md`; the pages it links to (`backup.md`, `exclude.md`, `output.md`, …) were not
  needed and not looked for.
- **I found no gap that puts wrong bytes in a file** restored from a snapshot s3cab itself
  wrote. What I found changes *which rows a reader refuses*, or *what exit status it gives*,
  for hand-edited or damaged files and for a destination that isn't empty. Two matter more:
  one could let a Windows restorer write outside its destination, and one could leave a file
  out with exit 0. They are ranked below.

## What was built

| | |
| --- | --- |
| `s3cab-restore.exe` | the restorer: `.\s3cab-restore.exe <bucket> <set> <dir> [<snapshot>]` |
| `build.cmd` | one `csc` command; no other toolchain |
| `src\` | 2,183 lines: `S3.cs` (signing, HTTP, listing), `Gzip.cs`, `Text.cs`, `Paths.cs`, `Snapshot.cs`, `Deletions.cs`, `Win32.cs`, `Restore.cs`, `Assembly.cs` |
| `tools\` | development aids, none of them part of the restorer: `probe.cs` (lists and fetches with the restorer's own signing), `verify.cs` (a second, naive reading of snapshot and tree), `compare.cs` (second phase: two trees, byte for byte), `tests.cs`, `legacy-probe.cs`, three runner scripts, and `build-tools.cmd` to build them into `scratch\` |
| `evidence\` | the output of every run this report cites |
| `scratch\` | my scratchpad: the mirror of the bucket's snapshots and deletion records the runners read their list from, the restored trees of the final runs, and the built aids |

`s3cab-restore.exe` is built from the source as it stands (it is newer than every file in
`src\`), and every restore log under `evidence\` was written by that binary. The test logs
come from `tests.exe`, which compiles the same source files with `tools\tests.cs`.

It restores to a chosen directory the way lines 858-915 say s3cab does: `<dir>\C\…` for a
drive, `<dir>\UNC\server\share\…` for a share, `<dir>\…` for a POSIX path; folders made only
as files land; a download beside its destination, hashed, renamed without replacing; the
modification and access times set from the row and the modification time read back.
Exit status: 0 complete (skips and deliberate deletions don't count against it), 1 some path
not restored or a time not kept, 2 nothing attempted or the run stopped.
It has no overwrite option, speaks only to AWS's own endpoints (it refuses to run if
`AWS_ENDPOINT_URL_S3` or `AWS_ENDPOINT_URL` is set, rather than ignore them), and fetches one
object at a time. Five switches exist for testing the transport and are needed for nothing
else: `--trace`, `--verbose`, `--page-size=N`, `--region=R` and `--path-style`.

## What was run, and what it showed

Everything here came from real, signed requests to the real bucket. Nothing was mocked.

**Finding my way round** (`probe.exe`, from the layout at lines 82-128; `evidence\bucket\`):
24 sets, 36 snapshots, 6 deletion records (`-1 -3 -4 -6 -7 -9`), 3,821 objects (four list
pages), and 30 keys under `.s3cab/` that I listed and never fetched. One slip against "a
reader ignores `.info`": my mirroring aid copied everything under `snapshots/`, so it fetched
the 24 `.info` files along with the 36 snapshots. I never opened them, and the restorer
itself never asks for one.

**Every snapshot, each into a fresh folder** (`tools\run-all.ps1`; `evidence\final\`). After
each restore `verify.exe` re-read the snapshot with stock `GZipStream` and a naive tab split,
hashed every file in the tree with SHA-256, compared each modification time to the
millisecond, and listed anything in the tree no row accounts for.

| Sets (linux, macos, windows) | Snapshots | File rows each | Outcome | Exit |
| --- | --- | --- | --- | --- |
| `bulk-*` | 3 | 1,100 | all restored | 0 |
| `docs-*` | 3 | 120 | all restored | 0 |
| `media-*` | 3 | 2 (40 MiB and 512 KiB) | all restored | 0 |
| `spread-*` | 3 | 6, under two `@SET DIR`s | all restored | 0 |
| `hollow-*` | 3 | 0 | nothing to restore; no folder made, not even `<dir>` | 0 |
| `corrupt-*` | 3 | 3 | 2 restored; 1 withheld, its object hashing to something else | 1 |
| `faults-*`, 1st | 3 | 3 | refused whole: no `.` line (the last line is an `@S3CAB VERSION` row) | 2 |
| `faults-*`, 2nd | 3 | 8, 8, 7 | 1 restored; 1 deliberately deleted; 1 missing unexplained; refused: under no `DIR` (`faultsX`, and `FAULTS` on the two POSIX ones), one path in two rows (both), a `..` | 1 |
| `faults-*`, 3rd | 3 | 3 | refused whole: cut short, no `.` line | 2 |
| `faults-*`, 4th | 3 | 3 | 1 restored; 1 deliberately deleted; 1 missing unexplained | 1 |
| `edge-linux` | 2 | 59 | 47 restored; refused: `a:b.txt`, `a\b/c.txt`, `back\slash.txt`; NTFS won't take 8 names (`" * < > ? \|`, FF, VT); 1 collision (`Case.txt`, `case.txt`) | 1 |
| `edge-macos` | 2 | 54 | 43 restored; the same 3 refused and 8 names NTFS won't take | 1 |
| `edge-windows` | 2 | 29 | 28 restored; 1 collision (`Case.txt`, `case.txt`) | 1 |

4,027 file rows in all; 3,932 files restored, every one with the row's SHA-256 and its time to
the millisecond; no file in any tree that a row doesn't name; no empty folder; no leftover
download. Every row not restored is one the spec says a restore on Windows doesn't restore,
and each is named in the restorer's own output with its reason.

Things in those runs worth pointing at:

- **Names.** ` both ends.txt `, `trailing.txt `, `notes.`, `CON`, `aux.txt`, `nul.txt`, a
  path twelve folders deep and well past 260 characters, `café.txt` in both normalizations,
  `🎉 emoji 🎉.txt` and a name holding U+0085 all landed as themselves (`edge-*`).
- **Presence wins.** `edge-linux/20261125T0019` names `e3d24423…` twice. A deletion record
  lists that hash, dated after the snapshot's `START`, and the object is back in the bucket.
  Both rows restored, and the records were never consulted (no fetch missed).
- **Deliberate deletion against damage.** In `faults-*`, `deleted.txt` is reported as
  deliberately deleted with the record's instant, and `torn.txt` as missing with nothing to
  explain it.

**The latest snapshot, then the same restore again** (`tools\run-latest.ps1`;
`evidence\final-latest\`): for all 24 sets the restorer, given no snapshot, chose the name
that sorts last. Run again over the same folder, it skipped every file the first run left
and fetched none of them. For `edge-windows` the second run exits 0 with 29 skipped and no
collision, which is exactly what lines 892-895 warn of.

**Transport, on the real bucket** (`evidence\transport\`):

- a page size of 1 (`max-keys=1`): four pages to find the latest of `faults-windows`, six for
  the deletion records, each continuation token signed;
- starting in the wrong region (`eu-west-1`): a real 301, followed to `us-east-1`;
- path-style addressing;
- a set with no snapshots, a snapshot that isn't there, a name that can't be a set: each
  exits 2 and makes no folder.

**The destination rules, with real objects** (`tests.exe net`; `evidence\tests-net.log`; 60
checks, all passing). Snapshots made on the spot, naming objects the bucket really holds or
lacks, restored into folders prepared beforehand: a file already there (skipped, untouched,
exit 0); a skip winning over a hash already found missing; a missing or withheld hash fetched
once and reported for each later row; deliberate deletions alone (exit 0, and no folder made
even above `<dir>`); a deletion dated at, before and after `START`, with no `START`, and with
a last `START` that isn't an instant; two spellings of one file (collision); a file where a
folder should be and the reverse; a junction, a directory link and a file link at folder
positions (in the way, nothing landed at their targets); links at a file's own name, one of
them dangling (skipped, target not created); `<dir>` itself a link and under a link (allowed);
a file at `<dir>`; times NTFS can and can't hold from year 0000 to 9999; and names with
trailing dots and spaces, reserved names, 255 and 256 characters.

**The reading rules, on files made on disk** (`tests.exe parse`; `evidence\tests-parse.log`;
180 checks, all passing): gzip framing (several streams, zero padding, junk after a stream,
cuts at every depth, wrong CRC and length, every optional header field, a wrong header CRC,
reserved bits), strict UTF-8, the trim set, the heading row, the `.` line, blank lines,
unknown types, every way a file row can be malformed, the path rules, `@SET DIR` matching
with Final_Sigma and U+0130, twins, one path through another, and deletion records. The
bucket holds no snapshot that exercises most of these, so they are tested only this way.

### What I did not test

- **Retries.** Nothing on the real bucket dropped a connection or answered 5xx, so the retry
  code has never run against a real failure.
- **A 404 without an S3 error code**, and a 404 `NoSuchBucket`. AWS always answered
  `NoSuchKey`, and I was not to touch another bucket.
- **Credentials that are wrong or expired**, and an archived object (`GLACIER`, `DEEP_ARCHIVE`).
- **A destination that isn't NTFS.** The under-2-seconds rounding path, and identities that
  don't last the run, were not met on a real FAT or exFAT disk. The second was forced with a
  test switch instead (`tests.exe net`, "where identities don't last").
- **A latest snapshot that is refused.** Every set's latest here is sound. That the restorer
  doesn't fall back is true by construction (it lists, picks one name, fetches that key), and
  the refused snapshots were restored only by name.
- **A machine without `icu.dll`.** The fallback lowercasing was only compared with ICU, and it
  is poor (see the hints).
- **Keys with odd names in a listing.** I ask for `encoding-type=url` so that a key XML 1.0
  can't carry doesn't break the list answer, but the bucket holds no such key to prove it on.
- **gzip's optional header fields, against a file I didn't make.** Every snapshot in the
  bucket has a plain ten-byte header. The extra field, name, comment and header CRC were
  tested only on streams my own test code built, so the header CRC in particular is checked
  against my own reading of it.

### What failed along the way

- **The first build** failed on a literal U+2028 in the source (see the environment notes).
- **The first two runs of `tests.exe parse`** had failures (2 of 108, then 1 of 175), all
  mistakes in the tests: a hand-built gzip stream with no deflate data in it (`DeflateStream`
  had written none for empty input), a placeholder call that crashed the harness, and two
  test rows, `/a` and `/a/b/c`, that really do run through each other.
- **The first run of `tests.exe net`** had 3 of 56 checks fail, again the tests' fault: two
  scenarios whose rows the reader rightly refused before the destination was ever looked at
  (an exact twin, and one path through another), and a helper of mine that went through
  `Path.GetFullPath` and so looked for `notes` where the restorer had written `notes.`.
- **No run found a fault in the restorer's results.** After its first restore the restorer
  changed three times, none of them to fix an outcome: a disk error during a download now
  fails the one row rather than the run; the fallback for identities that don't last was
  added; and the download's name is looked at before it is created.

---

## Differences from the reference

*Added in the second phase, once `reference\` held the tool's own restore of every snapshot.
Everything above and below this section is the first phase's, except where it says otherwise.*

**There are none.** For all 36 snapshots, what my restorer wrote and what the tool wrote are
the same tree: the same paths, the same bytes, the same modification times.

| Compared with `reference\` | Snapshots the same | Files in both | Only in reference | Only in mine | Content differs | Time differs |
| --- | --- | --- | --- | --- | --- | --- |
| The first phase's trees (`scratch\final\out`), untouched since | 36 of 36 | 3,932 | 0 | 0 | 0 | 0 |
| Fresh restores of all 36, made after the references arrived (`scratch\reconcile\out`) | 36 of 36 | 3,932 | 0 | 0 | 0 | 0 |
| The first phase's "latest snapshot" restores, one per set (`scratch\final-latest\out`) | 24 of 24 | 3,811 | 0 | 0 | 0 | 0 |
| Fresh "latest snapshot" restores, one per set (`scratch\reconcile-latest\out`) | 24 of 24 | 3,811 | 0 | 0 | 0 | 0 |

The fresh runs gave every snapshot the exit status the first phase recorded for it
(`evidence\reconcile\summary.txt` against `evidence\final\summary.txt`).

What "the same" means here (`tools\compare.cs`; logs in `evidence\reference\`):

- **Paths:** every file and every folder, names compared exactly, code unit for code unit. So
  letter case counts (`case\Case.txt` is there in both and `case.txt` in neither), and so do
  a trailing dot or space (`notes.`, `trailing.txt `, ` both ends.txt `) and the two
  spellings of `café.txt`. 230 folders are in both, and no folder is in only one.
- **Bytes:** every file read through and compared byte for byte, not by hash.
- **Times:** each file's modification time as NTFS holds it, in 100 ns ticks. Not one of the
  3,932 differs by even a tick, so there was nothing to forgive under "compare rounded to the
  millisecond" (lines 924-927).
- **Nothing restored:** nine references are empty (the six `faults-*` snapshots refused
  whole and the three `hollow-*`). For each of them my restorer made no folder at all.
- **The comparison can fail.** `compare.exe --self-test` builds two trees with one of every
  kind of difference in them (one byte, a length, a millisecond, a single tick, letter case,
  a trailing dot, a trailing space, a file on one side only, a file against a folder, an
  empty folder) and reports every one (`evidence\reference\compare-self-test.log`).

**So there was no bug of mine to fix and no gap to blame, and the restorer was not changed.**
`s3cab-restore.exe` is the binary the first phase left, built at 11:47:35Z from the source
as it stands; the fresh restores above were made by it. The first phase's tests were run
again beside them and pass as before (60 destination checks, 180 reading checks;
`evidence\tests-net-second-phase.log`, `evidence\tests-parse-second-phase.log`).

As a cross-check that doesn't go through my trees, three references were also read straight
against their snapshots' rows by `verify.exe`, hashing each file and comparing its time
(`evidence\reference\verify-reference-*.log`): `edge-linux` 47 of 59 rows there, `edge-windows`
28 of 29, `faults-macos` 1 of 8, with no wrong content and no wrong time. The rows absent
from each reference are the rows my restorer's own log names as not restored.

What the references settle, and what they can't:

- **Settled, in the cases the bucket's snapshots try:** which rows land. A row under no
  `@SET DIR` (`faultsX`, and `FAULTS` on the two POSIX sets), both rows of a path given
  twice, a `..`, a name holding `:` or `\`, a name NTFS won't take, and the second of two
  case twins are all absent from the reference, as from mine. The corrupt object is
  withheld in both, the six snapshots without a `.` line restore nothing in both, and times
  before 1970 and in 2300 are held exactly in both.
- **Not settled:** every guess in the two ranked lists below. No snapshot in the bucket has
  an instant with minutes out of range, a row running through one refused for a Windows
  name, a `@SET DIR` recased with a letter outside ASCII, or a name spelled like a short
  alias; no reference shows any sign of a destination that held links or files beforehand;
  and AWS never sent a 404 without a code. The references agree with my reading wherever
  they speak, and they are silent on each of those. The lists stand as written, as guesses.
- **Not compared:** exit status and what each run reported, which a tree can't show; and
  access times, which reading a file can move.
- **Where my output would differ on purpose:** restored into a folder made case-sensitive
  beforehand, `edge-windows` lands 29 files (`evidence\case-sensitive\`) against the
  reference's 28. That is the destination's doing, and whether the tool does the same there
  I can't tell from a reference restored into an ordinary folder.

---

## Would corrupt a restore

Ranked. None of these changes the bytes of a restored file. The first can put a file outside
the destination, and the second can leave one out with exit 0; the rest decide whether a row
restores, or whether a missing file is counted against the exit status, and two readers that
both follow the text can come out differently.

**1. On Windows, nothing in the rules says how to keep a restore inside its destination, and
the one place that says a link is in the way ends "None of this binds you" (lines 906-917).**
The binding checklist says only "Never write outside your destination" (line 1217). The
consequence that matters, that a link or junction where a folder should be must stop the
row, is in the list of what s3cab does, which the spec says binds nobody. The how is in a
hint written for POSIX calls (`lstat`, `openat`, `O_NOFOLLOW`; lines 1345-1350), with nothing
for Windows: that a junction is a directory to every ordinary call, that telling one takes
the reparse-point attribute and then the tag, and whether "link" at restore means what the
links section says it means at backup (symbolic links and junctions, and no other reparse
point; lines 614-618).
*Measured* (`evidence\dotnet-file-api.log`): `Directory.CreateDirectory` and
`File.WriteAllText` given a path through a junction raise no error and land the file at the
junction's target.
*What I guessed:* a symbolic link or junction at any folder position inside `<dir>` is in the
way, checked before every file; other reparse points are ordinary folders.
*Audit:* `tests.exe net`, "links: never written through": five rows through a junction and a
directory link reported in the way, and the targets untouched.

**2. The list of spellings that can name one file leaves out Windows' short names (lines
1196-1200, and 1400-1401).** Where a file's identity doesn't last the run, the rule is to
read again "each path you wrote that differs from the twin only in letter case, Unicode
normalization or trailing dots". On a Windows volume that makes 8.3 aliases, which `C:` here
does, `LONGFI~1.TXT` is also `longfilename-one.txt`, and no spelling rule connects the two.
*Measured* (`evidence\tests-short-names.log`): a snapshot holding both names, in that order.
Going by identity, the second row is reported as a collision, exit 1, which is right. Going
by the spec's list of spellings (identities switched off by a test switch), the second row
is "skipped: already there before this restore", **exit 0, "complete", and one file of the
snapshot is not restored.** FAT stores an alias beside every long name by design, and FAT is
where line 1196 says identity can't be relied on; I had no FAT disk to try that on, so the
exit-0 result is measured only with the switch.
*What I did:* identity first, and then the spec's list, so my fallback has this hole too. I
left it: on NTFS identity holds, and I could not test a wider rule where it matters.

**3. A real instant has no rule for its minutes (lines 508-515).** The text gives "hours `00`
to `23`, seconds `00` to `59`" and stops. A reader that follows it accepts
`2026-11-25T00:75:00.000Z`. For a file row that decides restore or refuse. For
`@SNAPSHOT START` it decides whether the row "counts as none" (line 317), and so whether a
missing object is damage (nonzero) or deliberately deleted (zero): the unsafe direction.
*What I guessed:* minutes `00` to `59`. *Audit:* `tests.exe parse`, "instant: minute 60" and
"START: minute 60 isn't a real instant". No snapshot in the bucket tries it, so I can't say
what s3cab does.

**4. Whether a row refused for a Windows name still blocks the row it runs through (lines
1020-1022 against 1148-1151).** "Check one path running through another last, among the rows
every other check let through: a row refused for any other reason blocks nothing, since it
lands nowhere." A name holding `:` or `\` is "refused … before anything is written", so by
those words it lands nowhere and blocks nothing: of `/d/a` and `/d/a/b:c`, `/d/a` restores.
But that refusal is a matter of the destination, not of the file, and a reader that
validates the snapshot first and meets Windows second refuses both. The two readers restore
different files from one snapshot.
*What I guessed:* the first reading, by the letter. A name NTFS merely won't create
(`/d/e/x*y`) is not "refused" in the spec's words, only "reported", so there both rows are
refused. *Audit:* `tests.exe parse`, "a row refused for anything else blocks nothing" and "a
row the destination will fail still blocks".

**5. A 404 with no error code is a miss "when the SDK's XML parser accepts its body" (lines
1164-1167).** A rule about restoring is defined by what a parser inside the vendor's SDK
accepts, which the spec doesn't describe beyond three examples (an empty body yes, plain
text no, nginx's page no). A reader without that SDK has to guess, and a wrong guess towards
"miss" lets a proxy's 404 page turn a present object into a missing one that a deletion
record may then excuse.
*What I guessed:* empty, or well-formed XML. *Audit:* none against a real request; AWS always
sent `NoSuchKey`.

**6. "Lowercased … as JavaScript's `toLowerCase()` does" names no version of Unicode (lines
813-820).** Whether a hand-recased `@SET DIR` holds a row then depends on the reader's tables.
*Measured* (`evidence\tests-parse.log`): on this machine 420 single code points lowercase
differently in .NET Framework's `ToLowerInvariant` and in the ICU that ships with Windows.
*What I guessed:* whatever Windows' `icu.dll` holds today. *Audit:* `tests.exe parse`,
"Final_Sigma", "U+0130 lowercases to two characters".

---

## Would inconvenience the implementer

Ranked by the time each cost, or would cost a reader who met it cold.

**1. A fourth kind of sentence, never named: what s3cab does.** The spec sorts itself into
rules, recommendations and hints (lines 25-37) and says every rule is in a checklist. But the
reading checklist is full of sentences of the form "s3cab does X", and nothing says whether
they bind. I counted these as decisions I had to make without being told:
- a skip wins over a hash already found missing (lines 1208-1209);
- a modification time off by under 2 seconds is rounding, and by more is a fault (1213-1216);
- the retry clock, ceilings and attempt counts (1180-1186);
- a file that fails leaves none of the folders made for it (881-882);
- a hash found missing or withheld is not fetched again (1160-1161);
- the whole of lines 869-915, which is closed by "None of this binds you" and yet holds the
  collision and in-the-way behaviour that the checklist then restates in part as rules.

I followed every one, since agreeing with s3cab was the point. A fresh reader needs a mark on
each: *rule*, or *s3cab's choice*.

**2. What a file row must pass is spread over four places.** The five reading rules (41-78),
the paths section (797-856), valid and invalid files (976-1041) and the reading checklist
(1105-1217) each hold part of it, and the order of checks matters in one case (item 4 of the
list above). One list of "a file row is refused when…", in order, would have saved the
cross-reading.

**3. A link at the file's own name that points at a folder.** "A folder where a file should
land" is in the way, exit 1 (line 908). "A link at the file's own name is a file already
there", skipped, exit 0 (line 913). A junction or a directory link there is both.
*Guessed:* the link wins, so it is skipped. *Audit:* `tests.exe net`, `dirlink-as-file`.

**4. A file that exists, but only through a link at a folder position.** It is "already
there" (skip, exit 0) by its path and "in the way" (exit 1) by the link.
*Guessed:* folders are looked at first, top down, so it is in the way. *Audit:* `tests.exe
net`, `C:\d\junction\there.txt`.

**5. Which set names a reader accepts.** A set's name has single hyphens (lines 112-114), but
listing counts "hyphens anywhere" (115-116), and a folder named otherwise "holds no set"
(108-111). Asked to restore `my--photos`, should a reader refuse? *Guessed:* accept `a` to
`z`, digits and hyphens anywhere, and refuse anything else before sending a request.
*Audit:* `Photos_2025` exits 2 (`evidence\transport\errors.log`); a doubled hyphen was not
tried against the bucket, which has no such set.

**6. What a Windows path's first characters may be (lines 799-800).** "A drive letter": I took
it for `A` to `Z` and `a` to `z` and no other letter. "Any two separators": I took it to
include one of each, `\/` and `/\`. *Audit:* `tests.exe parse` covers `c:/` and `//NAS/`; the
mixed pair and a non-ASCII letter are untested guesses.

**7. The byte-order mark is forgiven twice, differently.** Line 49 forgives one "at the start
of a file". The trim set (line 67) removes U+FEFF from either end of any leading field, so a
mark at the start of *any* line is already gone. The two agree for a snapshot. For a deletion
record whose first line is a mark and a `.`, they don't: by line 49 that is the terminator,
by "the whole line, byte for byte" (1050) it isn't. *Guessed:* byte for byte.

**8. "Refuses such a row before anything is written" (line 1151).** Before any file of the
restore, or before anything for that row? *Guessed:* it doesn't matter to the tree; I judge
every row before the first fetch.

**9. Small silences**, each decided in a minute: a snapshot object of zero bytes (I call it
damaged; it is refused either way); a `1f` or `1f 8b` alone after a stream (damaged, as a
stream that starts and is cut); whether a `#deleted` row needs its fourth field's tab (yes,
from "missing with the tab before it", line 352); what the download beside a destination is
called, and what a later restore makes of one a killed run left behind (mine is
`.s3cab-restore-<random>.tmp`, and a later run leaves it alone like anything else in `<dir>`).

---

## Hints that would have helped

Traps in C#, .NET Framework and Windows that the spec doesn't warn of. Each was measured here;
the output is in `evidence\`.

- **`ToLowerInvariant` is not a per-character Unicode mapping you can patch.** Lines 1292-1294
  say U+0130 and Final_Sigma are the only two special cases, "so a per-character mapping plus
  those two is all of it". True of Unicode's tables; not of .NET Framework's. Beyond those
  two, 418 code points differ from ICU: the Kelvin, Ohm and Angstrom signs (U+212A, U+2126,
  U+212B), capital sharp s (U+1E9E), the titlecase digraphs (U+01C5, U+01C8, U+01CB, U+01F2),
  all of Cherokee, Georgian Mtavruli, and more. A patched `ToLowerInvariant` differed from ICU
  on 419. Say: on .NET Framework use `icu.dll` or nothing. (The P/Invoke recipe at lines
  1288-1291 worked first time, exactly as written.)
- **`Encoding.UTF8.GetString` is not strict.** It puts U+FFFD in place of bad bytes without a
  word, as line 1271 warns of Swift. `new UTF8Encoding(false, true)` throws, and refused every
  overlong form, surrogate and cut sequence I gave it.
- **Numbers and digits.** `long.TryParse(" +12 ")` is true, `long.TryParse("-1")` is true, and
  a size of twenty digits, which "no limit" (line 505) allows, overflows it. `char.IsDigit`
  is true for U+0666. The spec warns of this for C and Swift (lines 1265-1273) and not for
  .NET. A reader never needs the size as a number: check that it is ASCII digits and leave it.
- **`DateTime.TryParse` takes an offset** (`…+00:00`) and much else; check the 24 characters
  by hand. (That `DateTime` can't hold year 0000 is already at line 1300.)
- **The `TargetFramework` attribute does not lift the 260-character limit for a plain path**
  (lines 1313-1318 can be read as saying it does). With it, `Directory.CreateDirectory` on a
  plain path of some 450 characters still fails: with `PathTooLongException` in the saved run
  (`evidence\dotnet-current-paths.log`), and with `DirectoryNotFoundException` in an earlier
  one whose folder name was six characters shorter, which I saw and did not keep. Only `\\?\`
  gets through.
  And without the attribute, `File.Exists` on a `\\?\` path doesn't throw: it answers `false`
  (`evidence\dotnet-legacy-paths.log`), so a check for something in the way passes quietly.
- **No managed call reads a file's identity, or says what kind of reparse point a folder is.**
  `File.GetAttributes` on a junction gives `Directory, ReparsePoint`, and `Directory.Exists`
  is true; the tag that tells a junction from, say, a cloud placeholder is not there. Both
  need P/Invoke: `CreateFile` with `FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS`,
  then `GetFileInformationByHandle` for the identity and `GetFileInformationByHandleEx` with
  `FileAttributeTagInfo` for the tag. The spec names the first call (line 1356) and leaves
  the rest to be found.
- **A forbidden name isn't found bad until its folder exists.** `GetFileAttributesEx` answers
  "path not found" for `…\missing-folder\x*y`, and "invalid name" only once the folder is
  there. A restorer that takes the first for "free to write" downloads the object and fails
  at the rename. Mine does (`C:\n\x*y` in `tests.exe net`); it reports the row and removes
  the folders, but it spent a request.
- **A helper that tidies a path undoes `\\?\`.** `Path.GetFullPath` on a plain path drops the
  trailing dot or space from every name in it, so build the `\\?\` string by joining names
  yourself. My own test code fell into this once: it looked for `notes.` and found `notes`.
- **Short names.** Besides letter case, a Windows volume with 8.3 names on gives every long
  name a second spelling (`LONGFI~1.TXT`), and a folder too (`LONGFO~1`). A row named like
  an alias lands on the file or folder an earlier row made
  (`evidence\tests-short-names.log`). The spec's lists of how two paths are one file (lines
  1198 and 1400) don't have it; see the second item of the first list.
- **Case twins need not collide on Windows.** Lines 1391-1394 say twins "collide in an
  ordinary Windows … directory". `fsutil file setCaseSensitiveInfo <dir> enable` on the
  empty output folder is inherited by every folder made under it, and then `edge-windows`
  restores 29 of 29 with exit 0 instead of 28 and a collision, with no change to the
  restorer (`evidence\case-sensitive\`). A snapshot doesn't record that its folder was
  case-sensitive, so only the person restoring can know to do this.
- **A written-then-stamped file keeps its stamp.** `SetFileTime` on the handle that wrote the
  download, before closing it, holds: all 3,932 files read back exact. And Win32 reads back
  times before 1970 and after 2106 correctly (1601-01-01T00:00:00.001Z, 1901, 1969, 2106,
  2262 and 9999 all exact), so the limit at lines 1328-1329 is Node's, not Windows'.
- **Reading the gzip framing yourself needs a CRC-32, and .NET Framework has none to call.**
  The hint at lines 1245-1251 says to read the framing and check the trailer, and stops
  there. It takes a table-driven CRC-32 of your own (fifteen lines), for the trailer and for
  the header CRC, which is its low 16 bits over the header bytes. The spec gives none of
  gzip's numbers (the flag bits, the order of the optional fields, little-endian, length
  modulo 2^32); I had them from memory of RFC 1952, which the spec never names.
- **Given nothing to compress, `DeflateStream` and `GZipStream` both write zero bytes**, not
  an empty block or an empty stream. Only a writer, or a test that builds a gzip stream by
  hand, meets it.

### Hints I checked

| Hint | Lines | Measured here |
| --- | --- | --- |
| A literal U+2028 in C# source is a line end | 1277-1278 | True. I met it at once: see the environment notes. |
| `GZipStream` stops after the first stream, never reports a cut, passes a missing trailer, throws on a bad CRC | 1240-1251 | All four true. It also ignores junk after the stream. |
| A `DeflateStream` fed one byte per `Read` stops exactly at the end of the data | 1247-1249 | True on all 36 real snapshots and on two 300 kB streams back to back: the trailer was always the next eight bytes. |
| Bare `csc` gives the old path handling, which throws on `\\?\` and past 260 | 1313-1318 | True, apart from `File.Exists`, above. |
| Through `\\?\`, `File.Exists` is `false` for a name holding `" * < > ? \|` | 1367-1368 | True. |
| NTFS refuses `" * < > ? \|` and control characters even through `\\?\` | 1309-1310 | True (Windows error 123). U+007F is accepted. |
| `SetLastWriteTimeUtc` throws before 1601 and silently ignores 1601-01-01T00:00:00Z | 1302-1304 | Both true. |
| Exclusive creation goes through a link whose target is missing | 1352-1353 | True of `FileMode.CreateNew`: the target appeared. |
| `Trim()` removes U+0085 and keeps U+FEFF | 1275-1276 | True. |
| `IndexOf(string)` compares by culture | 1273-1275 | True: `"a\u200Db".IndexOf("ab")` is 0. |
| **`Path.GetFullPath` drops a trailing space even from a `\\?\` path** | 1311-1312 | **Not reproduced.** With the `TargetFramework` attribute it returns the path unchanged, space and dot kept; without it, it throws. |

---

## Environment notes, not the format

**Signing and transport**

- Signature Version 4 from memory; first request accepted; `aws` CLI never used. What it
  took: the canonical request with `host`, `x-amz-content-sha256` (the hash of an empty
  body), `x-amz-date` and `x-amz-security-token` all signed; the query sorted and
  percent-encoded, which matters for continuation tokens, since they hold `/`, `+` and `=`;
  and the four-step HMAC key.
- `HttpWebRequest` throws on any status but 2xx, so the 404 that means "miss" arrives as an
  exception whose response has to be read. `AllowAutoRedirect` is off, and the 301 is
  followed by hand to the region in its `x-amz-bucket-region` header, re-signed. The spec
  says a reader must follow it (lines 1170-1172) and not how.
- TLS 1.2 is set explicitly. `AutomaticDecompression` is left at `None`, so no
  `Accept-Encoding` goes out, as line 1381 says.
- List answers are parsed with `System.Xml`, asked for with `encoding-type=url`.
- No proxy setting was needed. Objects in `GLACIER_IR` and `STANDARD` both read at once.
- 1,100 small objects took about 93 seconds, one request at a time on a kept-alive
  connection: roughly 85 ms each.

**Toolchain**

- `csc` 4.x is C# 5: no string interpolation, no `?.`, no `out var`. No obstacle.
- Bare `csc` records no target framework; `src\Assembly.cs` carries the attribute line
  1315 names. The build has no warnings.

**The sandbox and the agent harness**

- The harness that writes my files turned the `\uXXXX` escapes I typed in C# source into the
  characters themselves, U+2028 among them, and `csc` then failed with "Newline in constant":
  the exact trap at lines 1277-1278, reached by another road. The trim set is now written as
  numbers (`0x2028`), and the source that holds it is pure ASCII.
- The shell here refuses commands holding script blocks, .NET method calls, or paths built
  at run time, so exploring the bucket and checking trees was done with small C# programs
  and `.ps1` files rather than one-liners.
- Environment variables can't be set here, so `TEMP` could not be pointed into this
  directory. My programs write nothing there: downloads go beside their destinations. I
  can't vouch for `csc` or PowerShell.
- **Two writes outside this directory that my commands caused and I did not make:** the
  harness saved one oversized command output (the 3,821-key object listing) under
  `C:\Users\runneradmin\.claude\…\tool-results\`, and it keeps the output of the one
  background command under `%TEMP%\claude\…\tasks\`. I listed objects to a file here
  afterwards.
- The restored trees left under `scratch\` hold names such as `notes.`, `CON` and
  `trailing.txt `. PowerShell 7's `Remove-Item -Recurse -Force` removed several such trees
  without complaint in the first phase. In the second it failed on one: a folder named `dot.`
  with a file in it, in the comparer's self-test tree ("Could not find a part of the path").
  Given the same folder as a `\\?\` path with `-LiteralPath`, it removed it. So a restored
  tree may need that to delete.

**The bucket**

- Read only: `GET` on the bucket (list) and on keys. Nothing else was sent, and no other
  bucket was named.
- The credentials were valid throughout; the work finished hours before they expire.

## Building and running it again

```powershell
.\build.cmd                                   # s3cab-restore.exe, from src\
.\tools\build-tools.cmd                       # probe, verify and tests, into scratch\
. .\credentials.ps1; .\s3cab-restore.exe test-s3cab-ci-cleanroom-restore docs-windows out\docs
.\scratch\tests.exe parse                     # the reading rules, no network
. .\credentials.ps1; .\scratch\tests.exe net test-s3cab-ci-cleanroom-restore scratch\net-again
. .\credentials.ps1; .\tools\run-all.ps1 again          # every snapshot; logs in evidence\again
. .\credentials.ps1; .\tools\run-latest.ps1 again-latest
.\scratch\compare.exe reference scratch\again\out                 # against the tool's own restores
.\scratch\compare.exe --latest reference scratch\again-latest\out
```

The two runners and `tests.exe net` each want a folder that doesn't exist yet.
