import { isIPv4 } from "node:net";
import { listProfiles } from "./auth.mjs";
import { envLine } from "./env-file.mjs";
import { ParseArgsError } from "./error.mjs";
import { promptHidden, promptLine, stdinLines } from "./prompt.mjs";
import {
  RA_MARKER,
  isRolesAnywhereMode,
  readSigningIdentity,
  setupSteps,
} from "./roles-anywhere.mjs";
import { isInteractive, shellCommand } from "./style.mjs";

// Shared logic behind the provider *connection knobs* — the `--profile` /
// `--endpoint` / `--region` / `--keys` / `--roles-anywhere` options that say how a
// set signs in (docs/design/auth.md). Extracted from `commands/provider.mjs` when `setup`
// gained the same knobs (ADR-0055 onboarding; ADR-0023 "a second caller earns a
// lib primitive"): both `provider` (change/inspect an existing set) and `setup`
// (create one) turn these options into validated `AWS_*` values with
// `gatherProviderConfig`, then apply them their own way — `provider` writes the
// set's env file; `setup` populates the environment for its remote claim and
// persists them on a win. `readProviderConfig` is the write path's read twin —
// a parsed env bag back to the same five knobs — making this module the one
// home of the knob ↔ env-key mapping. This module only reads and validates
// (prompting for the secret); it never writes a file.

/**
 * The last few characters of an access key ID — enough to answer "which key?"
 * without dumping the whole thing into a status line. Key IDs are not secret
 * (consoles list them in full); this is brevity, not masking.
 * @param {string} keyId
 */
export const keyTail = (keyId) => `…${keyId.slice(-4)}`;

/** The env keys each setting is stored under — what clearing that setting removes. */
export const settingKeys = {
  profile: ["AWS_PROFILE"],
  // Clear both endpoint spellings: `--endpoint` writes the specific _S3 form,
  // but a hand-written AWS_ENDPOINT_URL would otherwise keep the endpoint live.
  endpoint: ["AWS_ENDPOINT_URL_S3", "AWS_ENDPOINT_URL"],
  region: ["AWS_REGION"],
  keys: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
  "roles-anywhere": [RA_MARKER],
};

/** @typedef {"profile" | "keys" | "roles-anywhere"} CredentialMode */

/**
 * Warn (but don't block) when a profile isn't in the user's AWS config, listing
 * the ones that are — the typo-catcher. Best-effort: `listProfiles` returns
 * `undefined` if the config can't be read, in which case validation is skipped.
 * @param {string} name
 */
async function warnIfUnknownProfile(name) {
  const profiles = await listProfiles();
  if (!profiles || profiles.includes(name)) {
    return;
  }
  const available = profiles.length
    ? `Profiles found in your AWS config: ${profiles.join(", ")}.`
    : `No profiles are configured in your AWS config.`;
  console.warn(
    `AWS profile '${name}' isn't in your AWS config yet.\n` +
      `${available}\n` +
      `s3cab will use it anyway.\n\n` +
      `To create the profile first:\n` +
      `  ${shellCommand(`aws configure --profile ${name}`)}\n\n` +
      `Or, for AWS IAM Identity Center:\n` +
      `  ${shellCommand("aws configure sso")}`,
  );
}

/**
 * Validate an `--endpoint` value: an absolute http(s) URL, or a typo'd endpoint
 * becomes the classic silent R2/B2 signature-mismatch trap later. Plain http is
 * allowed, for an S3 server on this machine or a NAS without TLS, but warned
 * about unless the host is loopback: a LAN name can't be told from a remote one.
 * A user name or password in the URL is refused: S3 never reads them, and every
 * place that shows the endpoint would print them.
 * @param {string} endpoint
 * @param {string} set - The set's name, to spell the https command.
 * @returns {string} The validated endpoint
 */
