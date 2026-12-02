# CLAUDE.md

Working rules and orientation for **s3cab**, for contributors and AI assistants. How to *work* in
the codebase; the knowledge itself lives in purpose-built homes.

## Where knowledge lives

| What | Where |
| --- | --- |
| **Domain vocabulary** (the ubiquitous language) | [GLOSSARY.md](GLOSSARY.md) — glossary only: term + definition + `_Avoid_` synonyms. |
| **Decisions** (the *why*, "don't re-litigate") | [docs/adr/](docs/adr/) — one numbered ADR each, indexed by [docs/adr/README.md](docs/adr/README.md). |
| **Subsystem designs** | [docs/design/](docs/design/) |
| **Contributor how-tos** | [docs/](docs/) — [integration-testing](docs/integration-testing.md), [releasing](docs/releasing.md). Doesn't ship. |
| **Agent/skill config** | [docs/agents/](docs/agents/) — [domain](docs/agents/domain.md), [issue-tracker](docs/agents/issue-tracker.md), [triage-labels](docs/agents/triage-labels.md). |
| **User-facing docs** | [README.md](README.md), [guide/](guide/) — incl. the format spec, [guide/format.md](guide/format.md). Ships in the npm tarball, so the spec travels inside every install. |
| **Ideas we might do** (deleted when done/abandoned) | [proposals/](proposals/) — theme "epic" files, [misc.md](proposals/misc.md) unsorted, [bugs.md](proposals/bugs.md) the interim defect tracker. Provisional, *not* of record; see [proposals/README.md](proposals/README.md). |
| **How to work here** | this file |

The split is by **audience**: internal docs under [docs/](docs/) (sibling `adr/` *decisions* vs
`design/` *designs* — different in *kind*), user-facing prose as README + `guide/`. **The word
"spec" is reserved** for the format spec, kept user-side because the stored format is a
user-facing promise ([ADR-0002](docs/adr/0002-no-lock-in-hard-constraint.md)).

The seven foundational design principles are
[ADR-0001](docs/adr/0001-file-level-content-addressable-dedup.md)–[ADR-0007](docs/adr/0007-plain-js-via-jsdoc.md);
a bare `#1`–`#7` citing a principle in a comment means the ADR of that number.

### Documentation discipline

Both rules ground out in **transparency as a core project value**
([ADR-0002](docs/adr/0002-no-lock-in-hard-constraint.md)): docs that lie about behaviour
undermine the no-lock-in premise.

1. **Never let docs _mislead_ about what works — but they may describe agreed-but-unbuilt
   direction when clearly marked target-vs-built.** A settled-but-unimplemented redesign can land
   in an ADR (`Status: proposed`) or a design-doc banner, if a reader can't mistake it for live
   behaviour. Flag drift you notice — [proposals/](proposals/) is the running list. Partly
   automated for the user docs: [test/doc-examples.test.mjs](test/doc-examples.test.mjs) parses
   every `s3cab …` line they show and checks the transcripts it names against what s3cab
   prints, so a changed flag, or a changed report or error it checks, fails `npm test` until
   the page changes with it. Every other transcript is kept right by hand. Every example
   tells one story, defined in [test/helpers/story.mjs](test/helpers/story.mjs).
2. **Each doc carries only what its home is for, and only what is _not_ trivially knowable from
   the code** — never restate `package.json` scripts or build/test/lint commands.

**Who user-facing prose is for** is settled in
[ADR-0012](docs/adr/0012-consumer-vocabulary-naming.md) ¶1 and governs prose, not just command
names — a *casual but technical* reader who can stand up an S3-compatible bucket with keys and
permissions, but doesn't live in git.

**README/`guide/` vs. the built-in CLI help topics** (`helpTopics` in `src/help.mjs`): the test is
*"would someone need this mid-task, without reaching for a browser?"* — exclude-pattern rules
pass, the storage format fails (a sit-down read → [guide/format.md](guide/format.md)). The small
overlap that leaves is accepted over sync machinery
([ADR-0006](docs/adr/0006-minimal-code.md)).

### Working conventions

1. **After non-trivial work, update the docs** in the right home (see the map): a design decision
   → an ADR; vocabulary → GLOSSARY.md; a coding rule → this file. **Once a rule has settled,
   distill it to {rule + why + at most one example}** and let `git blame` hold the story —
   appending every correction without compressing is what bloats this file. **But distillation
   alone doesn't hold: when a rule keeps needing revision, automate it or delete it.** A
   lint-enforced rule (the two `local/*` ESLint rules) stays settled; a prose rule gets re-argued.
