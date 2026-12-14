import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { s3Seam } from "../../test/helpers/s3-seam.mjs";
import { useTempHome } from "../../test/helpers/temp-home.mjs";

// `takeover` over an in-memory bucket (ADR-0108): set-marker.mjs is real, its
// small text objects held in a map at the s3.mjs seam, and the snapshot pull is
// faked at remote.mjs — what `takeover` adds to it is the config pull and the
// claim, so that is what these assert. Mocks first, then a dynamic import.

/** @type {Map<string, string>} the bucket's text objects, by URI */
const texts = new Map();

mock.module("../lib/s3.mjs", {
  exports: s3Seam({
    getText: async (/** @type {string} */ uri) => texts.get(uri),
    putText: async (
      /** @type {string} */ uri,
      /** @type {string} */ content,
      { noClobber = false } = {},
    ) => {
      if (noClobber && texts.has(uri)) {
        return false;
      }
      texts.set(uri, content);
      return true;
    },
    listObjects: async function* (/** @type {string} */ uri) {
      for (const key of texts.keys()) {
        if (key.startsWith(uri)) {
          yield { Key: key.slice("s3://b/".length) };
        }
      }
    },
  }),
});
/** @type {string[]} the bucket's snapshots of the set */
let snapshots = [];
/** @type {Error | undefined} what listing them fails with, if it does */
let listFailure;
mock.module("../lib/remote.mjs", {
  exports: {
    listRemoteSnapshots: async () => {
      if (listFailure) {
        throw listFailure;
      }
      return snapshots;
    },
    downloadRemoteSnapshots: async () => 0,
  },
});

const { takeover } = await import("./takeover.mjs");
const { writeSet } = await import("../lib/sets.mjs");

const mkTmpDir = async () => mkdtempDisposable(join("test", ".tmp"));

const INFO = "s3://b/snapshots/photos.info";
const DIRS = "s3://b/.s3cab/sets/photos/dirs.txt";
const EXCLUDE = "s3://b/.s3cab/sets/photos/exclude.txt";
const BOBS =
  "OWNER=bob@laptop\nCLAIMED=2026-01-01T00:00:00.000Z\nCREATED=2025-06-01T00:00:00.000Z\n";
/** This user on this machine, built here rather than by the helper under test. */
const me = `${userInfo().username}@${hostname()}`;

/**
 * The marker's fields, read naively.
 * @param {string | undefined} text
 */
const fields = (text = "") =>
  Object.fromEntries(
    text
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );

/** @type {NodeJS.ProcessEnv} */
let savedEnv;
/** @type {string[]} */
let warnings = [];
beforeEach(() => {
  savedEnv = { ...process.env };
  texts.clear();
  snapshots = ["20260801T0900"];
  listFailure = undefined;
  warnings = [];
  mock.method(console, "warn", (/** @type {unknown[]} */ ...args) =>
    warnings.push(args.join(" ")),
  );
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

describe("takeover", () => {
  it("takes a set from its holder: rewrites OWNER and CLAIMED, keeps CREATED, pulls the config", async () => {
    await using dir = await mkTmpDir();
    useTempHome(dir.path);
    texts.set(INFO, BOBS);
    texts.set(DIRS, "D:\\Photos\n");
    texts.set(EXCLUDE, "*.tmp\n");

    const set = await takeover("photos", [], { bucket: "b" });

    const info = fields(texts.get(INFO));
    assert.equal(info.OWNER, me);
    assert.equal(info.CREATED, "2025-06-01T00:00:00.000Z");
    assert.match(info.CLAIMED ?? "", /^\d{4}-\d\d-\d\dT[\d:.]{12}Z$/);
    assert.notEqual(info.CLAIMED, "2026-01-01T00:00:00.000Z");
    // The pair kept here is exactly the text written to the bucket.
    assert.equal(readFileSync(set.claimPath, "utf8"), texts.get(INFO));
    assert.deepEqual(set.dirs, ["D:\\Photos"]);
    assert.equal(readFileSync(set.excludePath, "utf8"), "*.tmp\n");
    assert.match(warnings.join("\n"), /from bob@laptop/);
  });

  it("gives a marker with no CREATED, or an empty one, the new CLAIMED", async () => {
    for (const marker of [
      "OWNER=bob@laptop\nCLAIMED=2026-01-01T00:00:00.000Z\n",
      "OWNER=bob@laptop\nCLAIMED=2026-01-01T00:00:00.000Z\nCREATED=\n",
    ]) {
      await using dir = await mkTmpDir();
      useTempHome(dir.path);
      texts.clear();
      texts.set(INFO, marker);

      await takeover("photos", [], { bucket: "b" });

      const info = fields(texts.get(INFO));
      assert.match(info.CREATED ?? "", /^\d{4}-/);
      assert.equal(info.CREATED, info.CLAIMED);
    }
  });

  it("claims a set with no marker, CREATED being the moment it claimed", async () => {
    // A set another client wrote: snapshots, and neither a marker nor s3cab's
    // config. The conditional create stands in for the rewrite.
    await using dir = await mkTmpDir();
    useTempHome(dir.path);
    texts.set("s3://b/snapshots/photos/20260801T0900.tsv.gz", "");

    const set = await takeover("photos", [], { bucket: "b" });

    const info = fields(texts.get(INFO));
    assert.equal(info.OWNER, me);
    assert.equal(info.CREATED, info.CLAIMED);
    assert.deepEqual(set.dirs, []);
    assert.match(warnings.join("\n"), /had no holder/);
    assert.match(warnings.join("\n"), /no member directories/);
    assert.doesNotMatch(warnings.join("\n"), /has no snapshots/);
  });

  it("warns against backing up a set with neither a marker nor a snapshot, and names the ways out", async () => {
    // Its first snapshot would let cleanup delete what the lost ones referenced.
    await using dir = await mkTmpDir();
    useTempHome(dir.path);
    snapshots = [];
    texts.set(DIRS, "D:\\Photos\n");

    await takeover("photos", [], { bucket: "b" });

    assert.match(
      warnings.join("\n"),
      /Set 'photos' has no snapshots in bucket 'b'\. If they were removed outside s3cab, don't back it up[\s\S]*\n {2}s3cab takeover photos\n {2}s3cab upload photos --snapshot <name>\n[\s\S]*\n {2}s3cab forget --set photos <snapshot>/,
    );
  });

  it("warns the same when the marker outlived the snapshots", async () => {
    // As `aws s3 rm --recursive s3://b/snapshots/photos/` leaves it.
    await using dir = await mkTmpDir();
    useTempHome(dir.path);
    snapshots = [];
    texts.set(INFO, BOBS);

    await takeover("photos", [], { bucket: "b" });

    assert.match(warnings.join("\n"), /Set 'photos' has no snapshots/);
  });

  it("leaves the marker as it was when listing the snapshots fails", async () => {
    await using dir = await mkTmpDir();
    useTempHome(dir.path);
    texts.set(INFO, BOBS);
    listFailure = new Error("throttled");

    await assert.rejects(
      () => takeover("photos", [], { bucket: "b" }),
      /throttled/,
    );
    assert.equal(texts.get(INFO), BOBS);
  });

  it("keeps the dirs.txt and exclude.txt this machine already has", async () => {
    await using dir = await mkTmpDir();
    useTempHome(dir.path);
    const here = writeSet("photos", { dirs: [dir.path], bucket: "b" });
    writeFileSync(here.excludePath, "mine\n");
    texts.set(INFO, BOBS);
    texts.set(DIRS, "D:\\Photos\n");
    texts.set(EXCLUDE, "*.tmp\n");

    const set = await takeover("photos", [], {});

    assert.deepEqual(set.dirs, [dir.path]);
    assert.equal(readFileSync(set.excludePath, "utf8"), "mine\n");
  });

  it("claims again a set this machine already holds, so a copy of its claim stops matching", async () => {
    await using dir = await mkTmpDir();
    useTempHome(dir.path);
    const here = writeSet("photos", { dirs: [dir.path], bucket: "b" });
    const mine = `OWNER=${me}\nCLAIMED=2026-01-01T00:00:00.000Z\nCREATED=2025-06-01T00:00:00.000Z\n`;
    texts.set(INFO, mine);
    writeFileSync(here.claimPath, mine);
    // The bucket's copy predates the user removing exclude.txt here.
    texts.set(EXCLUDE, "*.tmp\n");

    await takeover("photos", [], {});

    const info = fields(texts.get(INFO));
    assert.equal(info.OWNER, me);
    assert.equal(info.CREATED, "2025-06-01T00:00:00.000Z");
    assert.notEqual(info.CLAIMED, "2026-01-01T00:00:00.000Z");
    assert.equal(readFileSync(here.claimPath, "utf8"), texts.get(INFO));
    assert.match(warnings.join("\n"), /Claimed 'photos' again/);
    assert.equal(existsSync(here.excludePath), false, "exclude.txt came back");
  });
});
