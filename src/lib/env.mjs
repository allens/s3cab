import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { isENOENT } from "./error.mjs";
import { s3cabDir } from "./home.mjs";
import { resolveSet } from "./sets.mjs";

/** @import { BackupSet } from "./sets.mjs" */

// s3cab's environment-file loading — *what configuration applies* (the set's
// bucket, region, endpoint, profile), distinct from *how credentials are
// obtained* (the standard AWS chain in src/lib/auth.mjs). There is one s3cab
// layer (bar `setup`'s own options, applied before the set's file exists): a
// set's own env file, applied over the ambient shell (set > shell, a
// file value always beating the shell, never the cwd `.env`, never `~/.aws/*`) —
// specified in docs/design/auth.md; this module implements it. The machine-wide
// default is the ambient AWS setup itself (~/.aws, a default profile, exported
// AWS_*), not a parallel s3cab file — ADR-0055 dropped the former per-user layer
// as a mechanism competing with the standard chain (ADR-0015). Files are parsed
// with the built-in `util.parseEnv` (no dotenv dep, ADR-0005), so the
// set-over-shell precedence is enforced by *us*.
//
// One door (ADR-0022, as amended): `loadSet(name)` resolves a set *and* applies
// its env layer (~/.s3cab/sets/<set>/env) over the ambient shell. Every command
// that takes a set argument routes through it; a command addressed by bucket
// (`upload --bucket`, `hashes`, `verify`, `cleanup`, `delete`) deliberately loads
// no s3cab layer at all and runs on the ambient AWS setup.
//
// ADR-0022 originally described *two* doors, the other being a `loadEnv()` called
// once at the entry point to apply a per-user `~/.s3cab/env` layer. ADR-0055
// removed that layer, which left `loadEnv` loading nothing and existing only to
// set a `__S3CAB_ENV_LOADED` flag that `s3.mjs` asserted — a tripwire for a
// library consumer who skipped it, in a package that exposes no library entry
// point (no `main`, no barrel, dispatch runs as a top-level side effect). Both
// were retired; the set door is the whole mechanism now.

/**
 * Parse an env file into a plain object, or `{}` if it doesn't exist. Synchronous
 * because `loadSet` is, and it runs on the synchronous path into a command body
 * (before any client is built). Exported so
 * the `aws` command's get-mode can read a single scope's file (the value set
 * *there*, before layering).
 * @param {string} path
 * @returns {NodeJS.Dict<string>}
 */
export function parseEnvFile(path) {
  try {
    return parseEnv(readFileSync(path, "utf8"));
  } catch (error) {
    if (isENOENT(error)) {
      return {};
    }
    throw error;
  }
}

/** Absolute paths of env files already merged into process.env this run. */
const appliedEnvFiles = new Set();

/**
 * The set `loadSet` most recently resolved (its name + env-file path), or
 * `undefined` if no set command ran this invocation — e.g. `upload --bucket`
 * resolves no set. Lets the credential error (auth.mjs's `noCredentialsError`)
 * name the set and point at its env file, without threading the set down through
 * the SDK client that calls `resolveCredentials`. Last-writer-wins, like the env
 * layering itself; a single CLI command resolves at most one set.
 * @type {{ name: string, envPath: string } | undefined}
 */
let _loadedSet;

/** The set whose env layer is loaded (name + env-file path), for error messages
 * that name it; `undefined` when no set command ran (see {@link _loadedSet}). */
export const loadedSet = () => _loadedSet;

/**
 * Which env layer last set each key: variable name → human label
 * (`set 'photos' config`, or `the setup command` for the options `setup`
 * applies before the set's file exists). A key present in process.env but
 * *absent* here came
 * from outside s3cab's layering — a shell export, a Node `--env-file`, the parent
 * process — which is exactly what `envSource` reports as "your environment".
 * Module-level like `appliedEnvFiles`: the set layer is applied over the shell,
 * last writer wins, matching the effective process.env value.
 * @type {Map<string, string>}
 */
const envSources = new Map();

/**
 * Read one env file and merge its layer into process.env, once. Skipping an
 * already-applied file keeps precedence correct across the user/set loads (a
 * later call must not re-apply a lower layer over a higher one) — and, since the
 * guard is checked *before* the read, also avoids re-parsing the file on a repeat
 * call (e.g. `backup` → `loadSet`, then its `snapshot` → `loadSet` again).
 *
 * A missing/empty file (`{}`) is *not* recorded as applied — there was nothing to
 * apply, so a file created later in the same process (e.g. by `setup`)
 * still loads on a subsequent call instead of being skipped forever.
 * @param {string} path
 * @param {string} label - Where this layer's values came from, for `envSource`.
 */
function applyEnvLayer(path, label) {
  if (appliedEnvFiles.has(path)) {
    return;
  }
  const values = parseEnvFile(path);
  if (Object.keys(values).length === 0) {
    return;
  }
  applyEnv(values, label);
  appliedEnvFiles.add(path);
}

/**
 * The variables that pick or carry credentials in the standard AWS chain: a
 * profile, and the keys with what the SDK's `fromEnv` folds in beside them.
 */
const credentialVariables = [
  "AWS_PROFILE",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_CREDENTIAL_EXPIRATION",
  "AWS_CREDENTIAL_SCOPE",
  "AWS_ACCOUNT_ID",
];

/**
 * Remove variables from process.env, and the record of who set them.
 * @param {string[]} names
 */
function unsetEnv(names) {
  for (const name of names) {
    delete process.env[name];
    envSources.delete(name);
  }
}

