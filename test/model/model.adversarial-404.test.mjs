import assert from "node:assert/strict";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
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
  deleteHashes,
  forget,
  restore,
  verify,
  writeSet,
} from "./harness/seam.mjs";

// What a 404 that no S3 store sent does to each command that reads one as a
// miss. The fake stands in for s3.mjs, so each test hands it the error (or the
// `undefined`) the real s3.mjs gives for that answer:
// src/lib/s3.adversarial-404.test.mjs and s3.test.mjs's `isAnyNotFound` tests
// send the answers through the real SDK.

const BUCKET = "model-bucket";

/** A GET answered 404 with no body, or with a well-formed page: the SDK names it itself. */
const namelessNotFound = () =>
  Object.assign(new Error("UnknownError"), {
    name: "NotFound",
    $metadata: { httpStatusCode: 404 },
  });

/** A GET answered 404 with a body the SDK's XML parser refuses, such as nginx's page. */
const unparsedNotFound = () =>
  Object.assign(
    new Error("@aws-sdk XML parse error: mismatched tags <hr> and </body>."),
    { $metadata: { httpStatusCode: 404 } },
  );

/** A GET answered 404 by S3 for a bucket that isn't there. */
const noSuchBucket = () =>
  Object.assign(new Error("The specified bucket does not exist"), {
    name: "NoSuchBucket",
    $metadata: { httpStatusCode: 404 },
  });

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
 * A data directory under the test root, registered as set `photos`, held by
 * this machine.
 * @param {string} root
 * @returns {Promise<string>} the data directory (canonical)
 */
const photosSet = async (root) => {
  process.env.S3CAB_HOME = join(root, "mA", ".s3cab");
  mkdirSync(join(root, "data"), { recursive: true });
  const dir = realpathSync.native(join(root, "data"));
  const { claimPath } = writeSet("photos", { dirs: [dir], bucket: BUCKET });
  await holdSet(BUCKET, "photos", claimPath);
  return dir;
};

