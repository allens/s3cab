import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { holdSet } from "../helpers/hold-set.mjs";
import { VirtualClock, clockHolder } from "./harness/clock.mjs";
import { FakeS3, backendHolder } from "./harness/fake-s3.mjs";
import { backup, restore, writeSet } from "./harness/seam.mjs";

// Restore onto FAT or exFAT on Linux, where a name holding any of `: ? * | " <`
// or a backslash is refused with EINVAL (measured in WSL2 on loop-mounted vfat
// and exFAT images). The snapshot's files come from the working directory, the
// restore lands under the temp directory, so run it from a disk that takes
// such a name, with TMPDIR on one that doesn't:
//
//   TMPDIR=/mnt/usb node --test --experimental-test-module-mocks \
//     test/model/model.adversarial-refused-name.test.mjs

const BUCKET = "model-bucket";
const REFUSED = "b-12:30.txt";

/** @type {NodeJS.ProcessEnv} */
let savedEnv;
/** @type {number} */
let savedExitCode;
beforeEach(() => {
  savedEnv = { ...process.env };
  savedExitCode = /** @type {number} */ (process.exitCode ?? 0);
  process.exitCode = 0;
  clockHolder.current = new VirtualClock(Date.UTC(2026, 0, 5));
  backendHolder.current = new FakeS3();
});
afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, savedEnv);
  process.exitCode = savedExitCode;
});

/**
 * The error code a folder answers a file named {@link REFUSED} with, or
 * `undefined` when it takes the name.
 * @param {string} dir
 */
const refusal = (dir) => {
  try {
    writeFileSync(join(dir, REFUSED), "");
    return undefined;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code;
  }
};

describe("adversarial read: restore onto a disk that refuses a name with EINVAL", () => {
  it(
    "reports the refused name and restores the files after it",
    {
      todo: "proposals/bugs.md: a restore onto FAT or exFAT on Linux stops at the first name the disk refuses",
    },
    async (t) => {
      await using dir = await mkdtempDisposable(join("test", ".tmp"));
      await using outDir = await mkdtempDisposable(
        join(tmpdir(), "s3cab-out-"),
      );
      const root = realpathSync.native(dir.path);
      const data = join(root, "data");
      mkdirSync(data);
      mkdirSync(join(outDir.path, "probe"));
      if (
        refusal(data) !== undefined ||
        refusal(join(outDir.path, "probe")) !== "EINVAL"
      ) {
        t.skip(
          `needs a working directory that takes '${REFUSED}' and a TMPDIR that refuses it with EINVAL (FAT or exFAT on Linux)`,
        );
        return;
      }
      writeFileSync(join(data, "a-plain.txt"), "before");
      writeFileSync(join(data, REFUSED), "refused here");
      writeFileSync(join(data, "z-after.txt"), "after");
      process.env.S3CAB_HOME = join(root, "home");
      const { claimPath } = writeSet("photos", {
        dirs: [data],
        bucket: BUCKET,
      });
      await holdSet(BUCKET, "photos", claimPath);
      const { snapshot } = await backup("photos");

      // Today this throws `EINVAL: invalid argument, rename …`, which stops the
      // restore with z-after.txt never written.
      const result = await restore([], {
        set: "photos",
        snapshot,
        all: true,
        output: join(outDir.path, "out"),
      });

      assert.deepEqual(
        result.refused.map((path) => basename(path)),
        [REFUSED],
      );
      assert.deepEqual(result.restored.map((path) => basename(path)).sort(), [
        "a-plain.txt",
        "z-after.txt",
      ]);
      assert.equal(process.exitCode, 1);
    },
  );
});
