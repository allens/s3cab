import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { envSource, parseEnvFile } from "../lib/env.mjs";
import {
  ensureMachineIdentity,
  identityEnvPath,
} from "../lib/roles-anywhere.mjs";
import { listSets, readSet } from "../lib/sets.mjs";
import { useTempHome } from "../../test/helpers/temp-home.mjs";

// setup's provider-knob flow (ADR-0055): the knobs populate the environment for
// the remote claim (a set's credentials can't be configured before it exists) and
// are persisted to the new set's env on a win. set-marker is mocked so the claim
// outcome is controllable without a real bucket, and it snapshots the environment
// it saw so we can assert the populate; prompt is mocked for `--keys`.

let claimWins = true;
/** @type {NodeJS.ProcessEnv | undefined} the environment the claim saw. */
let envAtClaim;
mock.module("../lib/set-marker.mjs", {
  exports: {
    freshInfo: () => ({ owner: "me@here", claimed: "c", created: "c" }),
    claimRemoteSet: async () => {
      envAtClaim = { ...process.env };
      return claimWins;
    },
    readRemoteInfo: async () => ({
      owner: "someone-else",
      claimed: "20260101T0000",
      created: "20260101T0000",
    }),
    writeClaim: () => {},
    pushSetConfig: async () => {},
    keysNamingSet: async () => ({ folder: [], config: false }),
  },
});
mock.module("../lib/remote.mjs", {
  exports: { listRemoteSnapshots: async () => [] },
});

/** @type {string[]} Queued replies for the mocked key prompts. */
let promptLines = [];
mock.module("../lib/prompt.mjs", {
  exports: {
    promptLine: async () => promptLines.shift() ?? "",
    promptHidden: async () => promptLines.shift() ?? "",
    stdinLines: async (/** @type {number} */ n) => promptLines.splice(0, n),
  },
});

const { setup } = await import("./setup.mjs");

const mkTmpDir = async () => mkdtempDisposable(join("test", ".tmp"));

const stdin = /** @type {{ isTTY?: boolean }} */ (process.stdin);
/** @type {boolean | undefined} */
let savedTTY;
/** @type {NodeJS.ProcessEnv} */
let savedEnv;
beforeEach(() => {
  savedEnv = { ...process.env };
  savedTTY = stdin.isTTY;
  claimWins = true;
  envAtClaim = undefined;
  promptLines = [];
});
afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, savedEnv);
  stdin.isTTY = savedTTY;
});

/** @param {string} root */
function withMemberDir(root) {
  const home = useTempHome(root);
  const photos = join(root, "photos");
  mkdirSync(photos, { recursive: true });
  return { home, photos };
}

