import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { holdSet } from "../helpers/hold-set.mjs";
import { MINUTE_MS, VirtualClock, clockHolder } from "./harness/clock.mjs";
import { FakeS3, backendHolder } from "./harness/fake-s3.mjs";
import { sha256 } from "./harness/model.mjs";
import {
  backup,
  cleanup,
  forget,
  readSet,
  setup,
  takeover,
  writeSet,
} from "./harness/seam.mjs";

// How a machine holds a set (ADR-0108), across machines and the commands that
// change or check the holder, on sequences one command's tests don't reach.

const BUCKET = "model-bucket";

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
 * A bucket key's text, or `undefined` when the key is absent.
 * @param {string} key
 */
const textAt = async (key) => {
  const bytes = await fake.peekBytes(BUCKET, key);
  return bytes?.toString("utf8");
};

describe("set holding across machines", () => {
  it("forget doesn't delete a snapshot, or retire the set, once another machine has taken the set over", async () => {
    await using dir = await mkdtempDisposable(join("test", ".tmp"));
    const root = dir.path;
    useHome(root, "mA");
    const data = await makeSet(root, "photos", "data");
    writeFileSync(join(data, "a.txt"), "alpha");
    const { snapshot: name } = await backup("photos");
    const key = `snapshots/photos/${name}.tsv.gz`;

    // Machine A's forget has passed its first holder check and is listing the
    // set's snapshots. Machine B takes the set over now: at a terminal this is
    // any moment of the whole-bucket scan or the y/N prompt that follow.
    const realList = fake.listObjects.bind(fake);
    let armed = true;
    /** @type {string | undefined} */
    let claimB;
    fake.listObjects = async function* (uri) {
      if (armed && uri.endsWith("/snapshots/photos/")) {
        armed = false;
        const homeA = process.env.S3CAB_HOME;
        useHome(root, "mB");
        clockHolder.current.advance(MINUTE_MS);
        const taken = await takeover("photos", [], { bucket: BUCKET });
        claimB = readFileSync(taken.claimPath, "utf8");
        process.env.S3CAB_HOME = homeA;
      }
      yield* realList(uri);
    };
    // Refused or not, the bucket is what counts.
    await forget([name], { set: "photos", force: true }).catch(() => {});

    assert.ok(claimB, "machine B took the set over during the forget");
    assert.ok(
      await fake.peekBytes(BUCKET, key),
      "machine A deleted a snapshot of a set machine B holds",
    );
    assert.equal(
      await textAt("snapshots/photos.info"),
      claimB,
      "machine A removed the marker machine B wrote",
    );
  });

  it("forget leaves the set, and records what it deleted, when another machine takes it over inside the retire lock", async () => {
    await using dir = await mkdtempDisposable(join("test", ".tmp"));
    const root = dir.path;
    useHome(root, "mA");
    const data = await makeSet(root, "photos", "data");
    writeFileSync(join(data, "a.txt"), "alpha");
    const { snapshot: name } = await backup("photos");
    const key = `snapshots/photos/${name}.tsv.gz`;

    // Machine A's forget has deleted the set's last snapshot and, holding the
    // retire lock, lists what is left. Machine B takes the set over now.
    const realList = fake.listObjects.bind(fake);
    let armed = true;
    /** @type {string | undefined} */
    let claimB;
    fake.listObjects = async function* (uri) {
      const deleted = !(await fake.peekBytes(BUCKET, key));
      if (armed && deleted && uri.endsWith("/snapshots/photos/")) {
        armed = false;
        const homeA = process.env.S3CAB_HOME;
        useHome(root, "mB");
        clockHolder.current.advance(MINUTE_MS);
        const taken = await takeover("photos", [], { bucket: BUCKET });
        claimB = readFileSync(taken.claimPath, "utf8");
        process.env.S3CAB_HOME = homeA;
      }
      yield* realList(uri);
    };
    await forget([name], { set: "photos", force: true });

    assert.ok(claimB, "machine B took the set over inside the retire lock");
    assert.equal(
      await textAt("snapshots/photos.info"),
      claimB,
      "machine A removed the marker machine B wrote",
    );
    assert.ok(
      readdirSync(readSet("photos").dir).some((file) =>
        file.startsWith("forget-unrestorable-"),
      ),
      "machine A kept no record of the snapshot it deleted",
    );
  });

  it("takeover leaves one holder where two machines share a copied claim", async () => {
    await using dir = await mkdtempDisposable(join("test", ".tmp"));
    const root = dir.path;
    useHome(root, "mA");
    const data = await makeSet(root, "photos", "data");
    writeFileSync(join(data, "a.txt"), "alpha");
    await backup("photos");

    // Machine B is a clone of A, or A's home restored onto a new machine: the
    // spec's third open gap, where both copies pass the holder check.
    cpSync(join(root, "mA"), join(root, "mB"), { recursive: true });

    // The user notices, and runs on B the one command that changes a set's
    // holder, so that A's backups are refused.
    useHome(root, "mB");
    clockHolder.current.advance(MINUTE_MS);
    await takeover("photos");

    useHome(root, "mA");
    clockHolder.current.advance(MINUTE_MS);
    writeFileSync(join(data, "a.txt"), "beta");
    await assert.rejects(
      backup("photos"),
      /taken over/,
      "machine A still publishes to the set after machine B took it over",
    );
    // A clone keeps A's name, so the refusal can't just name the holder.
    await assert.rejects(backup("photos"), /this machine's own name/);
  });

  it("cleanup keeps what a set's lost snapshots referenced after another machine sets up the same name", async () => {
    await using dir = await mkdtempDisposable(join("test", ".tmp"));
    const root = dir.path;
    useHome(root, "mA");
    const dataA = await makeSet(root, "photos", "dataA");
    writeFileSync(join(dataA, "a.txt"), "alpha");
    const { snapshot: lost } = await backup("photos");
    const object = `objects/${sha256("alpha")}`;

    // Everything under the prefix `snapshots/photos` goes at once, as a
    // lifecycle rule or `aws s3 rm --recursive` removes it. Machine A still has
    // the snapshot, and can upload it again.
    await fake.deleteKey(BUCKET, "snapshots/photos.info");
    await fake.deleteKey(BUCKET, `snapshots/photos/${lost}.tsv.gz`);
    // The control: s3cab's copy of the set's config still names it, so cleanup
    // refuses to delete what only the lost snapshot referenced.
    await assert.rejects(
      cleanup(BUCKET, { force: true }),
      /'photos' has no snapshots in the bucket/,
    );
    const dirsA = await textAt(".s3cab/sets/photos/dirs.txt");

    // Machine B knows nothing of the set, and picks the same name.
    useHome(root, "mB");
    mkdirSync(join(root, "dataB"));
    writeFileSync(join(root, "dataB", "b.txt"), "beta");
    clockHolder.current.advance(MINUTE_MS);
    const refusal = await setup([join(root, "dataB")], {
      set: "photos",
      bucket: BUCKET,
    }).then(
      () => undefined,
      (/** @type {Error} */ error) => error,
    );
    if (!refusal) {
      await backup("photos").catch(() => {});
    }
    clockHolder.current.advance(MINUTE_MS);
    await cleanup(BUCKET, { force: true }).catch(() => {});

    assert.ok(
      await fake.peekBytes(BUCKET, object),
      "cleanup deleted content machine A's snapshot references, which A could still upload",
    );
    assert.equal(
      await textAt(".s3cab/sets/photos/dirs.txt"),
      dirsA,
      "setup overwrote the lost set's record of what it backed up",
    );
    // And the refusal names the way out on a machine that never had the set.
    assert.match(
      refusal?.message ?? "",
      /s3cab takeover photos --bucket model-bucket\n {2}s3cab forget --set photos <snapshot>/,
    );
  });

  it("setup refuses the name of a set only a stray key still names", async () => {
    await using dir = await mkdtempDisposable(join("test", ".tmp"));
    const root = dir.path;
    useHome(root, "mA");
    const dataA = await makeSet(root, "photos", "dataA");
    writeFileSync(join(dataA, "a.txt"), "alpha");
    const { snapshot: lost } = await backup("photos");
    const object = `objects/${sha256("alpha")}`;

    // The snapshot, the marker and s3cab's config copy all go; a note dropped
    // in the set's folder stays, and cleanup still refuses over the set.
    await fake.deleteKey(BUCKET, "snapshots/photos.info");
    await fake.deleteKey(BUCKET, `snapshots/photos/${lost}.tsv.gz`);
    const keys = await fake.listAll(BUCKET);
    for (const { key } of keys) {
      if (key.startsWith(".s3cab/sets/photos/")) {
        await fake.deleteKey(BUCKET, key);
      }
    }
    await fake.putBytes(BUCKET, "snapshots/photos/notes.txt", "x");
    await assert.rejects(
      cleanup(BUCKET, { force: true }),
      /'photos' has no snapshots in the bucket/,
    );

    useHome(root, "mB");
    mkdirSync(join(root, "dataB"));
    clockHolder.current.advance(MINUTE_MS);
    await assert.rejects(
      setup([join(root, "dataB")], { set: "photos", bucket: BUCKET }),
      /only this key, which s3cab didn't write, names it:\n {2}s3:\/\/model-bucket\/snapshots\/photos\/notes\.txt\n/,
    );
    assert.ok(await fake.peekBytes(BUCKET, object));
  });

  it("setup names the folder a console made for a name no set ever had", async () => {
    await using dir = await mkdtempDisposable(join("test", ".tmp"));
    const root = dir.path;
    useHome(root, "mA");
    mkdirSync(join(root, "data"));
    await fake.putBytes(BUCKET, "snapshots/photos/", "");

    const refusal = await setup([join(root, "data")], {
      set: "photos",
      bucket: BUCKET,
    }).then(
      () => undefined,
      (/** @type {Error} */ error) => error,
    );

    assert.match(
      refusal?.message ?? "",
      /only this key, which s3cab didn't write, names it:\n {2}s3:\/\/model-bucket\/snapshots\/photos\/\n[\s\S]*move or delete it/,
    );
    assert.doesNotMatch(refusal?.message ?? "", /snapshots are gone/);
  });

  it("a machine that never had a set whose snapshots were lost can take it over", async () => {
    await using dir = await mkdtempDisposable(join("test", ".tmp"));
    const root = dir.path;
    useHome(root, "mA");
    const data = await makeSet(root, "photos", "data");
    writeFileSync(join(data, "a.txt"), "alpha");
    const { snapshot: lost } = await backup("photos");
    await fake.deleteKey(BUCKET, "snapshots/photos.info");
    await fake.deleteKey(BUCKET, `snapshots/photos/${lost}.tsv.gz`);

    // The first step of the route `cleanup` and `setup` name for retiring it.
    useHome(root, "mC");
    clockHolder.current.advance(MINUTE_MS);
    const taken = await takeover("photos", [], { bucket: BUCKET });

    assert.equal(
      readFileSync(taken.claimPath, "utf8"),
      await textAt("snapshots/photos.info"),
    );
  });

  it("a claim file with no pair in it doesn't hold a set whose marker names no holder", async () => {
    await using dir = await mkdtempDisposable(join("test", ".tmp"));
    const root = dir.path;
    useHome(root, "mA");
    const data = await makeSet(root, "photos", "data");
    writeFileSync(join(data, "a.txt"), "alpha");

    // Two faults. The claim was cut to nothing, as a stop part-way through its
    // write leaves it; and the marker has no OWNER or CLAIMED line, as another
    // tool's or a hand-made one may.
    writeFileSync(readSet("photos").claimPath, "");
    await fake.putBytes(
      BUCKET,
      "snapshots/photos.info",
      "CREATED=2026-01-05T00:00:00.000Z\n",
    );

    await assert.rejects(
      backup("photos"),
      /has no holder|no longer has a holder/,
      "a machine that kept no pair published to a set nobody holds",
    );
  });
});
