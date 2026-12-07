import assert from "node:assert/strict";
import { mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { useTempHome } from "../../test/helpers/temp-home.mjs";
import { resolveCredentials } from "./auth.mjs";
import { updateEnvFile } from "./env-file.mjs";
import { loadSet } from "./env.mjs";
import { writeSet } from "./sets.mjs";

// Adversarial read of #527. `applyEnv`'s rule that a set's keys replace the
// shell's credentials covers the AWS variables; the Roles Anywhere marker picks
// a credential mode too, ahead of the whole chain, and stays as the shell set it.
//
// One case per file: auth.mjs builds its chain once (auth.shell-keys.test.mjs).

const SET_KEY = "AKIASETSETSETSETSET0";

/** @type {NodeJS.ProcessEnv} */
let savedEnv;
beforeEach(() => {
  savedEnv = { ...process.env };
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("AWS_")) {
      delete process.env[name];
    }
  }
  mock.method(console, "warn", () => {});
});
afterEach(() => {
  mock.restoreAll();
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, savedEnv);
});

describe("a set that has saved access keys", () => {
  it(
    "signs in with them when the shell exports S3CAB_RA=1",
    {
      todo: "proposals/bugs.md: S3CAB_RA=1 exported in the shell overrides a set's saved keys",
    },
    async () => {
      await using dir = await mkdtempDisposable(join("test", ".tmp"));
      useTempHome(dir.path);
      // The shell: the marker of a Roles Anywhere set, exported.
      process.env.S3CAB_RA = "1";
      // The set: keys for a provider that isn't AWS, as `provider --keys` saves them.
      const { envPath } = writeSet("photos", { dirs: [dir.path], bucket: "b" });
      updateEnvFile(envPath, {
        AWS_ENDPOINT_URL_S3: "https://provider.example",
        AWS_ACCESS_KEY_ID: SET_KEY,
        AWS_SECRET_ACCESS_KEY: "set-secret",
      });

      loadSet("photos");
      const outcome = await resolveCredentials().then(
        ({ accessKeyId }) => accessKeyId,
        (/** @type {Error} */ error) => error.message.split("\n\n")[1],
      );

      assert.equal(outcome, SET_KEY);
    },
  );
});
