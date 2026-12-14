import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { readDeletionRecords } from "../lib/deletion-record.mjs";
import { loadSet } from "../lib/env.mjs";
import { NotHeldError, requireArg } from "../lib/error.mjs";
import { s3cabDir } from "../lib/home.mjs";
import { formatMoment, localMoment } from "../lib/format.mjs";
import { describeLock, holdRetireLock } from "../lib/locks.mjs";
import { storedObjectSizes } from "../lib/objects.mjs";
import {
  formatForcedReport,
  formatRetiredReport,
  formatUnrestorableReport,
  formatUnrestorableSummary,
  planUnrestorable,
} from "../lib/unrestorable.mjs";
import { promptYesNo } from "../lib/prompt.mjs";
import { explainingDeletions } from "../lib/referenced.mjs";
import { assertHeld, removeRemoteSet } from "../lib/set-marker.mjs";
import {
  deleteRemoteSnapshot,
  listRemoteSnapshots,
  referencedObjects,
} from "../lib/remote.mjs";
import { isInteractive, shellCommand, styleEnabled } from "../lib/style.mjs";
import { userAtMachine } from "../lib/user-at-machine.mjs";

/** @import { Lock } from "../lib/locks.mjs" */

// The **preview**: a transient decision aid, overwritten every run, in the s3cab
// root because it belongs to no set for longer than one command
// (docs/design/snapshot-deletion.md).
const PREVIEW_FILE = "forget-unrestorable-preview.txt";

/**
 * The **audit record** written into the set's own directory once a deletion
 * actually happens: `forget-unrestorable-<timestamp>.txt`. These accumulate on
 * purpose — the preview is a decision aid and is worthless once decided, but a
 * record of a destructive act is an audit trail, and audit trails are supposed to
 * accumulate. No cap: they are a few KB of text against a tool that moves
 * gigabytes, and a tool whose whole subject is "you decide what to retain" should
 * not quietly prune the user's own records.
 *
 * **Second** precision, unlike snapshot names' minute precision. A snapshot
 * refuses a same-minute collision loudly; this would silently overwrite a record
 * that — unlike a snapshot — cannot be reproduced, because the snapshots it
 * described are already gone. Seconds costs nothing and removes the case.
 * @param {string} timestamp
 * @returns {string}
 */
const auditFile = (timestamp) => `forget-unrestorable-${timestamp}.txt`;

/**
 * "Now" as the audit record's moment: a local name at second precision
 * (`20260501T080213`) — the same shape as a snapshot name, one unit finer,
 * because a second `forget` within the same minute is plausible where a second
 * snapshot is not — plus the UTC instant and zone every timestamped artifact
 * records. Precision is per artifact; the instant and zone are not
 * ([ADR-0072](../../docs/adr/0072-timestamps-utc-in-files-local-in-names.md)).
 * @returns {{ name: string, instant: string, zone: string }}
 */
const auditMoment = () => localMoment("seconds");