function validateEndpoint(endpoint, set) {
  const invalid = () =>
    new ParseArgsError(
      `Give the endpoint as a full URL, e.g. --endpoint https://<account>.r2.cloudflarestorage.com (got: ${endpoint})`,
    );
  // `new URL` drops tabs and line breaks, so it would pass one the env file can't hold.
  if (/\s/.test(endpoint)) {
    throw invalid();
  }
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw invalid();
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw invalid();
  }
  if (url.username || url.password) {
    throw new ParseArgsError(
      `Give the endpoint without a user name or password: s3cab signs in with the set's keys, profile or Roles Anywhere, never the URL (got: ${url.origin})`,
    );
  }
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    (isIPv4(url.hostname) && url.hostname.startsWith("127."));
  if (url.protocol === "http:" && !loopback) {
    const secure = new URL(url);
    secure.protocol = "https:";
    console.warn(
      `Backups sent to ${url.origin} aren't encrypted on the way: anyone on the network between ` +
        `can read your files, the snapshots that list them, and any session token. ` +
        `(The secret key itself is never sent.)\n\n` +
        `To switch to https, if the server offers it:\n` +
        `  ${shellCommand(`s3cab provider --endpoint ${secure.href.replace(/\/$/, "")} ${set}`)}`,
    );
  }
  return endpoint;
}

/**
 * Obtain the access-key pair without ever touching argv: prompt when stdin is a
 * terminal (key ID echoed, secret hidden), otherwise read two lines from stdin
 * (`printf '%s\n%s\n' "$ID" "$SECRET" | s3cab provider --keys <set>` — name the
 * set, since `--keys` is set-scoped; `setup … --keys` reads it the same way).
 * @returns {Promise<{ AWS_ACCESS_KEY_ID: string, AWS_SECRET_ACCESS_KEY: string }>}
 */
async function readKeys() {
  let id, secret;
  if (isInteractive(process.stdin)) {
    id = await promptLine("Access key ID: ");
    secret = await promptHidden("Secret access key (hidden): ");
  } else {
    [id = "", secret = ""] = await stdinLines(2);
  }
  if (!id || !secret) {
    throw new ParseArgsError(
      "Both an access key ID and a secret are needed — enter them at the prompts, or pipe them as two lines to --keys.",
    );
  }
  return { AWS_ACCESS_KEY_ID: id, AWS_SECRET_ACCESS_KEY: secret };
}

/**
 * The error `--roles-anywhere` raises when this machine has no complete Roles
 * Anywhere identity for the set's bucket yet. RA is a *machine* identity stood up
 * by `s3cab aws`, with its ARNs captured per bucket (ADR-0057/0105);
 * `setup`/`provider --roles-anywhere` only point a set at it, so writing the
 * marker with nothing behind it would make the very next cloud op fail on a
 * half-built identity. Point at the recipe instead (ADR-0030).
 * @param {string} [bucket] - The set's bucket, to spell the recipe for it.
 */
const rolesAnywhereNotReadyError = (bucket) =>
  new Error(
    `Set up the keyless Roles Anywhere identity before pointing a set at it.
This machine has no complete Roles Anywhere identity for bucket '${bucket ?? "<bucket>"}' yet.
Generate it and emit its templates:
${setupSteps(bucket)}`,
  );

/**
 * Turn the provider connection options into validated `AWS_*` values plus a human
 * summary of what was set (for the confirmation line). Enforces the one-mode rule
 * at the option level — a profile, access keys, and Roles Anywhere are alternative
 * sign-ins (ADR-0055/0057), so passing more than one is rejected — validates the
 * endpoint, trims the profile/region, and prompts for the key pair (never via
 * argv). Roles Anywhere is AWS-only, so it can't combine with a custom `--endpoint`
 * (ADR-0057), and it needs the machine identity to be complete *before* a set is
 * pointed at it ({@link rolesAnywhereNotReadyError}); it contributes the set's
 * `S3CAB_RA` marker to `updates`, no material. Callers apply the returned
 * `updates`: `provider` writes them to a set's env file (and clears the
 * credential modes in `replaces`); `setup` populates the environment for its
 * remote claim, then persists them on a win.
 * @param {{ set: string, profile?: string, endpoint?: string, region?: string,
 *   keys?: boolean, rolesAnywhere?: boolean, bucket?: string }} options - `set`
 *   and `bucket` are the set's, used only to spell the commands a message shows.
 * @returns {Promise<{ updates: Record<string, string>, summary: string[],
 *   replaces: CredentialMode[] }>} `replaces` holds the credential modes not
 *   chosen, or none when no mode was chosen.
 */