2. **Refactors and minor chores may ride along with a feature** — a small refactor, a
   settings.json tweak, a `proposals/` note, or a doc fix needn't be its own PR (still prefer a
   separate *commit* each). This includes notes already sitting uncommitted in `proposals/`: roll
   them in rather than stepping around them.
3. **Judge an option by its result, and build what the current need justifies** — the
   process-level twin of [ADR-0006](docs/adr/0006-minimal-code.md). Generalize when the second
   case appears, counted in call sites that **already exist**. Compare options by the code they
   leave behind: the right one is a **solution no more complex than its problem**, and "simpler"
   means **clearer**, usually but not always smaller. Cost an option in runtime or user terms only,
   and measure that cost (a benchmark, a test run); the diff that gets there is free. Pre-1.0
   (`package.json` major `0`) a large, correct refactor is as open as a small one. (Example:
   `isENOENT` in `src/lib/error.mjs`, added at four call sites as the specific predicate, not a
   generic `isErrnoCode`.)
4. **Test coverage is judged by review, not a percentage gate**
   ([ADR-0020](docs/adr/0020-coverage-review-not-gate.md)) — asserting tests for changed behaviour
   are a per-PR obligation, checked by reading the diff. Assert about the *result*, not that the
   line executed.
5. **Open PRs with `gh pr create`.** The maintainer reviews every one with
   **`/code-review high <number>` on Opus** and posts its findings as one review from
   `allens-claude-reviewer[bot]` — not with `--comment`, which posts as the maintainer. Not
   `medium`: `high` explores further at about the same cost. A contributor without that setup
   needn't run it.

   **Copilot reviews only on request**, since its credit is scarce:
   `gh pr create --reviewer "@copilot"`. Ask at creation: adding Copilot to a PR already open is
   untested. Don't verify the request: `gh pr view --json reviewRequests` reads **empty even on
   success**, and treating that as failure just duplicates it. The review arriving is the
   confirmation.

   **Nothing enforces a PR — branch protection on `main` is bypassable.** It requires a pull
   request with a green `ci gate`, the branch up to date with `main`, and every conversation
   resolved, but an admin's push is taken anyway: GitHub prints
   `Bypassed rule violations for refs/heads/main` and accepts it. That is deliberate, so
   doc-only work lands on `main` without ceremony. The cost is that a `src/` change meets no
   barrier either and the notice scrolls past in the push output — so a PR for anything beyond
   docs is a convention held by the person pushing, not a gate they hit.

### Coding conventions

*Style* rules; the tooling *decisions* (LF endings, Prettier-code-only, dependency policy) are
ADRs [0021](docs/adr/0021-lf-line-endings-prettier-code-only.md),
[0005](docs/adr/0005-builtins-over-dependencies.md),
[0018](docs/adr/0018-dependabot-not-renovate.md).

- **Pre-1.0, never write compatibility code for an older s3cab.** No migration path, no
  read-the-old-layout branch, no "both forms persist forever" reader, and no doc or comment
  explaining a superseded shape. There are no installs to be compatible with (`package.json` major
  `0`), so every such branch is debt bought for nobody — and it is worse than dead weight, because
  a legacy branch is *live* code that quietly mis-parses. (Worked example: the pre-ADR-0072
  `#SNAPSHOT` reader discriminated on an empty col2; without it, an old header's naive local
  datetime is read as a UTC instant and fed to the snapshot-ordering check. The fix was deleting
  the whole thing, not hardening it.) Change the format and move on; developer snapshots are not
  data to protect. **This flips at 1.0**, when the stored format becomes the user-facing promise
  ([ADR-0002](docs/adr/0002-no-lock-in-hard-constraint.md)).
- **Each file in `src/commands/` exports exactly one symbol — its command function**
  ([ADR-0023](docs/adr/0023-porcelain-plumbing-lib-layers.md); enforced by
  `local/one-export-per-command`). If a sibling command *or a test* needs anything else from it,
  that's a `lib/` primitive not yet moved — extract it. Porcelain composes **plumbing primitives
  from `lib/`**, not sibling commands: `backup` fuses `generateSnapshot` with `uploadObjects` in
  one pass ([ADR-0069](docs/adr/0069-fused-snapshot-upload-pipeline.md)) rather than calling
  `snapshot()`/`upload()`.