/**
 * Remove remote snapshots — the retention **primitive** (docs/design/backup.md).
 * `s3cab forget --set <set> <snapshot>...` deletes just those snapshot objects
 * from `snapshots/<set>/`; the file content they referenced stays under `objects/`.
 * Reclaiming objects nothing references any more is `cleanup`'s job (the output
 * says so), so `forget` never touches `objects/`. (Local snapshots need no
 * command: the files are the API — delete the file.)
 *
 * The verb is `forget` because the command removes only the *record of a moment*
 * and leaves the content standing until `cleanup` sweeps it
 * ([ADR-0063](../../docs/adr/0063-forget-snapshots-delete-paths.md), matching
 * restic); `delete` is reserved for path-scoped content removal.
 *
 * Snapshots are the **bulk operand** and the set is addressed by `--set`
 * ([ADR-0062](../../docs/adr/0062-bulk-operands-positional-addressing-by-flag.md)):
 * several snapshots go in one run because the **unrestorable check** below is a
 * whole-bucket scan, and one run pays it once (docs/design/snapshot-deletion.md).
 *
 * **The unrestorable check** reports, before removing, which files no surviving
 * snapshot would hold — so `restore` could no longer produce them. It is the
 * information `cleanup`'s dry run only gives you *afterwards*, as hash counts with
 * no paths. (The vocabulary is ADR-0063's: `orphan` stays object-side, `cleanup`'s
 * word; this names the *user* consequence of the same state.) It is inescapably a
 * whole-bucket snapshot read (`referencedObjects`): dedup is global across sets
 * (ADR-0013), so answering from this set's own snapshots would report content as
 * unrestorable that another set still holds. The summary goes to stdout ending with
 * a file path; the confirmation comes last on stderr. Note the check reports what
 * would become *unrestorable* (and so *reclaimable*), not what `forget` removes:
 * `forget` never touches `objects/`, so every file it names stays stored (and
 * billed) until `cleanup`.
 *
 * **Two files, two purposes** (docs/design/snapshot-deletion.md). The full path
 * list is always written — it is computed anyway, and forgetting a `>` here costs
 * a second full scan:
 *  - the **preview**, `~/.s3cab/forget-unrestorable-preview.txt`, overwritten each
 *    run and written *before* the prompt, so declining still leaves you the list
 *    to read and re-run against without paying for a second scan;
 *  - the **audit record**, `~/.s3cab/sets/<set>/forget-unrestorable-<timestamp>.txt`,
 *    written only once a deletion actually happens, and kept.
 *
 * `--force`/`-f` skips the check and the confirmation **together** — skipping the
 * check leaves the prompt nothing useful to say (matching `rm -f` and
 * `upload --force`). It still writes an audit record, one that says the analysis
 * was skipped: a trail that silently omits the runs which bypassed the safety is
 * worse than one that names the gap.
 *
 * The set is **required** — no sole-set default, matching `restore`
 * ([ADR-0040](../../docs/adr/0040-restore-requires-set-name.md)): a destructive
 * command should never guess its target. On a **TTY** it confirms with a y/N
 * prompt naming the snapshots, set, and bucket (s3cab's first interactive prompt,
 * shared with `cleanup`); a **non-interactive** run refuses without `--force`
 * (clig: fail with instructions, never block on a prompt) — the tool-wide
 * destructive-command pattern
 * ([ADR-0064](../../docs/adr/0064-path-scoped-delete-deletion-record.md)), so a
 * scripted forget necessarily skips the check (the only non-interactive door,
 * `--force`, skips it). **Every** name is confirmed to exist before **any** is deleted, so a
 * typo gets a helpful error (and the prompt names real targets) rather than a
 * silent no-op (`DeleteObject` is idempotent) — and never a half-done run. A set
 * with no snapshot left is the exception: there is nothing to delete but the
 * set, which `retire` does after asking.
 *
 * @typedef {Object} ForgottenResult
 * @property {string} set - The set the snapshots belonged to
 * @property {string[]} snapshots - The snapshots named for removal, in the order given
 * @property {boolean} forgotten - False only when the user declined the confirmation
 *
 * @typedef {Object} RetiredResult - A set with no snapshots in the bucket, where the only thing `forget` can remove is the set
 * @property {string} set - The set
 * @property {boolean} retired - False when the user declined, or a backup landed while they answered
 * @property {string[]} stray - Keys s3cab didn't write left in the set's folder, which still name it (`removeRemoteSet`)
 *
 * @typedef {ForgottenResult | RetiredResult} ForgetResult
 *
 * @param {string[]} [snapshots] - The snapshots to forget — the bulk operand (at least one)
 * @param {{ set?: string, force?: boolean }} [options] - `set` = the backup set they belong to (required); `force` skips the check and the confirmation (and is required for non-interactive runs)
 * @returns {Promise<ForgetResult>}
 */
