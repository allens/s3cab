import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  readFileSync,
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

// After the seam, so they bind its mocks.
const { customEndpoint, loadSet } = await import("../../src/lib/env.mjs");

// An adversarial read of 4e10c04b: how a machine holds a set, and which
// endpoint it talks to. Each test asserts what the holder rule or the env
// layering says is true, on a sequence the existing tests don't reach.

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
const textAt = async (key) =>
  (await fake.peekBytes(BUCKET, key))?.toString("utf8");

describe("adversarial read of set holding and endpoint choice", () => {
  it("forget doesn't delete a snapshot, or retire the set, once another machine has taken the set over", async () => {
    await using dir = await mkdtempDisposable(join("test", ".tmp"));
    const root = dir.path;
    useHome(root, "mA");
    const data = await makeSet(root, "photos", "data");
    writeFileSync(join(data, "a.txt"), "alpha");
    const { snapshot: name } = await backup("photos");
    const key = `snapshots/photos/${name}.tsv.gz`;

    // Machine A's forget has passed its one holder check and is listing the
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

  it("a set's AWS_ENDPOINT_URL beats an AWS_ENDPOINT_URL_S3 exported in the shell", async () => {
    await using dir = await mkdtempDisposable(join("test", ".tmp"));
    useHome(dir.path, "mA");
    const set = writeSet("media", { bucket: BUCKET });
    // Hand-written, as the env file invites: `provider --endpoint` writes the
    // `_S3` spelling, and `provider` and `list` show this one as the set's.
    writeFileSync(
      set.envPath,
      `S3CAB_BUCKET=${BUCKET}\nAWS_ENDPOINT_URL=https://set.example\n`,
    );
    process.env.AWS_ENDPOINT_URL_S3 = "https://shell.example";

    loadSet("media");

    assert.equal(
      customEndpoint(),
      "https://set.example",
      "the set's requests go to the endpoint the shell exports",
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
