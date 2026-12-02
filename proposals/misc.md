# Misc — unsorted ideas

Ideas that don't fit a theme yet and aren't enough on their own to earn an epic file. When a
cluster here grows, split it out into its own `proposals/<topic>.md` (Distribution looks like the
seed of a future "platform / release" epic).

- **Distribution**: winget / scoop / Homebrew manifests once released; a real Windows
  code-signing cert eventually (same class of trust problem as the macOS notarization gap).
- **Use nodejs test runner tags** https://nodejs.org/docs/latest/api/test.html#test-tags
- **`upload --snapshot` manifest opt-out** ("upload the objects but not the snapshot file";
  name TBD — `--no-manifest` / `--objects-only`). Deferred from the upload epic (ADR-0044) per
  #7 — no use has appeared. Harmless if added: orphan objects with no manifest are the *safe*
  direction (wasted space, not corruption).
- **`scripts/`: empty-a-versioned-bucket helper for manual testing** (write fresh when asked).
  The deleted `emptyBucket` in s3.mjs was meant for this but never did it — a plain per-key
  `DeleteObjectCommand` only adds delete markers on a versioned bucket. The real thing needs
  `ListObjectVersions` + per-`{Key, VersionId}` deletes so the bucket can actually be emptied
  and removed.
- **A "which snapshots contain this path" query command** (floated in the deletion-rework
  epic, deferred). Standalone value — "where does this file still live?" — but `delete`'s and
  `forget`'s previews already answer most of it in passing, so it earns a command only if the
  standalone question comes up in real use. Revisit on demand.
- **Naming: make two workhorse names say what they do.** (1) Rename the `walk` module/functions
  (`walkSet`/`walkDirs`/`walkFiles`, [src/lib/walk.mjs](../src/lib/walk.mjs)) to a *findFiles*
  naming — it matches what the phase is and what it prints ("Finding files in…"), and the whole
  point of that phase is to enumerate names as fast as possible before anything changes. (2)
  Rename `writeSnapshot` ([src/lib/snapshot-file.mjs](../src/lib/snapshot-file.mjs)) — *write*
  sounds like it just writes a file, when it actually does the heavy lifting (stat every file,
  hash the changed ones, format and compress). **Not to `generateSnapshot`**, which this entry
  originally proposed: that name is now taken by the fused pass's orchestrator in
  [src/lib/snapshot.mjs](../src/lib/snapshot.mjs) ([ADR-0069](../docs/adr/0069-fused-snapshot-upload-pipeline.md)),
  which *calls* this one — so the rename needs a name that distinguishes the two, not one that
  collides them. Pure readability renames, no behaviour change; would sweep the callers and doc
  references.
- **Show upload speed.** When showing upload progress show e.g. 2.3MB/s.
- **Column ordering and types in snapshot format** Should col1 just be # for non data records and col2 be size or lable (the #EXCLUDE directory/file thing is redundant due to trailing / in the exclude path). The deletion record ([ADR-0090](../docs/adr/0090-deletion-record-format-compaction.md)) now reuses the column grammar verbatim — a second format keyed on the same positional types raises the stakes of changing them.
- **Should a set be usable from only one machine?** The multi-machine door is held open for one
  edge case — two machines synced to the same OneDrive — which probably works fine with a set
  each, since the dedup (the real value) is bucket-wide either way. Closing it would remove a
  recurring thorn: it retires `list --remote`, makes `reattach`'s one-time pull complete by
  construction, and narrows the cross-set race in
  [concurrency-and-locking.md](concurrency-and-locking.md). **Needs its own session.**
- **On-demand snapshot sync** — "any command that relies on snapshots should sync with the
  remote". Today `reattach` pulls once, so a set backed up from two machines leaves each with
  history the other never sees. It dissolves entirely if one-machine-per-set lands, which is why
  it is not a `find` flag.