export async function forget(snapshots = [], options = {}) {
  requireArg(options.set, "set");
  requireArg(snapshots.length, "snapshot");
  const force = Boolean(options.force);

  // Resolve the set and apply its env layer (its bucket + auth) over the ambient
  // shell (ADR-0022/0055 — the one s3cab layer).
  const set = loadSet(options.set);
  // Only the holder forgets (ADR-0108): a machine that is only browsing the set
  // must not delete the holder's history.
  await assertHeld(set.bucket, set.name, set.claimPath);

  // Confirm *every* named snapshot exists remotely before deleting *any*, so the
  // prompt names real targets and a typo is an actionable error rather than a
  // silent idempotent no-op (`DeleteObject` succeeds on a missing key). Checking
  // the whole selection up front is what stops a typo in the third name leaving
  // the first two already gone — the deletions below are not undoable.
  const remote = await listRemoteSnapshots(set.bucket, set.name);
  // With no snapshot left, the named ones are gone whatever they were called,
  // and taking the set out is all there is left to do. Only on a terminal, and
  // never under --force: a set whose snapshots were lost reads the same, and
  // taking it out unseen lets the next `cleanup` delete what only they
  // referenced (ADR-0117 §5).
  const interactive = isInteractive(process.stdin);
  if (remote.length === 0 && !force && interactive) {
    return retire(set, snapshots);
  }
  const missing = snapshots.filter((name) => !remote.includes(name));
  if (missing.length) {
    throw new Error(
      `${missing.length === 1 ? `Snapshot '${missing[0]}' is` : `Snapshots ${missing.map((n) => `'${n}'`).join(", ")} are`} ` +
        `not backed up for set '${set.name}'.\n` +
        (remote.length > 0
          ? `Backed-up snapshots:\n${remote.map((n) => `  ${n}`).join("\n")}\n` +
            `\nList them with:\n  ${shellCommand(`s3cab list ${set.name} --remote`)}`
          : `The set has no snapshots in bucket ${set.bucket}. Taking it out of ` +
            `the bucket asks first, so run this at a terminal, without --force:\n` +
            `  ${shellCommand(`s3cab forget --set ${set.name} ${snapshots.join(" ")}`)}`),
    );
  }

  // The non-interactive gate, before the whole-bucket scan. Forgetting is
  // destructive; with no terminal to confirm on, the intent must be explicit.
  // --force is the only non-interactive door and it skips the unrestorable check
  // too (the two travel together, rm -f), so a scripted forget files the "check
  // skipped" record. This is the tool-wide destructive-command pattern (ADR-0064).
  // After the existence check, so a set with no snapshots is told to use a
  // terminal rather than offered a --force that refuses it.
  if (!force && !interactive) {
    throw new Error(
      `Forgetting snapshots from set '${set.name}' needs a confirmation, and ` +
        `there is no terminal to ask on.\n\n` +
        `State the intent explicitly and skip the prompt (and the unrestorable ` +
        `check):\n` +
        `  ${shellCommand(`s3cab forget --set ${set.name} ${snapshots.join(" ")} --force`)}`,
    );
  }

  // One clock read for the whole run, so the audit filename and the `generated:`
  // line inside it agree by construction (ADR-0072, the same reason a snapshot
  // takes its name and its instant from one read).
  const moment = auditMoment();
  const context = {
    set: set.name,
    bucket: set.bucket,
    snapshots,
    generated: formatMoment(moment),
  };
  const auditPath = join(set.dir, auditFile(moment.name));

  // The unrestorable check — the whole-bucket scan, skipped only by --force. It runs
  // regardless of the TTY: a non-interactive run gets no prompt but still leaves
  // the report behind, which is the half of this that survives the terminal.
  /** @type {string | undefined} */
  let report;
  if (!force) {
    const referencedBySet = await referencedObjects(set.bucket);
    const selection = { set: set.name, snapshots, remoteSnapshots: remote };
    const orphaned = planUnrestorable(referencedBySet, selection).orphaned;

    // Content a `delete` removed would otherwise be counted as this run's loss.
    // The record alone can't say it is gone — deleted content re-uploads on the
    // next backup, and the row stays — so only the recorded hashes this run would
    // orphan are HEADed, and only the absent ones are left out.
    const { deleted } = await readDeletionRecords(set.bucket);
    const explaining = explainingDeletions(referencedBySet, deleted);
    const sizes = await storedObjectSizes(set.bucket, [
      ...orphaned.intersection(explaining),
    ]);
    /** @type {Set<string>} */
    const gone = new Set();
    for (const [hash, size] of sizes) {
      if (size === undefined) {
        gone.add(hash);
      }
    }
    const plan = planUnrestorable(referencedBySet, selection, { gone });
    report = formatUnrestorableReport(plan, context);

    // The preview lands *before* the prompt, so declining still leaves the list
    // on disk to read and re-run against — without paying for a second scan.
    const previewPath = join(s3cabDir(), PREVIEW_FILE);
    await mkdir(s3cabDir(), { recursive: true });
    await writeFile(previewPath, report);

    // The summary is the command's *pre-decision* output, so it goes to stdout
    // here rather than through `render` (ADR-0043), which only runs once the
    // command has returned — by which point the deletion has happened.
    console.log(
      formatUnrestorableSummary(plan, {
        set: set.name,
        reportPath: previewPath,
        bucket: set.bucket,
        color: styleEnabled(process.stdout),
      }),
    );
  }

  // TTY → confirm; non-interactive → proceed on the explicitly named snapshots.
  // **One prompt covers the whole run** (docs/design/snapshot-deletion.md): N
  // prompts in a feature built for bulk work is the pattern that trains people to
  // hold down `y`. --force skips this with the check, the two travelling together.
  // Forgetting a set's last snapshot takes the set out of the bucket too, so
  // `verify` and `cleanup` stop reporting a set with nothing left to restore
  // from (ADR-0117).
  const last = remote.every((name) => snapshots.includes(name));
  if (!force && isInteractive(process.stdin)) {
    const ok = await promptYesNo(
      `Forget ${describe(snapshots)} from set '${set.name}' (bucket ${set.bucket})? ` +
        (last
          ? `That is all of its snapshots, so the set leaves the bucket too, and ` +
            `backing it up again starts with 's3cab takeover ${set.name}'. `
          : ``) +
        `This cannot be undone.`,
    );
    if (!ok) {
      // Cancelling is a normal outcome, not an error — exit 0. Guidance to
      // stderr; the result on stdout records that nothing was removed.
      console.warn("Cancelled — nothing was removed.");
      return { set: set.name, snapshots, forgotten: false };
    }
  }

  // Again, as `backup` checks before its upload: a takeover elsewhere during
  // the scan or the prompt makes these the new holder's snapshots.
  await assertHeld(set.bucket, set.name, set.claimPath);
  for (const name of snapshots) {
    await deleteRemoteSnapshot(set.bucket, set.name, name);
  }
  const outcome = last ? await takeOut(set) : undefined;

  // The removal happened, so it earns an audit record — kept, unlike the
  // preview. A `--force` run has no analysis to record, so it files the stub that
  // says so rather than nothing at all. Written *after* the deletes: the record
  // states what was forgotten, and a run that threw part-way through has a
  // different story than this file would tell.
  await mkdir(set.dir, { recursive: true });
  await writeFile(auditPath, report ?? formatForcedReport(context));

  // The objects the snapshots referenced are still stored — point at `cleanup`,
  // which reclaims whatever nothing references any more. Guidance → stderr. *How
  // much* is reclaimable was the unrestorable preview's job above (and is in the
  // audit record); repeating it here would restate a number the user has just
  // answered a prompt about, and it is unavailable under --force anyway.
  //
  // No headline: `renderForget` states the outcome on stdout, so opening this
  // block with it too said the same thing twice in consecutive lines. What
  // replaces it is a statement about forgetting *in general* — true whatever
  // was named and however many, so it needs no subject from a headline and no
  // singular/plural agreement. `cleanup` has always read this way.
  console.warn(
    `Forgetting removes snapshots, not the objects they point at; ` +
      `reclaim unreferenced ones with:\n  ${shellCommand(`s3cab cleanup ${set.bucket}`)}\n\n` +
      (outcome ? takeOutParagraph(set, snapshots, outcome) : ``) +
      `Record of this removal:\n  ${auditPath}`,
  );

  return { set: set.name, snapshots, forgotten: true };
}

