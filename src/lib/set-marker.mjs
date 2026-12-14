import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { NotHeldError, isENOENT } from "./error.mjs";
import { localMoment } from "./format.mjs";
import { parseLines } from "./read-lines.mjs";
import { deleteObject, getText, listObjects, putText } from "./s3.mjs";
import { isSetName } from "./sets.mjs";
import { shellCommand } from "./style.mjs";
import { userAtMachine } from "./user-at-machine.mjs";

// Who holds a set, and s3cab's copy of its config (ADR-0108):
//
//   snapshots/<set>.info            the format's ownership marker: OWNER, CLAIMED, CREATED
//   .s3cab/sets/<set>/dirs.txt      s3cab's copy of the member directories, in its own
//   .s3cab/sets/<set>/exclude.txt   client folder (ADR-0107); exclude.txt only if the set has one
//   ~/.s3cab/sets/<set>/claim       the text this machine wrote to `.info`: it holds the set while they match
//
// The set's `env` is never uploaded: it may hold credentials, and the secret boundary is
// the push list in `pushSetConfig`, not where the files sit.

/**
 * The S3 key of a set's ownership marker, `snapshots/<set>.info`.
 * @param {string} set
 * @returns {string}
 */
export const remoteInfoKey = (set) => `snapshots/${set}.info`;

/**
 * What a key under `snapshots/` is: a set's marker (`snapshots/<set>.info`,
 * no `file`) or a key under its folder (`snapshots/<set>/<file>`, `file` empty
 * for the folder marker a console makes). Only a canonical name
 * (`[a-z0-9-]+`, ADR-0024) is a set's, so a stray key — `snapshots/.info`,
 * `snapshots/Photos.info`, a note dropped in the console — is `undefined`
 * rather than a phantom set. The one reader of the layout: `listRemoteSets`
 * and remote.mjs's `listSnapshotFiles` both go through it.
 * @param {string} key
 * @returns {{ set: string, file?: string } | undefined}
 */
export function parseSnapshotsKey(key) {
  const match = /^snapshots\/([^/]+?)(\.info|\/(.*))$/s.exec(key);
  if (!match?.[1] || !isSetName(match[1])) {
    return undefined;
  }
  return match[3] === undefined
    ? { set: match[1] }
    : { set: match[1], file: match[3] };
}

/** Where s3cab keeps its copy of every set's config, one folder per set. */
const CONFIG_ROOT = ".s3cab/sets/";

/**
 * The S3 key prefix of s3cab's copy of a set's config, `.s3cab/sets/<set>/`.
 * @param {string} set
 * @returns {string}
 */
export const remoteConfigPrefix = (set) => `${CONFIG_ROOT}${set}/`;

/**
 * @param {string} bucket
 * @param {string} set
 */
const infoUri = (bucket, set) => `s3://${bucket}/${remoteInfoKey(set)}`;

/**
 * @param {string} bucket
 * @param {string} set
 * @param {string} file
 */
const configUri = (bucket, set, file) =>
  `s3://${bucket}/${remoteConfigPrefix(set)}${file}`;

/**
 * A set's ownership marker. `owner` and `claimed` together are the pair a
 * holder keeps and checks; `created` never changes.
 * @typedef {Object} SetInfo
 * @property {string} owner - The holder, as `user@machine`
 * @property {string} claimed - When the holder claimed the set or took it over: a UTC instant
 * @property {string} created - When the set was first claimed: a UTC instant
 */

/**
 * A marker for this machine, claimed now.
 * @param {string} [created] - The set's `CREATED`, kept on a takeover; a new set's, or an empty one, is now
 * @returns {SetInfo}
 */
export function freshInfo(created) {
  const claimed = localMoment("seconds").instant;
  // `||`, not `??`: a `.info` with no `CREATED` line parses as an empty one.
  return { owner: userAtMachine(), claimed, created: created || claimed };
}

/**
 * @param {SetInfo} info
 * @returns {string}
 */
export const formatInfo = ({ owner, claimed, created }) =>
  `OWNER=${owner}\nCLAIMED=${claimed}\nCREATED=${created}\n`;