- **Every imported type uses the JSDoc `@import` tag, never inline `import("…").Type`** — for
  built-in and third-party types too; the tag *is* the top-of-file `import type` you'd write in
  TS. Enforced by `local/no-inline-import-type` (`typeof import("…").value` is exempt).
- **Quarantine AWS provisioning to the `aws` command — the provider boundary**
  ([ADR-0059](docs/adr/0059-aws-provisioning-boundary-static-imports.md)). Only `aws` may touch
  the AWS CLI or a non-S3 provisioning API; the data plane is S3-only and auth is the pluggable
  seam, so both stay provider-agnostic. Keep heavy deps off the hot path by **placement, not a
  lazy `import()`** — CloudFormation is statically imported by `lib/stack-arns.mjs`, imported by
  nothing but `commands/aws.mjs`. (A JSDoc `@import` of its *types* is exempt — erased at
  runtime, so `lib/roles-anywhere.mjs` naming an `Output` type is not a boundary breach.)
- **Don't bury `await` in a larger expression — give it its own line and a name.** Two smells:
  member/index access on an awaited result (`(await read(…)).entries`) and a compound
  `if`/`while`/`&&`/`||` condition containing an await. Fine: `const x = await …`, `return await
  …`, a standalone `await …;`, a ternary branch, destructuring, and `await` as a call argument
  (Copilot flags the last three — decline those). Deliberately **not** linted: too
  false-positive-prone ([ADR-0006](docs/adr/0006-minimal-code.md)).
- **A `pre-commit` hook runs `format:check` + `lint` + `typecheck`, so just commit** — one
  command and one output instead of running the three by hand and reading each. It is a plain
  git hook in [.githooks/](.githooks/) (no husky — `core.hooksPath` is a built-in, ADR-0005),
  wired up by `npm install`'s `prepare` script, so a fresh clone or worktree gets it after
  `npm ci`. **`npm test` is _not_ in it** — 12s is where a gate starts getting skipped, and a
  bypassed gate is worse than none; run it yourself before pushing. The hook checks the working
  tree, not the staged content, so CI stays the authority: it runs all four, and `ci-gate` is
  the required check.
- **The whole-project type check (`typecheck`) is kept clean**, `scripts/` included.
  `jsconfig.json` maps `events`/`punycode`/`string_decoder` back to the builtin declarations —
  transitive deps install shims that would otherwise shadow them (mechanism in the jsconfig
  comment). **A fresh worktree needs its own `npm ci` before `typecheck` means anything**: that
  mapping is the relative path `./node_modules/…`, so without a local install it resolves to
  nothing, the shims win, and hundreds of errors from those three modules bury any real one.
  They are an artifact of the empty directory, not a failure — don't debug them.
- **Test layout** ([ADR-0049](docs/adr/0049-centralize-cross-cutting-test-tiers.md), full
  rationale in [test/README.md](test/README.md)): **co-locate the unit tier** (`*.test.mjs` beside
  its module), **centralize the cross-cutting ones** in [test/](test/) — real-bucket integration
  in [test/integration/](test/integration/), where the *folder* is the tier marker and a run that
  opts in without a bucket **hard-fails** rather than silently skipping. An absent co-located test
  is honest "tested elsewhere" signal, not a gap. A second unit file takes a dotted aspect
  (`walk.unknown-dirent.test.mjs`), never a hyphen.
- **Before pushing a change to the S3 read/write/stream path, run `npm run test:integration`.**
  Mocks can't exercise the stream *teardown/abort* behaviour only a real S3 body exhibits — green
  units, red integration. (Worked example: #171's `stream.compose(body, …)` aborted the live
  GetObject on completion while every unit test passed.) This is *the* reason the suite is
  real-bucket ([ADR-0019](docs/adr/0019-s3-test-strategy.md)); setup in
  [docs/integration-testing.md](docs/integration-testing.md).
- **`--test-isolation=none` is slower here, not faster — don't re-try it for speed** (~1.8×: 12s
  vs 7s). Node's per-file isolation parallelizes across workers; one process loses that. Fine for
  debugging shared state, never for speed.
- **Coverage flags must precede the glob positionals** —
  `npm run test -- --experimental-test-coverage` collects nothing and exits 0. Coverage is
  reported, never gated ([ADR-0020](docs/adr/0020-coverage-review-not-gate.md)); `package.json`
  can't carry a comment saying so, which is why this line exists.