/**
 * What became of a set whose last snapshots `forget` removed: it left the
 * bucket, or why it stays.
 * @param {ReturnType<typeof loadSet>} set
 * @param {string[]} snapshots - The snapshots named, for the command to run again
 * @param {Awaited<ReturnType<typeof takeOut>>} outcome
 * @returns {string}
 */
function takeOutParagraph(set, snapshots, outcome) {
  if ("stray" in outcome) {
    return (
      `Set '${set.name}' had no other snapshot, so ` +
      (outcome.stray.length > 0
        ? `s3cab took its records out of the bucket too. `
        : `it has left the bucket too. `) +
      `To back it up again:\n  ${shellCommand(`s3cab takeover ${set.name}`)}\n\n` +
      strayParagraph(set, outcome.stray)
    );
  }
  if ("uploads" in outcome) {
    return backupRunningParagraph(set, snapshots, outcome.uploads);
  }
  if ("left" in outcome) {
    return `Set '${set.name}' has a snapshot in the bucket again, so it stays.\n\n`;
  }
  const { holder } = outcome.notHeld;
  if (holder === userAtMachine()) {
    // A cloned machine or a restored `~/.s3cab` keeps this machine's name.
    return (
      `Set '${set.name}' stays in the bucket: a cloned machine or a restored ` +
      `~/.s3cab with a copy of this machine's claim took it over while this ` +
      `ran, under this machine's own name, ${holder}.\n\n`
    );
  }
  if (holder) {
    return `Set '${set.name}' stays in the bucket: ${holder} took it over while this ran.\n\n`;
  }
  return (
    `Set '${set.name}' stays in the bucket with no holder: its marker stopped ` +
    `naming this machine while this ran. To take it out, run these at a ` +
    `terminal (any snapshot name will do):\n` +
    `  ${shellCommand(`s3cab takeover ${set.name}`)}\n` +
    `  ${shellCommand(`s3cab forget --set ${set.name} <snapshot>`)}\n\n`
  );
}

