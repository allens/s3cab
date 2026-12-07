import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parseEnv } from "node:util";
import { removeEnvKey, updateEnvFile } from "./env-file.mjs";

// Adversarial read of #527/#528. `envLine` lets the parser judge what it writes,
// but the two line edits still find a key's existing line with `^KEY=`. parseEnv
// reads more spellings than that, and an env file is the user's to edit: a line
// pasted from a provider's `export KEY=value` instructions, an indented one, or
// one with spaces round the `=`.

const OLD = "oldSecretOLDSECRETold0000000000000000000";
const NEW = "newSecretNEWSECRETnew1111111111111111111";
const OPEN = {
  todo: "proposals/bugs.md: provider says a set's keys or profile are cleared or replaced, and they stay in use",
};

const spellings = {
  "export KEY=value": `export AWS_SECRET_ACCESS_KEY=${OLD}`,
  "an indented line": `  AWS_SECRET_ACCESS_KEY=${OLD}`,
  "KEY = value": `AWS_SECRET_ACCESS_KEY = ${OLD}`,
};

describe("env-file edits, a line parseEnv reads but `^KEY=` doesn't match", () => {
  for (const [spelling, line] of Object.entries(spellings)) {
    it(`removeEnvKey takes the key out (${spelling})`, OPEN, async () => {
      await using dir = await mkdtempDisposable(join("test", ".tmp"));
      const path = join(dir.path, "env");
      writeFileSync(path, `S3CAB_BUCKET=b\n${line}\n`);
      // The state the defect needs: the line is live.
      assert.equal(
        parseEnv(readFileSync(path, "utf8")).AWS_SECRET_ACCESS_KEY,
        OLD,
      );

      removeEnvKey(path, "AWS_SECRET_ACCESS_KEY");

      assert.equal(
        parseEnv(readFileSync(path, "utf8")).AWS_SECRET_ACCESS_KEY,
        undefined,
        "the secret is still live after its removal",
      );
    });

    it(
      `updateEnvFile replaces the old secret (${spelling})`,
      OPEN,
      async () => {
        await using dir = await mkdtempDisposable(join("test", ".tmp"));
        const path = join(dir.path, "env");
        writeFileSync(path, `S3CAB_BUCKET=b\n${line}\n`);

        updateEnvFile(path, { AWS_SECRET_ACCESS_KEY: NEW });

        const text = readFileSync(path, "utf8");
        assert.equal(parseEnv(text).AWS_SECRET_ACCESS_KEY, NEW);
        assert.ok(
          !text.includes(OLD),
          `the replaced secret is still in the file:\n${text}`,
        );
      },
    );
  }

  it(
    "updateEnvFile's value is the one read back when such a line follows a plain one",
    OPEN,
    async () => {
      await using dir = await mkdtempDisposable(join("test", ".tmp"));
      const path = join(dir.path, "env");
      writeFileSync(
        path,
        `AWS_SECRET_ACCESS_KEY=first\nexport AWS_SECRET_ACCESS_KEY=${OLD}\n`,
      );

      updateEnvFile(path, { AWS_SECRET_ACCESS_KEY: NEW });

      assert.equal(
        parseEnv(readFileSync(path, "utf8")).AWS_SECRET_ACCESS_KEY,
        NEW,
      );
    },
  );
});