describe("adversarial read of 'any 404 is a miss'", () => {
  const OLD = "last year's content";
  const OPEN = {
    todo: 'proposals/bugs.md: a 404 that no store sent still reads as "gone"',
  };

  /**
   * Two snapshots in the bucket: the first names `a.txt` at last year's
   * content, the second at this year's. Only the first names OLD.
   * @param {string} root
   * @returns {Promise<{ data: string, first: string }>}
   */
  const twoSnapshots = async (root) => {
    const data = await photosSet(root);
    writeFileSync(join(data, "a.txt"), OLD);
    const { snapshot: first } = await backup("photos");
    clockHolder.current.advance(MINUTE_MS);
    writeFileSync(join(data, "a.txt"), "this year's content, longer");
    await backup("photos");
    clockHolder.current.advance(MINUTE_MS);
    return { data, first };
  };

  /**
   * Answer every GET of one key with `error`, as something between s3cab and
   * the store would.
   * @param {string} key
   * @param {() => Error} error
   */
  const answerGet = (key, error) => {
    const realGetStream = fake.getStream.bind(fake);
    fake.getStream = async (uri) => {
      if (uri.endsWith(`/${key}`)) {
        throw error();
      }
      return realGetStream(uri);
    };
  };

  it("control: a listed snapshot whose read gets a 404 NoSuchBucket stops cleanup", async () => {
    await using dir = await mkdtempDisposable(join("test", ".tmp"));
    const { first } = await twoSnapshots(dir.path);
    answerGet(`snapshots/photos/${first}.tsv.gz`, noSuchBucket);

    await assert.rejects(
      cleanup(BUCKET, { force: true }),
      /bucket does not exist/,
    );

    assert.ok(await fake.peekBytes(BUCKET, `objects/${sha256(OLD)}`));
  });

  it(
    "cleanup keeps what a listed snapshot names when its read gets a 404 with no body",
    OPEN,
    async () => {
      await using dir = await mkdtempDisposable(join("test", ".tmp"));
      const { first } = await twoSnapshots(dir.path);
      answerGet(`snapshots/photos/${first}.tsv.gz`, namelessNotFound);

      // Refusing would be a fine answer.
      await cleanup(BUCKET, { force: true }).catch(() => {});

      assert.ok(
        await fake.peekBytes(BUCKET, `snapshots/photos/${first}.tsv.gz`),
        "the snapshot is still in the bucket",
      );
      assert.ok(
        await fake.peekBytes(BUCKET, `objects/${sha256(OLD)}`),
        "cleanup deleted the content of a.txt, which a snapshot still in the bucket names",
      );
    },
  );

  it("control: verify reports content missing that only the first snapshot names", async () => {
    await using dir = await mkdtempDisposable(join("test", ".tmp"));
    await twoSnapshots(dir.path);
    await fake.deleteKey(BUCKET, `objects/${sha256(OLD)}`);

    await verify(BUCKET);

    assert.equal(process.exitCode, 1);
  });

  it(
    "verify doesn't pass a set without reading a snapshot the bucket lists",
    OPEN,
    async () => {
      await using dir = await mkdtempDisposable(join("test", ".tmp"));
      const { first } = await twoSnapshots(dir.path);
      // The snapshot's content is gone too, which only that snapshot can say.
      await fake.deleteKey(BUCKET, `objects/${sha256(OLD)}`);
      answerGet(`snapshots/photos/${first}.tsv.gz`, namelessNotFound);

      const passed = await verify(BUCKET).then(
        () => process.exitCode === 0,
        () => false,
      );

      assert.equal(
        passed,
        false,
        "verify exits 0 though a.txt's content in the first snapshot is missing",
      );
    },
  );

  /**
   * The first snapshot is forgotten and `a.txt` goes back to last year's
   * content, now an orphan in the bucket. While a cleanup is about to delete
   * that orphan, under its delete lock, a backup starts.
   * @param {string} root
   * @param {{ lockRead: "answered" | "404 with no body" }} options - What the
   *   backup's read of the delete lock's body gets; the real `getText` gives
   *   `undefined` for the 404
   * @returns {Promise<string[]>} what `verify` then finds wrong, as `problem: path`
   */
  const backupDuringCleanup = async (root, { lockRead }) => {
    const { data, first } = await twoSnapshots(root);
    await forget([first], { set: "photos", force: true });
    writeFileSync(join(data, "a.txt"), OLD);

    const realDelete = fake.deleteObject.bind(fake);
    const realGetText = fake.getText.bind(fake);
    let armed = true;
    fake.deleteObject = async (uri) => {
      if (armed && uri.includes("/objects/")) {
        armed = false;
        if (lockRead === "404 with no body") {
          fake.getText = async (lock) =>
            lock.includes("/locks/delete-") ? undefined : realGetText(lock);
        }
        // Refusing is the right answer: a delete is running.
        await backup("photos").catch(() => {});
        fake.getText = realGetText;
      }
      return realDelete(uri);
    };
    await cleanup(BUCKET, { force: true });
    fake.deleteObject = realDelete;

    const { sets } = await verify(BUCKET);
    return sets.flatMap(({ problems }) =>
      problems.map(({ path, problem }) => `${problem}: ${path}`),
    );
  };

  it("control: a backup that starts under a cleanup's lock is refused, and nothing is lost", async () => {
    await using dir = await mkdtempDisposable(join("test", ".tmp"));

    const problems = await backupDuringCleanup(dir.path, {
      lockRead: "answered",
    });

    assert.deepEqual(problems, []);
  });

  it(
    "a backup doesn't run past a cleanup's lock whose read gets a 404 with no body",
    OPEN,
    async () => {
      await using dir = await mkdtempDisposable(join("test", ".tmp"));

      const problems = await backupDuringCleanup(dir.path, {
        lockRead: "404 with no body",
      });

      assert.deepEqual(
        problems,
        [],
        "the backup published a snapshot naming content the cleanup then deleted",
      );
    },
  );

  describe("restore, where a deletion record lists content since stored again", () => {
    const KEPT = "deleted from the backups once, then backed up again";

    /**
     * `a.txt` was deleted from the backups on purpose after the first
     * snapshot, and the next backup stored it again: the bucket holds its
     * content, and a record row dated after the first snapshot's START.
     * @param {string} root
     * @returns {Promise<{ data: string, first: string, out: string }>}
     */
    const deletedThenStoredAgain = async (root) => {
      const data = await photosSet(root);
      writeFileSync(join(data, "a.txt"), KEPT);
      const { snapshot: first } = await backup("photos");
      clockHolder.current.advance(MINUTE_MS);
      await deleteHashes([sha256(KEPT)], { bucket: BUCKET, force: true });
      clockHolder.current.advance(MINUTE_MS);
      await backup("photos");
      assert.ok(await fake.peekBytes(BUCKET, `objects/${sha256(KEPT)}`));
      return { data, first, out: join(root, "out") };
    };

    it("control: the file is restored", async () => {
      await using dir = await mkdtempDisposable(join("test", ".tmp"));
      const { first, out } = await deletedThenStoredAgain(dir.path);

      const result = await restore([], {
        set: "photos",
        snapshot: first,
        all: true,
        output: out,
      });

      assert.equal(result.restored.length, 1);
      assert.equal(process.exitCode, 0);
    });

    it(
      "doesn't call the file deliberately deleted, exit 0, when its fetch gets a proxy's 404",
      {
        todo: "proposals/bugs.md: a deleting machine's fast clock … makes a later real loss read as deliberate",
      },
      async () => {
        await using dir = await mkdtempDisposable(join("test", ".tmp"));
        const { first, out } = await deletedThenStoredAgain(dir.path);
        answerGet(`objects/${sha256(KEPT)}`, unparsedNotFound);

        const outcome = await restore([], {
          set: "photos",
          snapshot: first,
          all: true,
          output: out,
        }).then(
          (result) => ({
            deleted: result.deleted.length,
            restored: result.restored.length,
            exitCode: process.exitCode,
          }),
          () => "stopped",
        );

        assert.ok(await fake.peekBytes(BUCKET, `objects/${sha256(KEPT)}`));
        assert.equal(existsSync(out), false, "nothing was restored");
        assert.notDeepEqual(
          outcome,
          { deleted: 1, restored: 0, exitCode: 0 },
          "the restore wrote nothing, said a.txt was deleted on purpose, and exited 0, with its content in the bucket",
        );
      },
    );
  });
});