/**
 * Take a set with no snapshots in the bucket out of it: a `forget` that stopped
 * before the set went, a set never backed up, or one whose snapshots were lost,
 * which the bucket can't tell apart (ADR-0117). Always asks, since only the
 * user knows which; `forget` reaches this only on a terminal.
 * @param {ReturnType<typeof loadSet>} set
 * @param {string[]} snapshots - The snapshots named, for the command to run again
 * @returns {Promise<RetiredResult>}
 */
async function retire(set, snapshots) {
  const ok = await promptYesNo(
    `Set '${set.name}' has no snapshots in bucket ${set.bucket}, so there is ` +
      `nothing to forget. Take the set out of the bucket? If its snapshots were ` +
      `lost, answer no and upload them again: once the set is out, ` +
      `'s3cab cleanup' deletes everything only they referenced. Backing it up ` +
      `again starts with 's3cab takeover ${set.name}'.`,
  );
  if (!ok) {
    console.warn("Cancelled — nothing was removed.");
    return { set: set.name, retired: false, stray: [] };
  }
  const outcome = await takeOut(set);
  if ("notHeld" in outcome) {
    throw outcome.notHeld;
  }
  if ("left" in outcome) {
    console.warn(
      `Set '${set.name}' has a snapshot in the bucket again, so it stays — ` +
        `nothing was removed.`,
    );
    return { set: set.name, retired: false, stray: [] };
  }
  if ("uploads" in outcome) {
    console.warn(
      backupRunningParagraph(set, snapshots, outcome.uploads) +
        `Nothing was removed.`,
    );
    return { set: set.name, retired: false, stray: [] };
  }
  const { stray } = outcome;

  const moment = auditMoment();
  const auditPath = join(set.dir, auditFile(moment.name));
  await mkdir(set.dir, { recursive: true });
  await writeFile(
    auditPath,
    formatRetiredReport({
      set: set.name,
      bucket: set.bucket,
      generated: formatMoment(moment),
    }),
  );
  console.warn(
    `To back it up again:\n  ${shellCommand(`s3cab takeover ${set.name}`)}\n\n` +
      strayParagraph(set, stray) +
      `Record of this removal:\n  ${auditPath}`,
  );
  return { set: set.name, retired: true, stray };
}