/**
 * Read `KEY=value` text by the spec's `.info` rule (guide/format.md): split on
 * LF, strip one trailing CR, split each line at its first `=`, skip a line
 * with no `=`. Not `parseEnv`: `#` starts a comment there, which would cut
 * short a user name holding one. A lock's body (locks.mjs) is read the same
 * way, which is why the line rule is exported apart from the marker's keys.
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function infoFields(text) {
  /** @type {Record<string, string>} */
  const fields = {};
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const cut = line.indexOf("=");
    if (cut !== -1) {
      fields[line.slice(0, cut)] = line.slice(cut + 1);
    }
  }
  return fields;
}

/**
 * A set's marker from its text: the three keys, unknown ones skipped.
 * @param {string} text
 * @returns {SetInfo}
 */
export function parseInfo(text) {
  const fields = infoFields(text);
  return {
    owner: fields.OWNER ?? "",
    claimed: fields.CLAIMED ?? "",
    created: fields.CREATED ?? "",
  };
}

/**
 * Claim a set by creating its marker with a conditional PUT: `true` if this
 * machine created it, `false` if a marker was already there.
 * @param {string} bucket
 * @param {string} set
 * @param {SetInfo} info
 * @returns {Promise<boolean>}
 */
export function claimRemoteSet(bucket, set, info) {
  return putText(infoUri(bucket, set), formatInfo(info), { noClobber: true });
}

/**
 * Read a set's marker, or `undefined` if it has none.
 * @param {string} bucket
 * @param {string} set
 * @returns {Promise<SetInfo | undefined>}
 */
export async function readRemoteInfo(bucket, set) {
  const text = await getText(infoUri(bucket, set));
  return text === undefined ? undefined : parseInfo(text);
}

/**
 * Overwrite a set's marker: a takeover of a set that already has one.
 * @param {string} bucket
 * @param {string} set
 * @param {SetInfo} info
 * @returns {Promise<void>}
 */
export async function writeRemoteInfo(bucket, set, info) {
  await putText(infoUri(bucket, set), formatInfo(info));
}

/**
 * A `claim` file's text, or `undefined` when there is none.
 * @param {string} claimPath
 * @returns {string | undefined}
 */
