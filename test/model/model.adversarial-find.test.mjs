import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { holdSet } from "../helpers/hold-set.mjs";
import { MINUTE_MS, VirtualClock, clockHolder } from "./harness/clock.mjs";
import { FakeS3, backendHolder } from "./harness/fake-s3.mjs";
import { sha256 } from "./harness/model.mjs";
import { backup, deleteHashes, restore, writeSet } from "./harness/seam.mjs";

// After the seam, so they bind its mocks.
const { find } = await import("../../src/commands/find.mjs");
const { renderFind } = await import("../../src/render.mjs");

// `find`'s dedup warning is the only review before `delete` removes an object
// from the whole bucket. Each test is a state where the warning stays silent
// about a set of that bucket that still backs a file with the object.

const BUCKET = "model-bucket";
const SHARED = "the same film, kept in two sets";

/** @type {NodeJS.ProcessEnv} */
let savedEnv;
/** @type {number} */
let savedExitCode;
/** @type {FakeS3} */
let fake;
beforeEach(() => {
  savedEnv = { ...process.env };
  savedExitCode = /** @type {number} */ (process.exitCode ?? 0);
  process.exitCode = 0;
  clockHolder.current = new VirtualClock(Date.UTC(2026, 0, 5));
  fake = new FakeS3();
  backendHolder.current = fake;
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
 * Point s3cab at a machine's own home under the test root.
 * @param {string} root
 * @param {string} machine
 */
const useHome = (root, machine) => {
  process.env.S3CAB_HOME = join(root, machine, ".s3cab");
};

/**
 * A data directory, registered as a set the current home holds.
 * @param {string} root
 * @param {string} set
 * @param {string} dirName
 * @returns {Promise<string>} the data directory (canonical)
 */
const makeSet = async (root, set, dirName) => {
  mkdirSync(join(root, dirName), { recursive: true });
  const dir = realpathSync.native(join(root, dirName));
  const { claimPath } = writeSet(set, { dirs: [dir], bucket: BUCKET });
  await holdSet(BUCKET, set, claimPath);
  return dir;
};

describe("adversarial read of find's dedup warning (#514)", () => {
  it("control: names a set this computer has attached, whose snapshots are on its disk", async () => {
    await using dir = await mkdtempDisposable(join("test", ".tmp"));
    const root = dir.path;
    useHome(root, "mA");
    const photos = await makeSet(root, "photos", "photos");
    writeFileSync(join(photos, "raw.mov"), SHARED);
    await backup("photos");
    const docs = await makeSet(root, "docs", "docs");
    writeFileSync(join(docs, "keeper.mov"), SHARED);
    await backup("docs");

    const report = renderFind(await find(["raw.mov"], { set: "photos" }));

    assert.match(report, /also in 1 set not searched \('docs'\)/);
  });

  it(
    "says so when another computer's set in the same bucket holds the object",
    {
      todo: "proposals/bugs.md: find's warning reads only this computer's snapshot files",
    },
    async () => {
      await using dir = await mkdtempDisposable(join("test", ".tmp"));
      const root = dir.path;
      useHome(root, "mA");
      const photos = await makeSet(root, "photos", "photos");
      writeFileSync(join(photos, "raw.mov"), SHARED);
      await backup("photos");

      // A second computer backs its own set up to the same bucket. Its one file
      // has the same content, so the bucket stores it once, for both sets.
      useHome(root, "mB");
      const docs = await makeSet(root, "docs", "docs");
      writeFileSync(join(docs, "keeper.mov"), SHARED);
      const { snapshot } = await backup("docs");
      clockHolder.current.advance(MINUTE_MS);

      // Back on the first computer, which has never attached 'docs'.
      useHome(root, "mA");
      const found = await find(["raw.mov"], { set: "photos" });
      const report = renderFind(found);

      // What the review led to: the delete it fed, then the second computer's
      // restore of the file it lost.
      await deleteHashes([sha256(SHARED)], { bucket: BUCKET, force: true });
      useHome(root, "mB");
      rmSync(join(docs, "keeper.mov"));
      const out = join(root, "restored");
      const restored = await restore([], {
        set: "docs",
        snapshot,
        all: true,
        output: out,
      });
      assert.equal(restored.restored.length, 0, "control: the content is gone");
      assert.equal(process.exitCode, 0, "control: and the restore exits 0");

      assert.match(
        report,
        /docs|sets? (of|in) .* (not|n't) (on|attached)/i,
        "find --set photos showed no warning, and no word that it can't see " +
          "the bucket's other sets, for an object set 'docs' still backs " +
          "keeper.mov with; the delete it fed took that file from the other " +
          "computer's backups, and its restore then exits 0 without it:\n" +
          report,
      );
    },
  );

  it(
    "says so when an attached set's snapshot is in the bucket but not on this disk",
    {
      todo: "proposals/bugs.md: find's warning reads only this computer's snapshot files",
    },
    async () => {
      await using dir = await mkdtempDisposable(join("test", ".tmp"));
      const root = dir.path;
      useHome(root, "mA");
      const photos = await makeSet(root, "photos", "photos");
      writeFileSync(join(photos, "raw.mov"), SHARED);
      await backup("photos");
      const docs = await makeSet(root, "docs", "docs");
      writeFileSync(join(docs, "keeper.mov"), SHARED);
      const { snapshot } = await backup("docs");

      // "Local snapshots need no command at all — the files are the API. Delete
      // the file." (guide/maintenance.md). The bucket still holds the snapshot.
      rmSync(
        join(
          String(process.env.S3CAB_HOME),
          "sets",
          "docs",
          "snapshots",
          `${snapshot}.tsv.gz`,
        ),
      );
      assert.ok(
        await fake.peekBytes(BUCKET, `snapshots/docs/${snapshot}.tsv.gz`),
        "control: the bucket still has the snapshot that references the object",
      );

      const report = renderFind(await find(["raw.mov"], { set: "photos" }));

      assert.match(
        report,
        /docs/,
        "find --set photos showed no warning for an object the bucket's " +
          "snapshot of attached set 'docs' still references:\n" +
          report,
      );
    },
  );
});