- **Watch for per-file overhead in the walk/snapshot hot path** — a second `lstat`/`stat`/read is
  invisible on one file, dominant on tens of thousands. Fix it by **threading data you already
  have through the pipeline** (the `Dirent` carries the file type; `prop` already takes one
  `stat`), *not* a module-level cache — that's invisible to the type checker, makes a pure
  function order-dependent, and rots into dead code.
- **`realPath` in `lib/walk.mjs` is the one reliable path canonicalizer — capture it once at
  the low-frequency edges, then trust the fast string functions.** Pure-string
  `resolve`/`normalize`/`join` can return subtly different strings for the same real file (case,
  `..`, symlinks), silently breaking anything **keyed on the path** — snapshot lookups are
  path-keyed, so a mismatched key reads as a different file. Not `realpathSync.native` alone:
  glibc's keeps the case it was given, so `realPath` also looks each name up in its parent's
  listing. That hits the filesystem: one call fine, per-file-in-a-loop deadly. So `realPath`
  only at the capture points (`setup`'s `resolveDirectories`, the walk root — once per root,
  never per entry), pure-string `path` downstream (the compare renderer must **not** reintroduce
  a per-path realpath). **`.native` is load-bearing, and enforced** (`no-restricted-syntax` bans
  the bare call): the JS `realpathSync` returns a Windows drive letter *as typed*, so only the
  native binding canonicalizes case. Tests must use it too — they build expectations with the same call, so the
  JS binding would make a test agree with a broken implementation, and a fixture that keys a mock
  on `resolve()`'s spelling fails only under a lowercase-drive cwd, where it reads as a flake.