- **Still consider second level snapshot file syntax** e.g. #SNAPSHOT:mysnapshotname. Frees up other columns. We use some of that nice 64 char column space (coincidently nearly set lenght max), reads well and as agreed nobody filters on the #SNAPSHOT row anyway. Keeping it in the bag rather than deciding it: the trigger would be wanting col2 for something else — hostname and user were the candidates that came to mind, and both now ride in the `@SNAPSHOT BY` row as `user@machine`. Recorded as not-taken-for-now in [ADR-0072](../docs/adr/0072-timestamps-utc-in-files-local-in-names.md).
- **A `s3cab://bucket/set/snapshot` URI scheme, if an input site ever wants one.** Observed while
  settling ADR-0074's `set/snapshot` notation: the hierarchy `bucket → set → snapshot` is real, it
  is the storage layout, and the bottom two levels are now written path-shaped in user-facing text
  — so a full scheme "falls out naturally". Recorded rather than taken, for three reasons. (1)
  **Nothing accepts one as input**: every command takes the bucket as a positional/`--bucket` and
  the set as `--set`, so a scheme would be a second name with no payoff. (2) **`s3://` is already
  the honest URI** — `s3://<bucket>/snapshots/<set>/<name>.tsv.gz` works with `aws s3 cp` and no
  s3cab installed, which is the ADR-0002 no-lock-in pillar; an `s3cab://` form would be *lossier*
  (dropping the literal `snapshots/` segment is dropping what makes it hand-recoverable) and longer
  than what we print. (3) In the messages that print these names the bucket is already stated a line
  later, so a per-line prefix would repeat a constant. **The trigger that would earn it:** a command
  addressing one snapshot in a bucket the machine isn't set up against, in a single token —
  `reattach` is the nearest thing today and it takes `--bucket`.
- **Nothing stops two branches claiming the same ADR number.** #255 shipped as ADR-0074 and had to
  be renumbered to 0076 at review time, because #252 and #253 had merged ahead of it and taken 0074
  and 0075. `docs/adr/README.md` says "take the next number", which is only unambiguous when one
  branch is open at a time — and every session working in its own worktree (CLAUDE.md #7) makes
  concurrent branches the normal case, not the exception. The cost when it bites is small but
  spreads: the file, the index entry, and every `ADR-NNNN` reference in code comments and prose.
  Options, none obviously right: reserve the number by pushing the index entry first (racy in the
  same way); allocate from the PR number instead of a sequence (stable, but the numbers stop being
  ordinal and 0001–0075 are already ordinal); or just keep renumbering at review time and accept it
  as a known chore, since the collision is *visible* — two files with the same prefix sort adjacent
  — and the rename is mechanical. Worth deciding only if it happens a second time.
- **A `CanonicalPath` brand type, so "canonical on the way out" is checked by `tsc`, not by
  review.** Today the rule (CLAUDE.md, *Canonical on the way out, case-tolerant on the way in*)
  is held by prose plus the `no-restricted-syntax` ban on bare `realpathSync`; the ban proves
  *how* a path was canonicalized, nothing proves *that* it was before it reached a path-keyed
  site. A JSDoc brand — `@typedef {string & { readonly __canonical: true }} CanonicalPath` —
  minted only by the existing capture points (`resolveWalkRoot` in
  [src/lib/walk.mjs](../src/lib/walk.mjs), `resolveDirectories` in
  [src/commands/setup.mjs](../src/commands/setup.mjs), the per-file check in
  [src/commands/restore.mjs](../src/commands/restore.mjs)), and required by the sites that key
  on a path: the `#DIR` writer, the snapshot lookup's `entries` Map, the walk's emitted rows.
  Then a string from `resolve()` or a user's `dirs.txt` reaching one of those is a type error.
  **Open questions before building it:** (1) the walk derives every file path by joining a
  dirent name under a canonical root — canonical by construction, but `join` returns `string`,
  so it needs one `joinCanonical` helper or the brand dies at the first level; (2) the casts at
  the mint sites are the trust boundary, so they should be the *only* casts — worth a lint rule
  or a grep in review; (3) paths read back *from* a snapshot are canonical by the format's
  promise but not by this machine's say-so (`restore --output` reads a Windows snapshot on
  Linux) — decide whether the parser mints the brand or a second type is needed. Floated in a
  language-choice discussion (2026-10-07) as the cheapest slice of what a functional language's
  newtypes would buy.
