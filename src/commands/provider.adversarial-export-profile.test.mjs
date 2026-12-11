import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { credentialsUsed, resolveCredentials } from "../lib/auth.mjs";
import { loadSet } from "../lib/env.mjs";
import { readSet, writeSet } from "../lib/sets.mjs";
import { useTempHome } from "../../test/helpers/temp-home.mjs";

// End to end: `provider --keys` on a set whose profile was written by hand as
// `export AWS_PROFILE=…`. The one-mode clearing doesn't find that line
// (env-file.adversarial-spellings.test.mjs), so the set keeps both, and the SDK
// takes a profile over keys.
//
// One case per file: auth.mjs builds its chain once (auth.shell-keys.test.mjs).

/** @type {string[]} */
let promptLines = [];
mock.module("../lib/prompt.mjs", {
  exports: {
    promptLine: async () => promptLines.shift() ?? "",
    promptHidden: async () => promptLines.shift() ?? "",
    stdinLines: async (/** @type {number} */ count) =>
      promptLines.splice(0, count),
  },
});
const { provider } = await import("./provider.mjs");

const SET_KEY = "AKIASETSETSETSETSET0";
const PROFILE_KEY = "AKIAPROFILEPROFILE00";

const stdin = /** @type {{ isTTY?: boolean }} */ (process.stdin);
/** @type {boolean | undefined} */
let savedTTY;
/** @type {NodeJS.ProcessEnv} */
let savedEnv;
beforeEach(() => {
  savedEnv = { ...process.env };
  savedTTY = stdin.isTTY;
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("AWS_")) {
      delete process.env[name];
    }
  }
  // Exported in the shell, it picks the sign-in ahead of the whole chain.
  delete process.env.S3CAB_RA;
  mock.method(console, "warn", () => {});
});
afterEach(() => {
  mock.restoreAll();
  stdin.isTTY = savedTTY;
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, savedEnv);
});

describe("a set switched from a hand-written `export AWS_PROFILE=` to keys", () => {
  it(
    "signs in with the keys `provider --keys` saved",
    {
      todo: "proposals/bugs.md: provider says a set's keys or profile are cleared or replaced, and they stay in use",
    },
    async () => {
      await using dir = await mkdtempDisposable(join("test", ".tmp"));
      useTempHome(dir.path);
      const credentials = join(dir.path, "credentials");
      writeFileSync(
        credentials,
        `[personal]\naws_access_key_id = ${PROFILE_KEY}\naws_secret_access_key = profile-secret\n`,
      );
      process.env.AWS_SHARED_CREDENTIALS_FILE = credentials;
      process.env.AWS_CONFIG_FILE = join(dir.path, "no-config");
      writeSet("photos", { dirs: [dir.path], bucket: "my-bucket" });
      writeFileSync(
        readSet("photos").envPath,
        "export AWS_PROFILE=personal\n",
        {
          flag: "a",
        },
      );

      stdin.isTTY = false;
      promptLines = [SET_KEY, "set-secret"];
      const said = await provider("photos", {
        keys: true,
        endpoint: "https://provider.example",
      });
      loadSet("photos");
      const { accessKeyId } = await resolveCredentials();

      assert.equal(
        accessKeyId,
        SET_KEY,
        `provider said "${said}", and then: ${credentialsUsed()}`,
      );
    },
  );
});