describe("setup provider knobs", () => {
  it("populates the environment for the claim and persists non-AWS keys on a win", async () => {
    await using dir = await mkTmpDir();
    const { photos } = withMemberDir(dir.path);
    stdin.isTTY = false; // --keys reads two piped lines
    promptLines = ["AKIAEXAMPLE", "sooper-secret"];

    await setup([photos], {
      set: "photos",
      bucket: "my-bucket",
      endpoint: "https://acct.r2.cloudflarestorage.com",
      region: "auto",
      keys: true,
    });

    // The claim saw the endpoint + keys, so it could authenticate the first touch.
    assert.equal(
      envAtClaim?.AWS_ENDPOINT_URL_S3,
      "https://acct.r2.cloudflarestorage.com",
    );
    assert.equal(envAtClaim?.AWS_ACCESS_KEY_ID, "AKIAEXAMPLE");
    // And they're persisted to the new set's env for later commands.
    const env = parseEnvFile(readSet("photos").envPath);
    assert.equal(
      env.AWS_ENDPOINT_URL_S3,
      "https://acct.r2.cloudflarestorage.com",
    );
    assert.equal(env.AWS_REGION, "auto");
    assert.equal(env.AWS_ACCESS_KEY_ID, "AKIAEXAMPLE");
    assert.equal(env.AWS_SECRET_ACCESS_KEY, "sooper-secret");
    assert.equal(env.S3CAB_BUCKET, "my-bucket"); // the bucket too
  });

  it("populates and persists an AWS profile on a win", async () => {
    await using dir = await mkTmpDir();
    const { photos } = withMemberDir(dir.path);
    // Redirect the AWS config so the profile is known (no typo warning).
    const cfg = join(dir.path, "aws-config");
    writeFileSync(cfg, "[profile work]\nregion = eu-west-1\n");
    process.env.AWS_CONFIG_FILE = cfg;
    process.env.AWS_SHARED_CREDENTIALS_FILE = join(dir.path, "none");

    await setup([photos], {
      set: "photos",
      bucket: "my-bucket",
      profile: "work",
    });

    assert.equal(envAtClaim?.AWS_PROFILE, "work");
    assert.equal(envSource("AWS_PROFILE"), "the setup command");
    assert.equal(envSource("S3CAB_BUCKET"), "the setup command");
    assert.equal(parseEnvFile(readSet("photos").envPath).AWS_PROFILE, "work");
  });

  it("runs the claim in Roles Anywhere mode and persists the marker once the identity is complete", async () => {
    await using dir = await mkTmpDir();
    const { photos } = withMemberDir(dir.path);
    // The positive twin of setup.test.mjs's "refuses --roles-anywhere … no
    // identity": with the identity's files *and* the bucket's captured ARNs in place,
    // the readiness gate (shared with `provider`, lib/provider.mjs) lets it through.
    ensureMachineIdentity();
    writeFileSync(
      identityEnvPath("my-bucket"),
      "S3CAB_RA_TRUST_ANCHOR_ARN=arn:ta\nS3CAB_RA_PROFILE_ARN=arn:profile\n" +
        "S3CAB_RA_ROLE_ARN=arn:role\nAWS_REGION=eu-west-1\n" +
        "S3CAB_RA_STACK=s3cab-my-bucket-0a1b2c3d\n",
    );

    await setup([photos], {
      set: "photos",
      bucket: "my-bucket",
      "roles-anywhere": true,
    });

    assert.equal(envAtClaim?.S3CAB_RA, "1"); // the claim authenticated as RA
    // …with the bucket in scope, which is how the signer picks its ARNs.
    assert.equal(envAtClaim?.S3CAB_BUCKET, "my-bucket");
    assert.equal(parseEnvFile(readSet("photos").envPath).S3CAB_RA, "1");
  });

  it("refuses a secret no env file can hold before claiming the set", async () => {
    await using dir = await mkTmpDir();
    const { photos } = withMemberDir(dir.path);
    stdin.isTTY = false;
    promptLines = ["AKIAEXAMPLE", "a'b`c\"d#e"];

    await assert.rejects(
      () =>
        setup([photos], {
          set: "photos",
          bucket: "my-bucket",
          endpoint: "https://acct.r2.cloudflarestorage.com",
          keys: true,
        }),
      /can't save this value \(AWS_SECRET_ACCESS_KEY\)/,
    );
    // Refused before the claim, so the bucket holds no half-made set.
    assert.equal(envAtClaim, undefined);
    assert.equal(listSets().includes("photos"), false);
  });

  it("persists nothing on a lost claim — no set is created locally", async () => {
    await using dir = await mkTmpDir();
    const { photos } = withMemberDir(dir.path);
    claimWins = false;
    stdin.isTTY = false;
    promptLines = ["AKIAEXAMPLE", "sooper-secret"];

    await assert.rejects(
      () =>
        setup([photos], {
          set: "photos",
          bucket: "my-bucket",
          endpoint: "https://acct.r2.cloudflarestorage.com",
          keys: true,
        }),
      /already exists in bucket/,
    );
    // The claim ran with the gathered creds, but nothing was written locally.
    assert.equal(envAtClaim?.AWS_ACCESS_KEY_ID, "AKIAEXAMPLE");
    assert.equal(listSets().includes("photos"), false);
  });
});