- **Canonical on the way out, case-tolerant on the way in.** Every path s3cab *writes* is
  canonical (`resolveWalkRoot`, so a snapshot's `@SET DIR` rows are spelled like the paths
  beneath them); every path s3cab *reads back* from a file a user may have edited — `dirs.txt`,
  `exclude.txt`, a snapshot — tolerates a case difference where the OS does, because on Windows
  the two spellings are one file. Tolerance keys on the **path's shape** (`foldsCase`: is the
  root a drive letter or a UNC share?), never on `process.platform` — `restore --output` exists
  to put a Windows backup on another machine, where `platform` says `linux` and the paths are
  still Windows paths. The one deliberate exception is `compileExcludePatterns`: exclude patterns only
  ever meet paths from this machine's own walk, so there the platform *is* the path's shape.
  What we promise users is in [guide/format.md](guide/format.md) ("Paths are written with the
  casing the filesystem itself reports"); the drive letter is the one component we normalize,
  since it is a mount alias with no on-disk case.
- **Memory/async stance: assume a modern user PC, not a headless VM.** Don't needlessly use
  memory, but don't be shy either. No sync-purity dogma — async engine interfaces are welcome,
  mainly because progress reporting can hook in later. Where a streamed and a materialized form
  are both correct, pick by what the *consumer* needs: the fused pipeline asks "is this hash
  stored?" one row at a time, so `storedHashes` materializes the store LIST into a Set
  ([ADR-0069](docs/adr/0069-fused-snapshot-upload-pipeline.md)).
- **Two UX references govern user-facing design.** Command *shape* (commands, flags vs.
  positionals, naming, output) follows clig.dev, distilled into the vendored **`cli-design` skill**
  ([.claude/skills/cli-design/](.claude/skills/cli-design/)) — consult it for any command-shape
  decision. Error/warning *wording* follows the next bullet. Both checked in review, not a linter.
- **User-facing error/warning text follows [ADR-0030](docs/adr/0030-error-message-guidelines.md)**
  (Nielsen's heuristic #9): plain-language headline framed by the user's *goal* (codes, env-var
  names and paths go in a parenthetical), polite, and *constructive* — the exact fix as a
  copy-pasteable command on its own indented line, mirroring `collisionError` in
  [src/commands/setup.mjs](src/commands/setup.mjs). Internal invariants and programmer errors are
  out of scope: terse and factual.
- **Every URL we print is `https://s3cab.plantegral.com/...`, never a `github.com` link** —
  extension-less (`/guide/<topic>`), since `.md` would weld the URL to the file format. A shipped
  binary freezes its URLs and `setup` writes one into a starter `exclude.txt` s3cab never
  rewrites, so a printed URL can never be corrected after install; blob URLs can't redirect, a
  domain we own always can. Two commitments follow: **don't rename `guide/*.md`** (the site
  serves `/guide/<topic>` from `guide/<topic>.md`; a page that must move gets a `_redirects`
  line), and the domain must keep resolving — it is load-bearing for released software
  ([ADR-0114](docs/adr/0114-docs-site-cloudflare-pages.md)).
- **Shape our own errors by the taxonomy in [src/lib/error.mjs](src/lib/error.mjs)'s header**
  (*shape*; ADR-0030 is *wording*). Caught by type to branch behaviour → an Error subclass, else a
  plain `Error`; message heavy, actionable or reused → a named factory (`noCredentialsError`),
  else inline `throw new Error`. Foreign SDK/Node errors match as that header says. A subclass
  nobody catches by type is unused identity.
- **A command whose result already _is_ its final output text returns that string and points
  `render` at the shared `renderText` passthrough** — don't invent structured data or a bespoke
  renderer for inherently prose output. The identity renderer is the honest degenerate case of the
  render layer ([ADR-0043](docs/adr/0043-human-first-output.md)). (Examples: `aws`'s onboarding
  recipe, `provider`'s status lines.)

---

## What this project is

**s3cab** = **S3 C**ontent **A**ddressable **B**ackup. [README.md](README.md) covers what it is,
why, and what's coming; [GLOSSARY.md](GLOSSARY.md) defines the vocabulary. Treat the README's
S3/backup descriptions as the _target_ and `src/` as _what works now_. Licensing
(GPL-3.0-or-later; CLA not DCO) is [ADR-0008](docs/adr/0008-gpl-3-license.md) /
[ADR-0009](docs/adr/0009-cla-not-dco.md); the removed bespoke SSO `login` and the
standard-credential-chain model are
[ADR-0015](docs/adr/0015-standard-aws-credential-chain.md) — **don't rebuild the login.**

Four layout notes the README and code don't carry:

- **Standalone dev utilities live in [scripts/](scripts/)** — ad-hoc tools run by hand with
  `node`, outside the package, though a test beside one runs in `npm test`: benchmarks,
  `setup-test-bucket.mjs`, preserved rejected spikes. Not "scratch" as in disposable — a script earns its place. Never a parked
  sandbox under `src/` or `test/`. **A script that exists only to serve a skill is the
  exception and lives with it** (`.claude/skills/<skill>/`), so a vendored skill stays
  self-contained — `sweep.mjs` beside the over-engineering skill is the one today. That
  placement needs `jsconfig.json` to name `.claude/skills/**/*`, because `tsc`'s default
  traversal skips dot-directories; without it such a script is linted and formatted but
  never type-checked. **A subdirectory is earned by a workflow whose files outlive one
  run**, not by a shared topic — [scripts/cleanroom/](scripts/cleanroom/) is the only one,
  because that exercise's harness outlives every run and its own README says which of its
  files are maintained and which are frozen. Three benchmarks sharing a
  subject stay flat.
- **Snapshots live outside any working copy**, in `~/.s3cab/sets/<set>/snapshots/`, so
  `.gitignore` only keeps the `/.s3cab/env*` secret guards for the committed
  [.s3cab/exclude.txt](.s3cab/exclude.txt) template.
- **The repo dogfoods itself via a set** — [.s3cab/exclude.txt](.s3cab/exclude.txt) is a
  ready-made exclude template: `s3cab setup --set s3cab --bucket <bucket> .`, then copy those
  patterns into `~/.s3cab/sets/s3cab/exclude.txt`.
- **The docs site ([site/](site/)) renders README.md and `guide/*.md` in place** — nothing is
  copied, so `guide/` stays the one source and still ships in the npm tarball as plain markdown.
  Keep writing those pages for GitHub; the site config makes them read the same there (GitHub's
  heading anchors, links out of the site pointed at GitHub). The build fails on a dead link *or*
  a dead `#anchor`, and on one trap worth knowing by name: **no line may start with `<`**, not
  even the second half of a code span that wrapped (`` `s3cab list `` / `` <set>` ``) — VitePress
  reads it as an HTML tag and fails with *Element is missing end tag*. Rewrap the line.
  **An example whose paths depend on the OS is two adjacent fences**, ```` ```console windows ````
  then ```` ```console posix ````, each in its own world of the story: the site makes them
  tabs, GitHub shows both, and each variant needs its own entry in doc-examples.
  **The command reference (`/commands/<name>`) and the README's command tables are generated
  from the registry** by `site/.vitepress/command-pages.mjs`: edit `src/commands.mjs` (or the
  `src/command-details.mjs` text it names), never a page, and paste the tables `npm test`
  prints when the README falls out of step.
  **Cloudflare Pages builds and deploys it** from `main`, with a preview per branch, through its
  GitHub app, so this repo holds no deploy job and no Cloudflare secret
  ([ADR-0114](docs/adr/0114-docs-site-cloudflare-pages.md)). The build command
  (`docs:build`), the output folder (`site/.vitepress/dist`) and the Node version are also set
  in the platform repo's Terraform, which owns the project, domain and DNS: change one, change
  the other.

**Vendored skills.** [`cli-design`](.claude/skills/cli-design/),
[`over-engineering`](.claude/skills/over-engineering/) and
[`cleanroom`](.claude/skills/cleanroom/) travel with the repo. `/over-engineering`
is the deliberate **antagonist** of `/improve-codebase-architecture`: that one *creates* seams,
this one destroys ones that don't pay. Running both is the point; the tie-break when they collide
is whether the seam has two or more **production** callers with different needs. It reads the code
**cold** — during analysis it opens neither `docs/adr/` nor `proposals/`, and must never touch
[proposals/architecture-improvements.md](proposals/architecture-improvements.md), which
`/improve-codebase-architecture` owns as the durable capture of every run. Its own reports are
disposable (fixed names, latest-only); what has to survive a run is a **rejection**, and those go
in the code — the doc comment on the thing a future reader would otherwise remove — with
`proposals/over-engineering-rejections.md` as the fallback for the ones that have no such home,
consulted only *after* findings are drafted. **That file does not exist yet and shouldn't until
it does: create it with the first rejection that has nowhere better to live** — an empty one is
the speculative structure #3 forbids.

---

## Architecture orientation

**Before any structural change — module placement, a command's shape or name, auth/credentials,
output/errors, the storage format — find the governing decision via the topic-grouped
[ADR index](docs/adr/README.md) and read that ADR _first_. Don't reason from memory about whether
a constraint exists or how fixed it is**; some ADRs leave explicit doors open (e.g.
[0032](docs/adr/0032-generative-onboarding-not-active-provisioning.md)'s optional active `--run`).
The *what* is best read from the code: [src/s3cab.mjs](src/s3cab.mjs) is the entry point,
[src/commands.mjs](src/commands.mjs) is the registry, and each command file carries a doc comment.
(No line counts here — a number in prose rots silently.)

Module *ownership* (`objects/` → `objects.mjs`, `snapshots/` → `remote.mjs`, SDK boundary →
`s3.mjs`) reads straight from the code and its ADRs; the auth split is in
[docs/design/auth.md](docs/design/auth.md). Only the placements the code **can't** tell you are
listed here:

- **Stubs for unbuilt commands stay _inline_ in the registry** — a file is earned by logic, not
  reserved ahead of it ([ADR-0006](docs/adr/0006-minimal-code.md)). While every command is
  built there is no `planned` marker or `(not yet available)` help branch; add one (about three
  lines) only when a command is actually scaffolded ahead of its body.
- **[src/commands/](src/commands/) and [src/lib/](src/lib/) are siblings on purpose** — `lib/` is
  depended on *by* commands, not a layer above them. Group by **subsystem/cohesion, not abstract
  layer**: no `lib/util/` junk-drawer. If `lib/` ever cleaves, extract a directory named for the
  subsystem and leave the generic leaves (`format`, `error`) flat.
- **Landing a downloaded stream atomically is not an SDK concern**, so `writeFileAtomic` sits
  *outside* the `s3.mjs` boundary in [atomic-file.mjs](src/lib/atomic-file.mjs) — which is where
  ADR-0001's hash check is enforced.
- **No `package.json` `main`, no `src/index.mjs` barrel** — the entry point runs dispatch as a
  top-level side-effect, so it's unsafe to `import`. Commands are already cleanly exported, so a
  barrel is trivial to add the day a library consumer appears. (If dispatch ever needs unit
  testing, guard the run block with `if (import.meta.main)`.)
- **`--version` is a single source-of-truth chain** — `package.json` → JSON module import →
  inlined by esbuild into the SEA bundle, so the binary never reads a file at runtime. Docs avoid
  pinning the number (README uses a live npm badge).

Naming and output discipline: [ADR-0010](docs/adr/0010-cli-output-conventions.md),
[ADR-0011](docs/adr/0011-validation-in-command-functions.md),
[ADR-0012](docs/adr/0012-consumer-vocabulary-naming.md).