export async function gatherProviderConfig({
  set,
  profile,
  endpoint,
  region,
  keys,
  rolesAnywhere,
  bucket,
}) {
  /** @type {{ name: CredentialMode, given: boolean, phrase: string }[]} */
  const modes = [
    { name: "profile", given: profile !== undefined, phrase: "a profile" },
    { name: "keys", given: Boolean(keys), phrase: "access keys" },
    {
      name: "roles-anywhere",
      given: Boolean(rolesAnywhere),
      phrase: "Roles Anywhere",
    },
  ];
  const chosen = modes.filter((mode) => mode.given);
  if (chosen.length > 1) {
    throw new ParseArgsError(
      `Set one way to sign in, not ${chosen.map((mode) => mode.phrase).join(" and ")} — they are alternatives, not layers.`,
    );
  }
  const replaces = chosen.length
    ? modes.filter((mode) => !mode.given).map((mode) => mode.name)
    : [];
  if (rolesAnywhere && endpoint !== undefined) {
    throw new ParseArgsError(
      "Roles Anywhere is AWS-only, so it can't be combined with a custom --endpoint (that's for non-AWS S3 providers).",
    );
  }
  if (rolesAnywhere && !readSigningIdentity(bucket)) {
    throw rolesAnywhereNotReadyError(bucket);
  }
  /** @type {Record<string, string>} */
  const updates = {};
  /** @type {string[]} */
  const summary = [];
  if (rolesAnywhere) {
    updates[RA_MARKER] = "1";
    summary.push("Roles Anywhere (keyless)");
  }
  if (profile !== undefined) {
    const name = profile.trim();
    if (name === "") {
      throw new ParseArgsError(
        "Give a profile name, e.g. --profile work. To remove the profile, use --unset profile.",
      );
    }
    await warnIfUnknownProfile(name);
    updates.AWS_PROFILE = name;
    summary.push(`AWS profile '${name}'`);
  }
  if (endpoint !== undefined) {
    updates.AWS_ENDPOINT_URL_S3 = validateEndpoint(endpoint.trim(), set);
    summary.push(`endpoint ${updates.AWS_ENDPOINT_URL_S3}`);
  }
  if (region !== undefined) {
    const value = region.trim();
    if (value === "") {
      throw new ParseArgsError(
        "Give a region, e.g. --region auto. To remove the region, use --unset region.",
      );
    }
    updates.AWS_REGION = value;
    summary.push(`region ${value}`);
  }
  if (keys) {
    const pair = await readKeys();
    Object.assign(updates, pair);
    summary.push(`access keys (${keyTail(pair.AWS_ACCESS_KEY_ID)})`);
  }
  // A value the env file can't hold is refused now, before `setup` claims the
  // set in the bucket, not when the file is written after it.
  for (const [key, value] of Object.entries(updates)) {
    envLine(key, value);
  }
  return { updates, summary, replaces };
}

/**
 * The provider connection knobs a set's env file carries — the read twin of
 * {@link gatherProviderConfig}, and with it the one home of the knob ↔ env-key
 * mapping. Absent fields fall through to the ambient AWS setup. `keyId` names
 * the key (IDs are not secret — see {@link keyTail}); the secret never crosses.
 * @typedef {Object} ProviderConfig
 * @property {string} [profile]
 * @property {string} [endpoint]
 * @property {string} [region]
 * @property {string} [keyId]
 * @property {boolean} rolesAnywhere
 */

/**
 * Read the provider connection knobs from a parsed env bag (`parseEnvFile`) —
 * pure, so "which knobs does this set carry" is asked one way everywhere
 * (`provider`'s status view, `list`'s detail block) instead of each caller
 * re-spelling the env keys.
 * @param {NodeJS.Dict<string>} values
 * @returns {ProviderConfig}
 */
export function readProviderConfig(values) {
  return {
    profile: values.AWS_PROFILE,
    // This bag's own setting, so not s3.mjs's `customEndpoint`, which asks the
    // SDK about the whole environment. `||`: the SDK skips an empty variable.
    endpoint: values.AWS_ENDPOINT_URL_S3 || values.AWS_ENDPOINT_URL,
    region: values.AWS_REGION,
    keyId: values.AWS_ACCESS_KEY_ID,
    rolesAnywhere: isRolesAnywhereMode(values),
  };
}
