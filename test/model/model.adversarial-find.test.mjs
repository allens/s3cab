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

/**
 * Two computers back the same content up to one bucket, each in its own set, so
 * the bucket stores it once for both. Ends on the first computer, which has
 * never attached the second's set.
 * @param {string} root
 * @returns {Promise<{ docs: string, snapshot: string }>} the second computer's
 *   data directory, and its snapshot
 */
const twoComputers = async (root) => {
  useHome(root, "mA");
  const photos = await makeSet(root, "photos", "photos");
  writeFileSync(join(photos, "raw.mov"), SHARED);
  await backup("photos");

  useHome(root, "mB");
  const docs = await makeSet(root, "docs", "docs");
  writeFileSync(join(docs, "keeper.mov"), SHARED);
  const { snapshot } = await backup("docs");
  clockHolder.current.advance(MINUTE_MS);

  useHome(root, "mA");
  return { docs, snapshot };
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
    const { snapshot } = await backup("docs");

    const report = renderFind(await find(["raw.mov"], { set: "photos" }));

    assert.match(report, /also in 1 set not searched \('docs'\)/);
    assert.ok(
      await fake.peekBytes(BUCKET, `snapshots/docs/${snapshot}.tsv.gz`),
      "the bucket has the snapshot too",
    );
  });

  it("control: the delete that review feeds takes the other computer's file, and its restore exits 0", async () => {
    await using dir = await mkdtempDisposable(join("test", ".tmp"));
    const root = dir.path;
    const { docs, snapshot } = await twoComputers(root);

    await deleteHashes([sha256(SHARED)], { bucket: BUCKET, force: true });
    useHome(root, "mB");
    rmSync(join(docs, "keeper.mov"));
    const restored = await restore([], {
      set: "docs",
      snapshot,
      all: true,
      output: join(root, "restored"),
    });

    assert.equal(restored.restored.length, 0);
    assert.equal(process.exitCode, 0);
  });

  it(
    "says so when another computer's set in the same bucket holds the object",
    {
      todo: "proposals/bugs.md: find's warning reads only this computer's snapshot files",
    },
    async () => {
      await using dir = await mkdtempDisposable(join("test", ".tmp"));
      await twoComputers(dir.path);

      const report = renderFind(await find(["raw.mov"], { set: "photos" }));

      // The set's name in quotes: the report prints the file's whole path, which
      // can hold a bare `docs` of its own.
      assert.match(
        report,
        /'docs'|sets? (of|in) .* (not|n't) (on|attached)/i,
        "find --set photos showed no warning, and no word that it can't see " +
          "the bucket's other sets, for an object set 'docs' still backs " +
          "keeper.mov with:\n" +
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

      const report = renderFind(await find(["raw.mov"], { set: "photos" }));

      assert.match(
        report,
        /'docs'/,
        "find --set photos showed no warning for an object the bucket's " +
          "snapshot of attached set 'docs' still references:\n" +
          report,
      );
    },
  );
});