- **Rename `claim` to `.claim`, and write the dot-file rule down.** A dot marks a file as
  s3cab's own, not the user's to read or edit (`.snapshot.tsv.gz`, `.snapshot.lookup.tsv.gz`);
  a plain name is the user's (`dirs.txt`, `exclude.txt`, `env`). `claim` holds the pair
  `assertHeld` compares and nobody edits by hand, so it belongs on the dot side. Review every
  file under `~/.s3cab/sets/<set>/` against the rule while at it, and codify it in
  `guide/format.md`'s local-surface section.
- **A readable reference: s3cab's core in a program someone who codes a little can read in
  half an hour.** That was s3cab's founding test, which `src/` outgrew. Snapshot, upload and
  perhaps restore, plain and unoptimised, saying outright which edges it skips (Windows
  casing, long paths, odd names). Not a clean-room program: it proves nothing, so it can be
  written with the code in view. Language open (JavaScript or Python). Split out of the
  clean-room backup (ADR-0096), whose first run on the full spec came out far past a
  half-hour read.
- **Retire the Roles Anywhere signer in favour of an AWS tool behind a `credential_process`
  profile, and decide whether the provisioning half stays. Build nothing more on Roles
  Anywhere.** The mode was built to avoid a stored long-lived key, and its own `client.key` is
  one: a ten-year key in a plaintext file. Two AWS tools do the same exchange and keep the key
  where it cannot be copied, and s3cab already works with both via `--profile` with no code of
  ours.
  - **Goes:** the signer in [src/lib/roles-anywhere.mjs](../src/lib/roles-anywhere.mjs),
    `--roles-anywhere` on `provider` and `setup`, the Roles Anywhere branch and its two error
    cases in [src/lib/auth.mjs](../src/lib/auth.mjs), and `@smithy/signature-v4`.
    [ADR-0057](../docs/adr/0057-roles-anywhere-credential-mode.md) gets superseded.
  - **To decide: the provisioning half** — the certificate generator, the identity template,
    [src/lib/stack-arns.mjs](../src/lib/stack-arns.mjs), `aws --roles-anywhere` and
    `@aws-sdk/client-cloudformation`. Neither AWS tool generates a certificate or sets up the
    AWS side, so this is the easy way to get an identity to hand them. The other choice is to
    drop Roles Anywhere entirely and point people at `aws sso login` or a key.
  - **Today: [`aws_signing_helper`](https://github.com/aws/rolesanywhere-credential-helper)**,
    which ADR-0057 rejected. It signs with a key held in the Windows certificate store (the
    user's "MY" store, through CNG), the macOS Keychain, a TPM or a PKCS#11 token, and the key
    never leaves the store. A process running as the user can still ask the store to sign.
  - **Later: [credsd](https://github.com/aws/credential-daemon)**, which also seals access
    keys and sign-in sessions and refreshes them. It is a preview with no format or API
    promise, for macOS (Apple silicon) and Linux only. Windows is on its roadmap for 2027,
    with a DPAPI key store that any process running as the daemon's account can read, and the
    install shape undecided.
  - **Replaces the mode:** a recipe in [guide/aws.md](../guide/aws.md)'s *Keeping the secret
    out of plaintext*, beside `op`/`pass`/`security`/`secret-tool`. s3cab never writes
    `~/.aws/config`, so the user adds the profile line by hand.
  - **Check first:** run a backup through a signing-helper profile on Windows with the test
    identity imported as a PFX; whether `certutil -importPFX` leaves the key exportable; whether
    AWS ships the helper prebuilt; the same test under WSL with
    `creds bootstrap aws-roles-anywhere`; and whether credsd will hold a non-AWS key pair (R2,
    B2).