function claimText(claimPath) {
  try {
    return readFileSync(claimPath, "utf8");
  } catch (error) {
    if (isENOENT(error)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * The pair in a `claim` file's text, or `undefined` when it holds none: no
 * file, or one with an empty `OWNER` or `CLAIMED`, as a stop part-way through
 * `writeClaim` leaves it. Such a file would otherwise match a marker with
 * neither line.
 * @param {string | undefined} text
 * @returns {SetInfo | undefined}
 */
function parseClaim(text) {
  const claim = parseInfo(text ?? "");
  return claim.owner && claim.claimed ? claim : undefined;
}

/**
 * The pair this machine stored when it claimed the set (`parseClaim`).
 * @param {string} claimPath - The set's `claim` file
 * @returns {SetInfo | undefined}
 */
export const readClaim = (claimPath) => parseClaim(claimText(claimPath));

/**
 * Store the marker this machine just wrote, making it the set's holder here.
 * @param {string} claimPath - The set's `claim` file
 * @param {SetInfo} info
 */
export function writeClaim(claimPath, info) {
  writeFileSync(claimPath, formatInfo(info));
}

/**
 * Whether this machine holds the set: it has a stored pair, and the bucket's
 * marker carries the same `OWNER` and `CLAIMED`, compared as text and never
 * recomputed (ADR-0108).
 * @param {string} bucket
 * @param {string} set
 * @param {string} claimPath - The set's `claim` file
 * @returns {Promise<{ held: boolean, mine: SetInfo | undefined, info: SetInfo | undefined }>}
 *   `mine` is the stored pair, `info` the bucket's marker
 */
export async function holding(bucket, set, claimPath) {
  const mine = readClaim(claimPath);
  const info = await readRemoteInfo(bucket, set);
  return { held: matches(mine, info), mine, info };
}

/**
 * @param {SetInfo | undefined} mine
 * @param {SetInfo | undefined} info
 * @returns {boolean}
 */
const matches = (mine, info) =>
  Boolean(mine && info?.owner === mine.owner && info.claimed === mine.claimed);

/**
 * Refuse unless this machine holds the set (`holding`). A `claim` file that
 * doesn't match can never match again, so it is deleted, leaving the set
 * read-only here. Not the file as it is by then: a `takeover` on this machine
 * may have stored a new pair while the marker was read, and that one is
 * checked instead.
 * @param {string} bucket
 * @param {string} set
 * @param {string} claimPath - The set's `claim` file
 * @returns {Promise<void>}
 */
export async function assertHeld(bucket, set, claimPath) {
  let text = claimText(claimPath);
  for (;;) {
    const info = await readRemoteInfo(bucket, set);
    const mine = parseClaim(text);
    if (matches(mine, info)) {
      return;
    }
    const now = claimText(claimPath);
    if (now === text) {
      rmSync(claimPath, { force: true });
      throw notHeldError(set, info?.owner, Boolean(mine));
    }
    text = now;
  }
}

/**
 * Why a backup, an upload or a forget was refused on a set this machine doesn't
 * hold, and the command that makes it the holder.
 * @param {string} set
 * @param {string | undefined} holder - The marker's `OWNER`, if it has one
 * @param {boolean} lost - This machine held the set until now
 * @returns {NotHeldError}
 */
const notHeldError = (set, holder, lost) => {
  let state = lost
    ? `no longer has a holder in its bucket`
    : `has no holder in its bucket`;
  let instead = "";
  if (holder === userAtMachine()) {
    // A cloned machine or a restored `~/.s3cab` keeps this machine's name.
    state = lost
      ? `has been taken over by ${holder}, this machine's own name, under ` +
        `another claim: a cloned machine or a restored ~/.s3cab has a copy of ` +
        `this machine's claim, or a takeover here stopped part-way`
      : `is held by ${holder}, this machine's own name, but this machine ` +
        `keeps no claim for it: it lost its claim (a reinstall or a new ` +
        `~/.s3cab), a cloned machine or a restored ~/.s3cab has a copy of it, ` +
        `or a takeover here stopped part-way`;
  } else if (holder) {
    state = lost
      ? `has been taken over by ${holder}`
      : `is held by ${holder}, not this machine`;
    instead = `, so that ${holder}'s backups of it are refused instead`;
  }
  return new NotHeldError(
    `Backup set '${set}' ${state}. This machine can't back it up or forget its ` +
      `snapshots, only list and restore it.\n\n` +
      `To make this machine the holder${instead}:\n` +
      `  ${shellCommand(`s3cab takeover ${set}`)}`,
    holder,
  );
};

/**
 * Publish s3cab's copy of a set's config, mirroring the local set: `dirs.txt`
 * always, and `exclude.txt` only when the set has one. When it doesn't, any
 * remote `exclude.txt` is deleted, so a later takeover can't bring back
 * patterns the user removed.
 * @param {string} bucket
 * @param {string} set
 * @param {object} config
 * @param {string[]} config.dirs - Member directories (absolute paths)
 * @param {string} [config.exclude] - The exclude file's verbatim text, if any
 * @returns {Promise<void>}
 */
export async function pushSetConfig(bucket, set, { dirs, exclude }) {
  await putText(configUri(bucket, set, "dirs.txt"), dirs.join("\n") + "\n");
  // An empty file counts as none: `readSetConfig` reads one back as none
  // anyway, and the SDK prints a "Stream of unknown length" warning on every
  // PUT of an empty string.
  if (!exclude) {
    await deleteObject(configUri(bucket, set, "exclude.txt"));
  } else {
    await putText(configUri(bucket, set, "exclude.txt"), exclude);
  }
}

/**
 * Read s3cab's copy of a set's config back. `dirs` is parsed like the local
 * `dirs.txt` (comments and blank lines dropped); `exclude` is the file's
 * verbatim text, `undefined` when the set has none or an empty one.
 * @param {string} bucket
 * @param {string} set
 * @returns {Promise<{ dirs: string[], exclude: string | undefined }>}
 */
export async function readSetConfig(bucket, set) {
  const dirsText = await getText(configUri(bucket, set, "dirs.txt"));
  const dirs = parseLines(dirsText ?? "");
  const excludeText = await getText(configUri(bucket, set, "exclude.txt"));
  const exclude = excludeText || undefined;
  return { dirs, exclude };
}

/**
 * The names of the sets in a bucket, sorted: every `snapshots/<set>/` folder
 * and `snapshots/<set>.info` marker, so a set with a marker and no snapshots
 * yet counts too (`parseSnapshotsKey` says what counts).
 * @param {string} bucket
 * @returns {Promise<string[]>}
 */
export async function listRemoteSets(bucket) {
  /** @type {Set<string>} */
  const names = new Set();
  for await (const { Key } of listObjects(`s3://${bucket}/snapshots/`)) {
    const set = parseSnapshotsKey(Key ?? "")?.set;
    if (set) {
      names.add(set);
    }
  }
  return [...names].sort();
}

/**
 * The sets s3cab's copy of a set's config names, one per `.s3cab/sets/<set>/`
 * folder: what still says a set exists once everything under the prefix
 * `snapshots/<set>` is gone, marker and folder alike, as a lifecycle rule or
 * `aws s3 rm --recursive s3://<bucket>/snapshots/<set>` removes them.
 * @param {string} bucket
 * @returns {Promise<Set<string>>}
 */
export async function listConfiguredSets(bucket) {
  /** @type {Set<string>} */
  const names = new Set();
  for await (const { Key = "" } of listObjects(
    `s3://${bucket}/${CONFIG_ROOT}`,
  )) {
    const [set = "", ...rest] = Key.slice(CONFIG_ROOT.length).split("/");
    if (rest.length > 0 && isSetName(set)) {
      names.add(set);
    }
  }
  return names;
}

/**
 * What besides a marker and snapshots still names one set: the keys under
 * `snapshots/<set>/`, and whether s3cab's copy of its config is there. The
 * same keys `listRemoteSets` and `listConfiguredSets` count, for one set,
 * without listing every set's.
 * @param {string} bucket
 * @param {string} set
 * @returns {Promise<{ folder: string[], config: boolean }>}
 */
export async function keysNamingSet(bucket, set) {
  /** @type {string[]} */
  const folder = [];
  for await (const { Key = "" } of listObjects(
    `s3://${bucket}/snapshots/${set}/`,
  )) {
    folder.push(Key);
  }
  let config = false;
  for await (const { Key } of listObjects(
    `s3://${bucket}/${remoteConfigPrefix(set)}`,
  )) {
    config = Boolean(Key);
    break;
  }
  return { folder, config };
}

/**
 * Take a set out of the bucket once its last snapshot is gone: whatever is
 * under s3cab's copy of its config, the folder key a console makes, then its
 * marker — so a set whose snapshots `forget` removed on purpose is no longer
 * one `verify` reports or `cleanup` refuses over. Any other file under
 * `snapshots/<set>/` was put there by hand and isn't s3cab's to delete, so it
 * stays, and still names the set: those keys are returned, for the caller to
 * name. The marker goes last: a run stopped before it leaves a set its holder
 * can still `forget` from.
 * @param {string} bucket
 * @param {string} set
 * @returns {Promise<string[]>} The keys left under `snapshots/<set>/`
 */
export async function removeRemoteSet(bucket, set) {
  const config = `s3://${bucket}/${remoteConfigPrefix(set)}`;
  for await (const { Key = "" } of listObjects(config)) {
    await deleteObject(`s3://${bucket}/${Key}`);
  }
  await deleteObject(`s3://${bucket}/snapshots/${set}/`);
  await deleteObject(infoUri(bucket, set));
  /** @type {string[]} */
  const left = [];
  for await (const { Key = "" } of listObjects(
    `s3://${bucket}/snapshots/${set}/`,
  )) {
    left.push(Key);
  }
  return left;
}
