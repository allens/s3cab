import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { parseEnvFile } from "../lib/env.mjs";
import { readSet, writeSet } from "../lib/sets.mjs";
import { useTempHome } from "../../test/helpers/temp-home.mjs";
import { provider } from "./provider.mjs";

// Adversarial read of #527/#528, at the command: what `provider` tells the user
// about keys it didn't remove. The cause is in lib/env-file.mjs
// (env-file.adversarial-spellings.test.mjs).

const SECRET = "oldSecretOLDSECRETold0000000000000000000";
const OPEN = {
  todo: "proposals/bugs.md: provider says a set's keys or profile are cleared or replaced, and they stay in use",
};

/** @type {NodeJS.ProcessEnv} */
let savedEnv;
beforeEach(() => {
  savedEnv = { ...process.env };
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

/** A set whose keys were pasted in as a provider's `export` lines. */
function setWithExportedKeys() {
  writeSet("photos", { dirs: ["/data/photos"], bucket: "my-bucket" });
  const { envPath } = readSet("photos");
  writeFileSync(
    envPath,
    `export AWS_ACCESS_KEY_ID=AKIAOLDOLDOLDOLDOLD0\nexport AWS_SECRET_ACCESS_KEY=${SECRET}\n`,
    { flag: "a" },
  );
  return envPath;
}

describe("provider, keys saved as `export KEY=value` lines", () => {
  it(
    "--unset keys leaves no secret behind once it says it cleared them",
    OPEN,
    async () => {
      await using dir = await mkdtempDisposable(join("test", ".tmp"));
      useTempHome(dir.path);
      const envPath = setWithExportedKeys();

      const said = await provider("photos", { unset: "keys" });

      assert.match(String(said), /Cleared the access keys/);
      assert.equal(
        parseEnvFile(envPath).AWS_SECRET_ACCESS_KEY,
        undefined,
        `provider said "${said}" and the secret is still the set's`,
      );
    },
  );

  it(
    "--profile leaves no secret behind once it says it replaced the keys",
    OPEN,
    async () => {
      await using dir = await mkdtempDisposable(join("test", ".tmp"));
      useTempHome(dir.path);
      const config = join(dir.path, "aws-config");
      writeFileSync(config, "[profile work]\nregion = eu-west-1\n");
      process.env.AWS_CONFIG_FILE = config;
      process.env.AWS_SHARED_CREDENTIALS_FILE = join(
        dir.path,
        "no-credentials",
      );
      const envPath = setWithExportedKeys();

      const said = await provider("photos", { profile: "work" });

      assert.match(String(said), /replacing/);
      assert.equal(
        parseEnvFile(envPath).AWS_SECRET_ACCESS_KEY,
        undefined,
        `provider said "${said}" and the secret is still the set's`,
      );
    },
  );
});