/**
 * Take a set with no snapshot left out of the bucket, under a delete lock
 * (`holdRetireLock`, ADR-0112). Listed inside the lock, so a backup that
 * published before it shows in the listing, and one still running shows in
 * `locks/`; either keeps the set. So does a takeover elsewhere since `forget`
 * last checked the holder, which for its caller has already deleted snapshots.
 * @param {ReturnType<typeof loadSet>} set
 * @returns {Promise<{ stray: string[] } | { left: string[] } | { uploads: Lock[] } | { notHeld: NotHeldError }>}
 *   The keys left in its folder once it is out, the snapshots it has again, the
 *   backups of it that are running, or why this machine no longer holds it
 */
async function takeOut(set) {
  const outcome = await holdRetireLock(
    { bucket: set.bucket, set: set.name },
    async () => {
      const left = await listRemoteSnapshots(set.bucket, set.name);
      if (left.length > 0) {
        return { left };
      }
      try {
        await assertHeld(set.bucket, set.name, set.claimPath);
      } catch (error) {
        if (error instanceof NotHeldError) {
          return { notHeld: error };
        }
        throw error;
      }
      return { stray: await removeRemoteSet(set.bucket, set.name) };
    },
  );
  return "value" in outcome ? outcome.value : outcome;
}

/**
 * Why a set with no snapshot left stays in the bucket: a backup or upload of
 * it is running. A backup's snapshot will be its next; an `upload --dir` or
 * `--file` leaves none, so the set is taken out by running `forget` again.
 * @param {ReturnType<typeof loadSet>} set
 * @param {string[]} snapshots - The snapshots named, for the command to run again
 * @param {Lock[]} uploads - The running uploads' locks
 * @returns {string}
 */
const backupRunningParagraph = (set, snapshots, uploads) =>
  `Set '${set.name}' stays in the bucket: a backup or upload of it is running:\n` +
  uploads.map((lock) => `  ${describeLock(lock)}`).join("\n") +
  `\n\nIf it was stopped without finishing and left its lock behind, remove ` +
  `the lock with:\n` +
  `  ${shellCommand(`s3cab unlock --bucket ${set.bucket}`)}\n` +
  `Then, if it left no snapshot, take the set out at a terminal with:\n` +
  `  ${shellCommand(`s3cab forget --set ${set.name} ${snapshots.join(" ")}`)}\n\n`;

/**
 * The keys `removeRemoteSet` left in a set's folder, which s3cab didn't write:
 * they still name the set, so `verify` and `cleanup` see it and `setup` refuses
 * its name until they go, and nothing else tells the user which they are.
 * Empty when none is left.
 * @param {ReturnType<typeof loadSet>} set
 * @param {string[]} stray
 * @returns {string}
 */
function strayParagraph(set, stray) {
  if (stray.length === 0) {
    return ``;
  }
  const one = stray.length === 1;
  return (
    `${one ? "This file" : "These files"} in the set's folder, which s3cab ` +
    `didn't write, still ${one ? "names" : "name"} set '${set.name}', so verify ` +
    `and cleanup see the set, and setup refuses its name, until you move or ` +
    `remove ${one ? "the file" : "them"}:\n` +
    stray.map((key) => `  s3://${set.bucket}/${key}`).join("\n") +
    `\n\n`
  );
}

/**
 * Name a selection of snapshots for a human: one is named outright, several are
 * counted and then listed, so the count leads in the confirmation prompt (the
 * number is the part you check before typing `y`).
 * @param {string[]} snapshots
 * @returns {string}
 */
const describe = (snapshots) =>
  snapshots.length === 1
    ? `snapshot '${snapshots[0]}'`
    : `${snapshots.length} snapshots (${snapshots.map((n) => `'${n}'`).join(", ")})`;