/**
 * Merge values into process.env and record `label` as where they came from, so
 * `envSource` names it instead of "your environment".
 *
 * Keys replace every credential variable, not one at a time: merged, an
 * exported `AWS_PROFILE` would win over them, and an exported
 * `AWS_SESSION_TOKEN` would go out with them to the set's endpoint. A profile
 * replaces only `AWS_PROFILE`, because one with `credential_source =
 * Environment` signs in with the keys the shell exports; that leans on the SDK
 * ignoring those keys under any other profile (auth.shell-keys.test.mjs). A
 * set's `AWS_ENDPOINT_URL` replaces an exported `AWS_ENDPOINT_URL_S3`, which
 * the S3 library would otherwise take first (`customEndpoint`, s3.mjs); its
 * `AWS_ENDPOINT_URL_S3` leaves the shell's `AWS_ENDPOINT_URL` for the other
 * services, such as STS. Either spelling is refused under
 * `AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true`, which makes the library ignore
 * both. Not by dropping that variable: it turns off every service's configured
 * endpoint, so dropping it would send STS to endpoints the user turned off.
 * @param {NodeJS.Dict<string>} values
 * @param {string} label - e.g. `set 'photos' config`
 */
export function applyEnv(values, label) {
  const ignored =
    values.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS ??
    process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS;
  if (
    (values.AWS_ENDPOINT_URL || values.AWS_ENDPOINT_URL_S3) &&
    ignored === "true"
  ) {
    throw ignoredEndpointError(label);
  }
  if (values.AWS_ACCESS_KEY_ID || values.AWS_SECRET_ACCESS_KEY) {
    unsetEnv(credentialVariables);
  }
  if (values.AWS_ENDPOINT_URL) {
    unsetEnv(["AWS_ENDPOINT_URL_S3"]);
  }
  Object.assign(process.env, values);
  for (const key of Object.keys(values)) {
    envSources.set(key, label);
  }
}

/**
 * The error for an endpoint the environment turns off.
 * @param {string} label - Where the endpoint came from
 * @returns {Error}
 */
const ignoredEndpointError = (label) =>
  new Error(
    `Your environment turns off the endpoint s3cab sends this set's requests ` +
      `to, so they would go to AWS instead (AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true, ` +
      `with an endpoint from ${label}).\n\n` +
      `Remove AWS_IGNORE_CONFIGURED_ENDPOINT_URLS from your environment, or set ` +
      `it to false, then run the command again.`,
  );

/**
 * Where an effective environment variable came from — the label `envSources`
 * recorded (a set's config, or `setup`'s own options), or "your environment" for
 * anything s3cab didn't set itself: a shell export, a Node `--env-file`, the
 * parent process, all
 * indistinguishable once merged into process.env before we ran. `undefined` when
 * the variable isn't set at all.
 *
 * Feeds the auth notice (`authNotice` in s3.mjs) and the identity line every
 * request-time rejection carries (`credentialsUsed` in auth.mjs), so a surprising
 * credential — a profile exported in the shell long ago, say — is traceable
 * at a glance instead of a silent mystery. Which is exactly why it takes the
 * variable name rather than hard-coding `AWS_PROFILE`: **provenance is the whole
 * point, so no caller may assume it.** Claiming a key came from the set when the
 * shell supplied it would be the same silent mystery, one variable over.
 * @param {string} name - The variable to trace, e.g. `AWS_PROFILE`.
 * @returns {string | undefined}
 */
export function envSource(name) {
  if (!process.env[name]) {
    return undefined;
  }
  return envSources.get(name) ?? "your environment";
}

/**
 * Resolve a backup set *and* apply its env layer — the door every set-accepting
 * command routes through. `resolveSet` (sets.mjs) picks the set (sole-set
 * default), then this applies that set's `~/.s3cab/sets/<set>/env` over the
 * ambient shell (set > shell — the one s3cab layer, ADR-0055).
 *
 * Reading the set env file is not an AWS client build, so routing the local
 * commands (`snapshot`/`compare`/`tree`/`list`) through this keeps them cred-free
 * — they still never construct a client (see docs/adr/0022).
 * @param {string} [setName] - Backup set (default: the only set)
 * @returns {BackupSet}
 */
export function loadSet(setName) {
  const set = resolveSet(setName);
  announceHome();
  _loadedSet = { name: set.name, envPath: set.envPath };
  applyEnvLayer(set.envPath, `set '${set.name}' config`);
  return set;
}

/** Whether {@link announceHome} has already run this invocation. */
let homeAnnounced = false;

/**
 * Name s3cab's home directory once per run, in full.
 *
 * Two jobs. It is the **absolute** counterpart to the `~` every other path is
 * shortened to (`tildeify`, home.mjs): `~` expands in PowerShell and in a POSIX
 * shell but *not* in `cmd.exe`, where the only way back to a real path is to
 * paste this line and the shortened remainder together. And when `S3CAB_HOME` is
 * overridden, nothing else on screen says which state directory is live.
 *
 * Here rather than at the entry point, which runs for every command including
 * `--help` and `--version` — those touch no state and print no paths. `loadSet` is
 * the door every *set* command routes through (ADR-0022) — and it can run twice
 * in one invocation (a porcelain command and the plumbing it composes), hence the
 * flag.
 */
function announceHome() {
  if (homeAnnounced) {
    return;
  }
  homeAnnounced = true;
  console.warn("Using s3cab home", `'${s3cabDir()}'`);
}
