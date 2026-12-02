import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { fsPassthrough } from "../../test/helpers/fs-passthrough.mjs";
import { noSuchKey, s3Seam } from "../../test/helpers/s3-seam.mjs";
import { tempPathFor, writeFileAtomic } from "../lib/atomic-file.mjs";
import { IntegrityError } from "../lib/error.mjs";

/** @import { TestContext } from "node:test" */

// Offline tests for how restore lands its downloads: content shared by several
// paths is downloaded once and copied to the rest, and one object absent from
// the bucket — or present but corrupt, or under a name this disk refuses —
// must not abort the run. The S3 reads are faked at the lib seam
// (docs/design/testing.md), so the skip, the continue, the end report and the
// exit-code side effect are pinned without a bucket — but the restore
// *planning* (lib/restore.mjs) and the real filesystem writes are left alone,
// so the copies, and the failures they must route around, happen for real.
// Argument validation lives in restore.test.mjs; the round trip against a real
// bucket in test/integration/backup-restore-roundtrip.test.mjs.
// Module-mock ordering (objects.test.mjs) applies: mocks first, then a dynamic
// import of the command.

const BUCKET = "my-backups";

// A test names content by a short label, which is also its bytes; the code under
// test sees the label's real digest, since a dedup copy is checked against it.
/** @type {Map<string, string>} Digest → label. */
const labels = new Map();
/** @param {string} label */
const digestOf = (label) => {
  const digest = createHash("sha256").update(label).digest("hex");
  labels.set(digest, label);
  return digest;
};

/** Label → what `getObject` does with it; anything absent here downloads fine. */
/** @type {Map<string, Error>} */
let failures = new Map();
/** @type {string[]} Labels `getObject` was actually asked for, in order. */
let fetched = [];
/** @type {Map<string, { deletedOn: string }>} the bucket's deletion records, by label */
let deletionRecords = new Map();
/** How many times the records were fetched — laziness evidence (0 on a clean run). */
let recordReads = 0;
/** @type {(label: string, landed: string) => void} Runs after each fake download that succeeds — a test's way to act mid-restore. */
let afterFetch = () => {};
/** @type {(mtime: Date) => Date} The time `utimes` stores for the one it is asked for, as a filesystem that rounds or clamps does. */
let keeps = (mtime) => mtime;
/** Added to every inode number a `bigint` `lstat` reads, as FAT and exFAT on Linux renumber a file once it leaves the cache. */
let renumbered = 0n;
/** @type {(path: string) => string} The path an `lstat` of `path` reads, as a disk that folds names finds one file under several. */
let folded = (path) => path;

// `utimes` alone is wrapped: no filesystem the suite runs on rounds or clamps a
// time it can be relied on to, so `keeps` plays one. The static import above is
// the real module, resolved before this mock exists. The mock replaces the
// builtin for every module imported after it, `atomic-file.mjs` included, which
// is why the rest of the real namespace is spread in.
mock.module("node:fs/promises", {
  exports: {
    ...fsPromises,
    utimes: (
      /** @type {string} */ path,
      /** @type {Date} */ atime,
      /** @type {Date} */ mtime,
    ) => fsPromises.utimes(path, atime, keeps(mtime)),
  },
});
mock.module("node:fs", {
  exports: {
    ...fsPassthrough,
    lstatSync: (
      /** @type {string} */ path,
      /** @type {fs.StatSyncOptions} */ options,
    ) => {
      const stats = fs.lstatSync(folded(path), options);
      return options?.bigint && stats
        ? Object.assign(stats, { ino: BigInt(stats.ino) + renumbered })
        : stats;
    },
  },
});

mock.module("../lib/env.mjs", {
  exports: {
    loadSet: (/** @type {string} */ name) => ({
      name,
      bucket: BUCKET,
      dirs: ["/data"],
      dirsPath: "/home/me/.s3cab/sets/photos/dirs.txt",
    }),
  },
});
mock.module("../lib/remote.mjs", {
  exports: {
    listRemoteSnapshots: async () => ["20260719T1200"],
    readRemoteSnapshot: async () => ({
      refused: new Map(),
      instant: "2026-07-19T12:00:00.000Z",
      ...snapshot,
      entries: new Map(
        [...snapshot.entries].map(([path, row]) => [
          path,
          { ...row, hash: digestOf(row.hash) },
        ]),
      ),
    }),
  },
});
mock.module("../lib/objects.mjs", {
  exports: {
    getObject: async (
      /** @type {string} */ _bucket,
      /** @type {string} */ hash,
      /** @type {string} */ destPath,
      /** @type {{ noClobber?: boolean }} */ options,
    ) => {
      const label = /** @type {string} */ (labels.get(hash));
      fetched.push(label);
      const failure = failures.get(label);
      if (failure) {
        throw failure;
      }
      // Landed the way the real getObject lands it, so a name the disk refuses
      // fails where it really does (the rename, after the download) and leaves
      // what it really leaves.
      await writeFileAtomic(destPath, Readable.from(label), {
        hash,
        ...options,
      });
      afterFetch(label, destPath);
    },
  },
});
// The fetch is faked above at `objects.mjs`, so nothing here reaches the store
// itself — but restore's degrade branch keys on `isObjectNotFound`'s verdict,
// and the stencil's default is the real predicate.
mock.module("../lib/s3.mjs", { exports: s3Seam() });
mock.module("../lib/deletion-record.mjs", {
  exports: {
    readDeletionRecords: async () => {
      recordReads++;
      return {
        deleted: new Map(
          [...deletionRecords].map(([label, record]) => [
            digestOf(label),
            record,
          ]),
        ),
        invalid: [],
      };
    },
  },
});

const { restore } = await import("./restore.mjs");

/**
 * The snapshot most tests restore: four files under one member root, two of
 * them (`gone.txt`, `gone-copy.txt`) sharing content — so the second shares the
 * first's fate: copied from where it landed, or the same casualty.
 */
const fourFiles = {
  entries: new Map([
    [
      "/data/first.txt",
      { size: 3, mtime: "2026-07-01T10:00:00.000Z", hash: "aaa" },
    ],
    [
      "/data/gone.txt",
      { size: 3, mtime: "2026-07-01T10:00:00.000Z", hash: "bbb" },
    ],
    [
      "/data/gone-copy.txt",
      { size: 3, mtime: "2026-07-01T10:00:00.000Z", hash: "bbb" },
    ],
    [
      "/data/last.txt",
      { size: 3, mtime: "2026-07-01T10:00:00.000Z", hash: "ccc" },
    ],
  ]),
  dirs: ["/data"],
};
/**
 * What `readRemoteSnapshot` returns; `fourFiles` unless a test swaps it.
 * @type {typeof fourFiles & { refused?: Map<string, string> }}
 */
let snapshot = fourFiles;

/** @param {string} name */
const named = (name) => Object.assign(new Error(name), { name });

// A name component past 255 characters is refused wherever the suite runs —
// ENOENT on NTFS, ENAMETOOLONG on ext4 and APFS — so tests using it drive the
// real filesystem's refusal rather than a faked error. Windows forbidding a
// form feed is the case that found this; length is the one every platform
// shares.
const long = "x".repeat(300);
const at = { size: 3, mtime: "2026-07-01T10:00:00.000Z" };

/** @type {number | string | null | undefined} */
let savedExitCode;
/** @type {string} */
let output;
beforeEach(() => {
  savedExitCode = process.exitCode;
  snapshot = fourFiles;
  failures = new Map();
  fetched = [];
  deletionRecords = new Map();
  recordReads = 0;
  afterFetch = () => {};
  keeps = (mtime) => mtime;
  renumbered = 0n;
  folded = (path) => path;
  output = mkdtempSync(join(tmpdir(), "s3cab-restore-"));
});
afterEach(() => {
  process.exitCode = savedExitCode; // never leak a set exit code to the runner
  rmSync(output, { recursive: true, force: true }); // don't leak the temp dir
});

/** Where `--output` re-roots `/data/<name>` to. */
const dest = (/** @type {string} */ name) => join(output, "data", name);

/**
 * Whether the disk under `output` takes `twin` for `name`, as only such a disk
 * can make two rows one file; the test is skipped where it doesn't, or where
 * it refuses `name`. Leaves `output/data` made.
 * @param {TestContext} t
 * @param {string} name
 * @param {string} twin
 */
function foldsHere(t, name, twin) {
  mkdirSync(join(output, "data"));
  try {
    writeFileSync(dest(name), "");
  } catch (error) {
    // vfat refuses a name its `iocharset` can't spell (WSL's kernel: `ascii`).
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EINVAL") {
      throw error;
    }
    t.skip(`this disk refuses ${name}`);
    return false;
  }
  const folds = existsSync(dest(twin));
  rmSync(dest(name));
  if (!folds) {
    t.skip(`this disk keeps ${name} and ${twin} apart`);
  }
  return folds;
}

/** Whether the disk under `output` folds case: {@link foldsHere}. */
const foldsCaseHere = (/** @type {TestContext} */ t) =>
  foldsHere(t, "probe.tmp", "PROBE.TMP");

describe("restore reads each modification time back", () => {
  it("reports a time kept 2 seconds or more off, and exits 1", async () => {
    keeps = (mtime) => new Date(mtime.getTime() - 2000);

    const result = await restore([], { all: true, set: "photos", output });

    assert.equal(result.restored.length, 4);
    assert.deepEqual(
      result.clamped.map(({ path }) => path),
      result.restored,
    );
    assert.deepEqual(
      new Set(result.clamped.map(({ kept }) => kept)),
      new Set(["2026-07-01T09:59:58.000Z"]),
    );
    assert.equal(result.coarseTimes, 0);
    assert.equal(process.exitCode, 1);
  });

  it("counts a time a disk rounded by less than 2 seconds, and exits 0", async () => {
    keeps = (mtime) => new Date(mtime.getTime() + 1999);

    const result = await restore([], { all: true, set: "photos", output });

    assert.equal(result.restored.length, 4);
    assert.deepEqual(result.clamped, []);
    assert.equal(result.coarseTimes, 4);
    assert.notEqual(process.exitCode, 1);
  });

  it("reports nothing when every time is kept", async () => {
    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(result.clamped, []);
    assert.equal(result.coarseTimes, 0);
    assert.notEqual(process.exitCode, 1);
  });

  it("reports a time the disk refuses outright, left at the restore's own, and carries on", async () => {
    // NTFS before 1601: EINVAL for the stored time, and only that one.
    keeps = (mtime) => {
      if (mtime.getTime() === Date.parse(at.mtime)) {
        throw Object.assign(new Error("EINVAL: invalid argument, utime"), {
          code: "EINVAL",
        });
      }
      return mtime;
    };
    const started = Date.now();

    const result = await restore([], { all: true, set: "photos", output });

    assert.equal(result.restored.length, 4);
    assert.deepEqual(
      result.clamped.map(({ path }) => path),
      result.restored,
    );
    for (const { kept } of result.clamped) {
      // Within the run, give or take the millisecond rounding.
      assert.ok(Date.parse(kept) >= started - 1, kept);
      assert.ok(Date.parse(kept) <= Date.now() + 1, kept);
    }
    assert.equal(process.exitCode, 1);
  });

  it(
    "reports 1601-01-01 on Windows, which NTFS takes as leave the time alone",
    { skip: process.platform === "win32" ? false : "a Windows-only time" },
    async () => {
      snapshot = {
        entries: new Map([
          [
            "/data/epoch.txt",
            { size: 3, mtime: "1601-01-01T00:00:00.000Z", hash: "aaa" },
          ],
        ]),
        dirs: ["/data"],
      };

      const result = await restore([], { all: true, set: "photos", output });

      assert.deepEqual(result.restored, [dest("epoch.txt")]);
      assert.deepEqual(
        result.clamped.map(({ path }) => path),
        [dest("epoch.txt")],
      );
      assert.equal(process.exitCode, 1);
    },
  );

  it(
    "reports the restore's time for a copy whose own NTFS refuses, not its source's misread one",
    { skip: process.platform === "win32" ? false : "a Windows-only time" },
    async () => {
      // `later` lands first with 2300, which isn't read back; `early` is copied
      // from it, and must not start with that 2300, which Node reads back wrapped.
      snapshot = {
        entries: new Map([
          [
            "/data/later.txt",
            { size: 3, mtime: "2300-01-01T00:00:00.000Z", hash: "aaa" },
          ],
          [
            "/data/early.txt",
            { size: 3, mtime: "1500-01-01T00:00:00.000Z", hash: "aaa" },
          ],
        ]),
        dirs: ["/data"],
      };
      const started = Date.now();

      const result = await restore([], { all: true, set: "photos", output });

      assert.equal(result.restored.length, 2);
      assert.deepEqual(
        result.clamped.map(({ path }) => path),
        [dest("early.txt")],
      );
      const [clamp] = result.clamped;
      assert.ok(clamp);
      assert.ok(Date.parse(clamp.kept) >= started - 1, clamp.kept);
      assert.ok(Date.parse(clamp.kept) <= Date.now() + 1, clamp.kept);
    },
  );

  it(
    "doesn't read back a time Node misreads on Windows",
    { skip: process.platform === "win32" ? false : "a Windows-only guard" },
    async () => {
      snapshot = {
        entries: new Map([
          [
            "/data/far.txt",
            { size: 3, mtime: "2300-01-01T00:00:00.000Z", hash: "aaa" },
          ],
        ]),
        dirs: ["/data"],
      };

      const result = await restore([], { all: true, set: "photos", output });

      assert.deepEqual(result.restored, [dest("far.txt")]);
      assert.deepEqual(result.clamped, []);
    },
  );
});

describe("restore names what it restores (ADR-0110)", () => {
  /**
   * A list file in the output folder, which each test throws away.
   * @param {string} text
   */
  const listOf = (text) => {
    const file = join(output, "list.txt");
    writeFileSync(file, text);
    return file;
  };

  /**
   * Run with `text` on a standard input that is, or isn't, a terminal.
   * @param {string} text
   * @param {boolean} isTTY
   * @param {() => Promise<unknown>} run
   */
  const withStdin = async (text, isTTY, run) => {
    const stdin = Readable.from([text]);
    Object.defineProperty(stdin, "isTTY", { value: isTTY });
    const saved = Object.getOwnPropertyDescriptor(process, "stdin");
    Object.defineProperty(process, "stdin", {
      value: stdin,
      configurable: true,
    });
    try {
      return await run();
    } finally {
      if (saved) {
        Object.defineProperty(process, "stdin", saved);
      }
    }
  };

  it("refuses to restore when nothing is named, listing the set's folders and the forms", async () => {
    await assert.rejects(restore([], { set: "photos", output }), (error) => {
      const { code, message } = /** @type {NodeJS.ErrnoException} */ (error);
      assert.equal(code, "ERR_PARSE_ARGS");
      for (const part of [
        "--all for everything",
        "\n  /data\n",
        "s3cab restore --set photos <path>...",
        "s3cab restore --set photos --from-file <file>",
        "s3cab restore --set photos --all",
      ]) {
        assert.ok(message.includes(part), part);
      }
      return true;
    });
    assert.deepEqual(fetched, []);
  });

  it("reads a blank argument as naming nothing, not as everything", async () => {
    await assert.rejects(restore([""], { set: "photos", output }), {
      code: "ERR_PARSE_ARGS",
    });
    assert.deepEqual(fetched, []);
  });

  it("refuses --all beside a path or a list", async () => {
    for (const run of [
      () => restore(["/data/first.txt"], { all: true, set: "photos", output }),
      () => restore([], { all: true, "from-file": "-", set: "photos", output }),
    ]) {
      await assert.rejects(run(), { code: "ERR_PARSE_ARGS", message: /--all/ });
    }
    assert.deepEqual(fetched, []);
  });

  it("restores the paths a file lists, beside the ones given as arguments", async () => {
    const list = listOf("# from dirs.txt\r\n/data/first.txt\r\n\r\n");

    const result = await restore(["/data/last.txt"], {
      "from-file": list,
      set: "photos",
      output,
    });

    assert.deepEqual(result.restored, [dest("first.txt"), dest("last.txt")]);
  });

  it("reads the list from a pipe for `-`", async () => {
    const result = await withStdin("/data/gone.txt\n", false, () =>
      restore([], { "from-file": "-", set: "photos", output }),
    );

    assert.deepEqual(/** @type {{ restored: string[] }} */ (result).restored, [
      dest("gone.txt"),
    ]);
  });

  it("won't wait on a terminal for `-`, and says how to name a file", async () => {
    await withStdin("", true, () =>
      assert.rejects(restore([], { "from-file": "-", set: "photos", output }), {
        code: "ERR_PARSE_ARGS",
        message: /--from-file <file>/,
      }),
    );
    assert.deepEqual(fetched, []);
  });

  it("points a list that isn't there at the set's own list of folders", async () => {
    await assert.rejects(
      restore([], {
        "from-file": join(output, "nope.txt"),
        set: "photos",
        output,
      }),
      { message: /no file '.*nope\.txt'[^]*\/sets\/photos\/dirs\.txt/ },
    );
  });

  it("restores what a list names, and reports and exits 1 for a line that names nothing", async () => {
    process.exitCode = undefined;

    const result = await restore(["/data/first.txt", "/data/frist.txt"], {
      set: "photos",
      output,
    });

    assert.deepEqual(result.restored, [dest("first.txt")]);
    assert.deepEqual(result.unmatched, ["/data/frist.txt"]);
    assert.equal(process.exitCode, 1);
  });

  it("refuses when nothing named matches, one path a line, pointing at find", async () => {
    await assert.rejects(
      restore(["/data/frist.txt", "/data/lats.txt", "/data/frist.txt/"], {
        set: "photos",
        output,
      }),
      {
        message:
          "No files in snapshot '20260719T1200' matched:\n" +
          "  /data/frist.txt\n  /data/lats.txt\n\n" +
          "Find how the backup spells a file, and which snapshots hold it:\n" +
          "  s3cab find <pattern> --set photos",
      },
    );
    assert.deepEqual(fetched, []);
  });

  it("refuses a list that names nothing, rather than restore everything", async () => {
    await assert.rejects(
      restore([], {
        "from-file": listOf("# nothing\n"),
        set: "photos",
        output,
      }),
      { message: /lists none/ },
    );
    assert.deepEqual(fetched, []);
  });
});

describe("restore --output keeps each file's full path (ADR-0109)", () => {
  const twoPhotos = {
    entries: new Map([
      ["/a/Photos/x.jpg", { ...at, hash: "aaa" }],
      ["/b/Photos/x.jpg", { ...at, hash: "bbb" }],
    ]),
    dirs: ["/a/Photos", "/b/Photos"],
  };

  it("restores two directories with one name, apart", async () => {
    snapshot = twoPhotos;

    const result = await restore([], { all: true, set: "photos", output });

    const a = join(output, "a", "Photos", "x.jpg");
    const b = join(output, "b", "Photos", "x.jpg");
    assert.deepEqual(result.restored, [a, b]);
    assert.equal(readFileSync(a, "utf8"), "aaa");
    assert.equal(readFileSync(b, "utf8"), "bbb");
  });

  it("puts a path filter's files at the same full path", async () => {
    snapshot = twoPhotos;

    const result = await restore(["/b/Photos"], { set: "photos", output });

    assert.deepEqual(result.restored, [join(output, "b", "Photos", "x.jpg")]);
  });
});

describe("restore with content shared by several paths", () => {
  it("downloads each content once and copies it to every other path", async () => {
    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(fetched, ["aaa", "bbb", "ccc"]);
    assert.equal(result.restored.length, 4);
    assert.equal(readFileSync(dest("gone-copy.txt"), "utf8"), "bbb");
  });

  it("still copies rather than downloads under --overwrite", async () => {
    mkdirSync(join(output, "data"));
    for (const name of ["first.txt", "gone.txt", "gone-copy.txt", "last.txt"]) {
      writeFileSync(dest(name), "old");
    }

    const result = await restore([], {
      all: true,
      set: "photos",
      output,
      overwrite: true,
    });

    assert.deepEqual(fetched, ["aaa", "bbb", "ccc"]);
    assert.equal(result.restored.length, 4);
    assert.equal(readFileSync(dest("gone-copy.txt"), "utf8"), "bbb");
  });

  it("never copies from a file it skipped, whose content is unverified", async () => {
    mkdirSync(join(output, "data"));
    writeFileSync(dest("gone.txt"), "stale");

    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(result.skipped, [dest("gone.txt")]);
    assert.deepEqual(fetched, ["aaa", "bbb", "ccc"]);
    assert.equal(readFileSync(dest("gone-copy.txt"), "utf8"), "bbb");
  });

  it("copies from the next path that landed when the first one's name was refused", async () => {
    snapshot = {
      entries: new Map([
        [`/data/a-${long}`, { ...at, hash: "bbb" }], // refused at the download
        ["/data/b-second.txt", { ...at, hash: "bbb" }],
        ["/data/c-third.txt", { ...at, hash: "bbb" }],
      ]),
      dirs: ["/data"],
    };

    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(result.refused, [dest(`a-${long}`)]);
    assert.deepEqual(result.restored, [
      dest("b-second.txt"),
      dest("c-third.txt"),
    ]);
    assert.deepEqual(fetched, ["bbb", "bbb"]);
    assert.equal(readFileSync(dest("c-third.txt"), "utf8"), "bbb");
  });

  it("copies from the next path that landed when the first one collided", async (t) => {
    if (!foldsCaseHere(t)) {
      return;
    }
    // Of another length than File.txt's: what collides is the file on disk,
    // whatever this row's own size.
    const longer = { ...at, size: 4, hash: "bbbb" };
    snapshot = {
      entries: new Map([
        ["/data/File.txt", { ...at, hash: "aaa" }],
        ["/data/file.txt", longer], // collides with File.txt
        ["/data/g-second.txt", longer],
        ["/data/h-third.txt", longer],
      ]),
      dirs: ["/data"],
    };

    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(result.collided, [dest("file.txt")]);
    assert.deepEqual(fetched, ["aaa", "bbbb"]);
    assert.equal(readFileSync(dest("File.txt"), "utf8"), "aaa");
    assert.equal(readFileSync(dest("h-third.txt"), "utf8"), "bbbb");
  });
});

describe("restore with case twins on a disk that ignores case (ADR-0086)", () => {
  it("collides the second twin where realpath keeps the case it was given, --overwrite or not", async (t) => {
    if (!foldsCaseHere(t)) {
      return;
    }
    // glibc's `realpath` never asks the directory how a name is spelled, so on
    // a disk that ignores case it hands back the case it was given. Restore
    // calls no realpath today: this pins that it never takes identity from one.
    t.mock.method(realpathSync, "native", (/** @type {string} */ path) => path);
    for (const overwrite of [false, true]) {
      process.exitCode = undefined;
      rmSync(join(output, "data"), { recursive: true });
      snapshot = {
        entries: new Map([
          ["/data/File.txt", { ...at, hash: "aaa" }],
          ["/data/file.txt", { ...at, hash: "bbb" }],
        ]),
        dirs: ["/data"],
      };

      const result = await restore([], {
        all: true,
        set: "photos",
        output,
        overwrite,
      });

      assert.deepEqual(result.restored, [dest("File.txt")]);
      assert.deepEqual(result.collided, [dest("file.txt")]);
      assert.deepEqual(readdirSync(join(output, "data")), ["File.txt"]);
      assert.equal(readFileSync(dest("File.txt"), "utf8"), "aaa");
      assert.equal(process.exitCode, 1);
    }
  });

  it("collides the second twin after another program changed the first one's size, --overwrite or not", async (t) => {
    if (!foldsCaseHere(t)) {
      return;
    }
    for (const overwrite of [false, true]) {
      process.exitCode = undefined;
      rmSync(join(output, "data"), { recursive: true });
      snapshot = {
        entries: new Map([
          ["/data/File.txt", { ...at, hash: "aaa" }],
          ["/data/between.txt", { ...at, hash: "ccc" }],
          ["/data/file.txt", { ...at, hash: "bbb" }],
        ]),
        dirs: ["/data"],
      };
      // Rewritten in place: the same file, now another size.
      afterFetch = (label) => {
        if (label === "ccc") {
          writeFileSync(dest("File.txt"), "edited");
        }
      };

      const result = await restore([], {
        all: true,
        set: "photos",
        output,
        overwrite,
      });

      assert.deepEqual(result.collided, [dest("file.txt")]);
      assert.equal(readFileSync(dest("File.txt"), "utf8"), "edited");
      assert.equal(process.exitCode, 1);
    }
  });

  it("collides the second twin after another program replaced the first by rename, --overwrite or not", async (t) => {
    if (!foldsCaseHere(t)) {
      return;
    }
    for (const overwrite of [false, true]) {
      process.exitCode = undefined;
      rmSync(join(output, "data"), { recursive: true });
      snapshot = {
        entries: new Map([
          ["/data/File.txt", { ...at, hash: "aaa" }],
          ["/data/between.txt", { ...at, hash: "ccc" }],
          ["/data/file.txt", { ...at, hash: "bbb" }],
        ]),
        dirs: ["/data"],
      };
      // Another file, under File.txt's name: the twin still can't land as its own.
      afterFetch = (label) => {
        if (label === "ccc") {
          writeFileSync(dest("saved.tmp"), "saved");
          renameSync(dest("saved.tmp"), dest("File.txt"));
        }
      };

      const result = await restore([], {
        all: true,
        set: "photos",
        output,
        overwrite,
      });

      assert.deepEqual(result.collided, [dest("file.txt")]);
      assert.equal(readFileSync(dest("File.txt"), "utf8"), "saved");
      assert.equal(process.exitCode, 1);
    }
  });

  /** @type {[folding: string, first: string, second: string][]} */
  const twins = [
    ["case", "File.txt", "file.txt"],
    ["Unicode form", "caf\u00e9.txt", "cafe\u0301.txt"],
    ["a shared capital", "\u03c3.txt", "\u03c2.txt"],
    ["a trailing dot", "report", "report."],
  ];
  for (const [folding, first, second] of twins) {
    it(`collides a twin by ${folding} after the disk renumbered the first, --overwrite or not`, async (t) => {
      if (!foldsHere(t, first, second)) {
        return;
      }
      for (const overwrite of [false, true]) {
        process.exitCode = undefined;
        rmSync(join(output, "data"), { recursive: true });
        renumbered = 0n;
        snapshot = {
          entries: new Map([
            [`/data/${first}`, { ...at, hash: "aaa" }],
            ["/data/between.txt", { ...at, hash: "ccc" }],
            [`/data/${second}`, { ...at, hash: "bbb" }],
          ]),
          dirs: ["/data"],
        };
        // The first twin leaves the cache while between.txt is written.
        afterFetch = (label) => {
          if (label === "ccc") {
            renumbered += 1_000_000n;
          }
        };

        const result = await restore([], {
          all: true,
          set: "photos",
          output,
          overwrite,
        });

        assert.deepEqual(result.collided, [dest(second)]);
        assert.equal(readFileSync(dest(first), "utf8"), "aaa");
        assert.equal(process.exitCode, 1);
      }
    });
  }

  it("collides a twin by a trailing dot after the disk renumbered the first, on a disk faked to fold it", async () => {
    // No disk the suite runs on folds a trailing dot (Node on NTFS keeps it),
    // so `lstat` plays vfat's and exFAT's here.
    folded = (path) => path.replace(/\.+$/, "");
    for (const overwrite of [false, true]) {
      process.exitCode = undefined;
      rmSync(join(output, "data"), { recursive: true, force: true });
      renumbered = 0n;
      snapshot = {
        entries: new Map([
          ["/data/report", { ...at, hash: "aaa" }],
          ["/data/between.txt", { ...at, hash: "ccc" }],
          ["/data/report.", { ...at, hash: "bbb" }],
        ]),
        dirs: ["/data"],
      };
      afterFetch = (label) => {
        if (label === "ccc") {
          renumbered += 1_000_000n;
        }
      };

      const result = await restore([], {
        all: true,
        set: "photos",
        output,
        overwrite,
      });

      assert.deepEqual(result.collided, [dest("report.")]);
      assert.equal(readFileSync(dest("report"), "utf8"), "aaa");
      assert.equal(process.exitCode, 1);
    }
  });
});

describe("restore beside a file spelled like one it wrote, on a disk that keeps case (ADR-0086)", () => {
  it("skips the other file, or replaces it under --overwrite: the disk, not the spelling, says which file is which", async (t) => {
    for (const overwrite of [false, true]) {
      process.exitCode = undefined;
      rmSync(join(output, "data"), { recursive: true, force: true });
      mkdirSync(join(output, "data"));
      writeFileSync(dest("file.txt"), "mine");
      if (existsSync(dest("File.txt"))) {
        t.skip("filesystem ignores case");
        return;
      }
      snapshot = {
        entries: new Map([
          ["/data/File.txt", { ...at, hash: "aaa" }],
          ["/data/file.txt", { ...at, hash: "bbb" }],
        ]),
        dirs: ["/data"],
      };

      const result = await restore([], {
        all: true,
        set: "photos",
        output,
        overwrite,
      });

      assert.deepEqual(result.collided, []);
      assert.equal(readFileSync(dest("File.txt"), "utf8"), "aaa");
      assert.equal(
        readFileSync(dest("file.txt"), "utf8"),
        overwrite ? "bbb" : "mine",
      );
    }
  });
});

describe("restore with an object missing from the bucket", () => {
  it("skips the file, restores the rest, and reports every missing path", async () => {
    failures.set("bbb", noSuchKey("bbb"));

    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(result.restored, [dest("first.txt"), dest("last.txt")]);
    assert.deepEqual(result.missing, [dest("gone.txt"), dest("gone-copy.txt")]);
    assert.deepEqual(result.skipped, []);
    // The run really continued: the file *after* the failure is on disk.
    assert.equal(readFileSync(dest("last.txt"), "utf8"), "ccc");
  });

  it("exits 1 so a failed restore can't look like a clean one", async () => {
    failures.set("bbb", noSuchKey("bbb"));
    await restore([], { all: true, set: "photos", output });
    assert.equal(process.exitCode, 1);
  });

  it("does not re-fetch content already found missing", async () => {
    // `gone-copy.txt` shares `gone.txt`'s content, which the bucket has already
    // said it doesn't hold: asking again would only cost a request for the same
    // answer, so it is recorded as the same casualty.
    failures.set("bbb", noSuchKey("bbb"));
    await restore([], { all: true, set: "photos", output });
    assert.deepEqual(fetched, ["aaa", "bbb", "ccc"]);
  });

  it("leaves no folder that only a missing file would have filled", async () => {
    snapshot = {
      entries: new Map([
        ["/data/kept.txt", { ...at, hash: "aaa" }],
        ["/data/deep/er/gone.txt", { ...at, hash: "bbb" }],
      ]),
      dirs: ["/data"],
    };
    failures.set("bbb", noSuchKey("bbb"));

    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(result.missing, [dest(join("deep", "er", "gone.txt"))]);
    assert.deepEqual(readdirSync(join(output, "data")), ["kept.txt"]);
  });

  it("keeps an empty folder that was there before the restore", async () => {
    snapshot = {
      entries: new Map([["/data/before/gone.txt", { ...at, hash: "bbb" }]]),
      dirs: ["/data"],
    };
    mkdirSync(join(output, "data", "before"), { recursive: true });
    failures.set("bbb", noSuchKey("bbb"));

    await restore([], { all: true, set: "photos", output });

    assert.deepEqual(readdirSync(join(output, "data", "before")), []);
  });

  it("treats a 404 with no S3 name as missing too", async () => {
    // What the SDK throws for a 404 page its XML parser refuses.
    failures.set(
      "ccc",
      Object.assign(new Error("Unexpected close tag"), {
        $metadata: { httpStatusCode: 404 },
      }),
    );
    const result = await restore([], { all: true, set: "photos", output });
    assert.deepEqual(result.missing, [dest("last.txt")]);
  });

  it("still aborts on a failure that isn't an absent object", async () => {
    // A credentials failure is wrong about the run, not about one file —
    // swallowing it would restore nothing and report success.
    failures.set("bbb", named("AccessDenied"));
    await assert.rejects(restore([], { all: true, set: "photos", output }), {
      name: "AccessDenied",
    });
    assert.equal(process.exitCode, savedExitCode);
  });

  it("leaves no folder made for the file it stopped on", async () => {
    snapshot = {
      entries: new Map([["/data/deep/x.txt", { ...at, hash: "bbb" }]]),
      dirs: ["/data"],
    };
    failures.set("bbb", named("AccessDenied"));

    await assert.rejects(restore([], { all: true, set: "photos", output }), {
      name: "AccessDenied",
    });
    assert.deepEqual(readdirSync(output), []);
  });

  it("leaves the exit code alone when nothing is missing", async () => {
    const result = await restore([], { all: true, set: "photos", output });
    assert.deepEqual(result.missing, []);
    assert.equal(result.bucket, BUCKET);
    assert.equal(process.exitCode, savedExitCode);
  });

  it("never fetches the deletion records on a clean run — laziness is the happy path's price of zero", async () => {
    await restore([], { all: true, set: "photos", output });
    assert.equal(recordReads, 0);
  });
});

describe("restore with a corrupt object in the bucket", () => {
  it("skips the file, restores the rest, and reports every corrupt path", async () => {
    // Clean-room run 3's finding A1: the old restore stopped at `bbb` and never
    // reached `ccc`, whose object is fine.
    failures.set("bbb", new IntegrityError("Integrity check failed"));

    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(result.restored, [dest("first.txt"), dest("last.txt")]);
    // The twin sharing its content is the same casualty, recorded without a
    // second fetch.
    assert.deepEqual(result.corrupt, [dest("gone.txt"), dest("gone-copy.txt")]);
    assert.deepEqual(fetched, ["aaa", "bbb", "ccc"]);
    assert.deepEqual(result.missing, []);
    assert.equal(readFileSync(dest("last.txt"), "utf8"), "ccc");
    assert.equal(process.exitCode, 1);
  });

  it("is a fault even beside a deletion record for the same hash", async () => {
    // The record explains an *absence*. Present-but-wrong bytes are damage no
    // `delete` produces, so they never consult the records.
    failures.set("bbb", new IntegrityError("Integrity check failed"));
    deletionRecords.set("bbb", { deletedOn: "2026-07-19T14:22:41.000Z" });

    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(result.deleted, []);
    assert.equal(recordReads, 0);
    assert.equal(process.exitCode, 1);
  });

  it("leaves no folder that only a corrupt file would have filled", async () => {
    snapshot = {
      entries: new Map([
        ["/data/kept.txt", { ...at, hash: "aaa" }],
        ["/data/deep/bad.txt", { ...at, hash: "bbb" }],
      ]),
      dirs: ["/data"],
    };
    failures.set("bbb", new IntegrityError("Integrity check failed"));

    await restore([], { all: true, set: "photos", output });

    assert.deepEqual(readdirSync(join(output, "data")), ["kept.txt"]);
  });
});

describe("restore with a name this disk refuses", () => {
  beforeEach(() => {
    // Named so the snapshot's order is also sorted order.
    snapshot = {
      entries: new Map([
        ["/data/a-first.txt", { ...at, hash: "aaa" }],
        [`/data/b-${long}`, { ...at, hash: "bbb" }], // refused at the download
        ["/data/c-copy.txt", { ...at, hash: "bbb" }], // the refused one's content
        [`/data/d-${long}/inner.txt`, { ...at, hash: "ccc" }], // refused directory
        ["/data/e-last.txt", { ...at, hash: "ddd" }],
        [`/data/f-${long}`, { ...at, hash: "ddd" }], // refused at a dedup copy
      ]),
      dirs: ["/data"],
    };
  });

  it("skips each refused file, restores the rest, and exits 1", async () => {
    // The Windows run of the clean-room `edge` set stopped dead at its first
    // form feed, eight files in, with the rest of the set never attempted.
    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(result.restored, [
      dest("a-first.txt"),
      dest("c-copy.txt"),
      dest("e-last.txt"),
    ]);
    assert.deepEqual(result.refused, [
      dest(`b-${long}`),
      dest(join(`d-${long}`, "inner.txt")),
      dest(`f-${long}`),
    ]);
    assert.deepEqual(result.missing, []);
    assert.deepEqual(result.corrupt, []);
    assert.equal(readFileSync(dest("e-last.txt"), "utf8"), "ddd");
    assert.equal(process.exitCode, 1);
  });

  it("leaves nothing in the tree for a name refused after its download", async () => {
    await restore([], { all: true, set: "photos", output });

    assert.deepEqual(readdirSync(join(output, "data")).sort(), [
      "a-first.txt",
      "c-copy.txt",
      "e-last.txt",
    ]);
  });

  it("fetches a refused file's content again for the next path that shares it", async () => {
    // `b-…` was never written, so nothing holds its content yet; the content is
    // sound, so `c-copy.txt` fetches it rather than going down with the name.
    // The refused directory never reaches a fetch at all, and nor does `f-…`:
    // its copy fails with the source still on disk, so the name was the
    // problem, and a fetch would download it only to be refused again.
    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(fetched, ["aaa", "bbb", "bbb", "ddd"]);
    assert.equal(readFileSync(dest("c-copy.txt"), "utf8"), "bbb");
    assert.ok(result.restored.includes(dest("c-copy.txt")));
  });

  it("restores a copy whose source vanished mid-run, rather than calling its name refused", async () => {
    // A source deleted after it was restored fails the copy with ENOENT and a
    // path, as a refused destination fails the rename after it. Only the
    // source's absence tells them apart.
    snapshot = {
      entries: new Map([
        ["/data/a-source.txt", { ...at, hash: "aaa" }],
        ["/data/b-other.txt", { ...at, hash: "bbb" }], // its fetch deletes a-source
        ["/data/c-copy.txt", { ...at, hash: "aaa" }], // a copy of a-source
      ]),
      dirs: ["/data"],
    };
    afterFetch = (hash) => {
      if (hash === "bbb") {
        rmSync(dest("a-source.txt"));
      }
    };

    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(result.refused, []);
    assert.ok(result.restored.includes(dest("c-copy.txt")));
    assert.equal(readFileSync(dest("c-copy.txt"), "utf8"), "aaa");
    assert.deepEqual(fetched, ["aaa", "bbb", "aaa"]);
    assert.equal(process.exitCode, savedExitCode);
  });

  it("leaves none of the folders a refused folder name stopped partway", async () => {
    // `mkdir` makes `data`, `new` and `sub` before the long name fails it.
    snapshot = {
      entries: new Map([
        [`/data/new/sub/${long}/inner.txt`, { ...at, hash: "aaa" }],
      ]),
      dirs: ["/data"],
    };

    const result = await restore([], { all: true, set: "photos", output });

    assert.equal(result.refused.length, 1);
    assert.deepEqual(readdirSync(output), []);
  });

  it(
    "reports a file on a drive that isn't there, rather than hang",
    {
      skip: process.platform === "win32" ? false : "a Windows drive letter",
      timeout: 10_000,
    },
    async (t) => {
      const letter = [..."ZYXWVUTSRQPONMLKJIHGFED"].find(
        (l) => !existsSync(`${l}:\\`),
      );
      if (letter === undefined) {
        t.skip("every drive letter is in use");
        return;
      }
      const path = `${letter}:\\data\\a.txt`;
      snapshot = {
        entries: new Map([[path, { ...at, hash: "aaa" }]]),
        dirs: [`${letter}:\\data\\`],
      };

      const result = await restore([], { all: true, set: "photos" });

      assert.deepEqual(result.refused, [path]);
    },
  );

  it(
    "refuses a `:` in a name before writing anything, rather than into a stream",
    { skip: process.platform !== "win32" ? "win32-only behaviour" : false },
    async () => {
      // NTFS takes `b:stream.txt` as stream `stream.txt` of a file `b`, so a
      // write or a copy to it leaves a stray file in the listing and the
      // content where no listing shows it. Only a Windows-shaped destination
      // says so, hence only here; "keeps a `:` in a name on a disk that takes
      // it as one" is the other side.
      snapshot = {
        entries: new Map([
          ["/data/a-first.txt", { ...at, hash: "aaa" }],
          ["/data/b:stream.txt", { ...at, hash: "bbb" }], // would be a fetch
          ["/data/c-copy.txt", { ...at, hash: "bbb" }], // its content, fetched
          ["/data/d-twin.txt", { ...at, hash: "ddd" }],
          ["/data/e:twin.txt", { ...at, hash: "ddd" }], // would be a dedup copy
        ]),
        dirs: ["/data"],
      };

      const result = await restore([], { all: true, set: "photos", output });

      assert.deepEqual(result.refused, [
        dest("b:stream.txt"),
        dest("e:twin.txt"),
      ]);
      assert.deepEqual(result.restored, [
        dest("a-first.txt"),
        dest("c-copy.txt"),
        dest("d-twin.txt"),
      ]);
      assert.deepEqual(fetched, ["aaa", "bbb", "ddd"]);
      assert.deepEqual(readdirSync(join(output, "data")).sort(), [
        "a-first.txt",
        "c-copy.txt",
        "d-twin.txt",
      ]);
      assert.equal(process.exitCode, 1);
    },
  );

  it(
    "refuses a `:` in a name even where an earlier write left its stream",
    { skip: process.platform !== "win32" ? "win32-only behaviour" : false },
    async () => {
      // The stream makes the name read as a file already there; refused is
      // still the answer, not skipped, and `--overwrite` doesn't reach it.
      snapshot = {
        entries: new Map([["/data/b:stream.txt", { ...at, hash: "bbb" }]]),
        dirs: ["/data"],
      };
      mkdirSync(join(output, "data"));
      writeFileSync(dest("b:stream.txt"), "earlier");

      for (const overwrite of [false, true]) {
        const result = await restore([], {
          all: true,
          set: "photos",
          output,
          overwrite,
        });

        assert.deepEqual(result.refused, [dest("b:stream.txt")]);
        assert.deepEqual(result.skipped, []);
      }
      assert.deepEqual(fetched, []);
      assert.equal(readFileSync(dest("b:stream.txt"), "utf8"), "earlier");
    },
  );

  it(
    "keeps a `:` in a name on a disk that takes it as one",
    { skip: process.platform === "win32" ? "a POSIX name" : false },
    async () => {
      snapshot = {
        entries: new Map([["/data/a:b.txt", { ...at, hash: "aaa" }]]),
        dirs: ["/data"],
      };

      const result = await restore([], { all: true, set: "photos", output });

      assert.deepEqual(result.restored, [dest("a:b.txt")]);
      assert.equal(readFileSync(dest("a:b.txt"), "utf8"), "aaa");
    },
  );

  it(
    "refuses a path it can't place under --output by its snapshot path, --overwrite or not",
    { skip: process.platform !== "win32" ? "a Windows output folder" : false },
    async () => {
      // A `\` in a POSIX name would be read as a separator in a Windows folder.
      snapshot = {
        entries: new Map([["/data/back\\slash.txt", { ...at, hash: "aaa" }]]),
        dirs: ["/data"],
      };

      for (const overwrite of [false, true]) {
        const result = await restore([], {
          all: true,
          set: "photos",
          output,
          overwrite,
        });

        assert.deepEqual(result.refused, ["/data/back\\slash.txt"]);
      }
      assert.deepEqual(fetched, []);
    },
  );
});

describe("restore with a local failure that isn't about one name", () => {
  it("still aborts on a full disk", async () => {
    // Carrying on would fail every remaining file the same way and bury the
    // one message that matters under a list of them.
    failures.set(
      "bbb",
      Object.assign(new Error("ENOSPC: no space left on device"), {
        code: "ENOSPC",
        path: dest("gone.txt"),
      }),
    );
    await assert.rejects(restore([], { all: true, set: "photos", output }), {
      code: "ENOSPC",
    });
    assert.equal(process.exitCode, savedExitCode);
  });

  it("still aborts on an ENOENT that names no path", async () => {
    failures.set("bbb", Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    await assert.rejects(restore([], { all: true, set: "photos", output }), {
      code: "ENOENT",
    });
  });
});

describe("restore with deliberately deleted content (ADR-0064)", () => {
  it("reports a recorded absence as deleted-with-date, not missing, and exits 0", async () => {
    failures.set("bbb", noSuchKey("bbb"));
    deletionRecords.set("bbb", { deletedOn: "2026-07-19T14:22:41.000Z" });

    const result = await restore([], { all: true, set: "photos", output });

    // Both paths of the shared content are the same deliberate casualty —
    // including the twin that was never attempted.
    assert.deepEqual(result.deleted, [
      { path: dest("gone.txt"), deletedOn: "2026-07-19T14:22:41.000Z" },
      { path: dest("gone-copy.txt"), deletedOn: "2026-07-19T14:22:41.000Z" },
    ]);
    assert.deepEqual(result.missing, []);
    // Deliberate ≠ fault: the record explains the gap, so the run is clean.
    assert.equal(process.exitCode, savedExitCode);
    // The rest still restored.
    assert.equal(readFileSync(dest("last.txt"), "utf8"), "ccc");
  });

  it("fetches the records once, however many objects are absent", async () => {
    failures.set("bbb", noSuchKey("bbb"));
    failures.set("ccc", noSuchKey("ccc"));
    deletionRecords.set("bbb", { deletedOn: "2026-07-19T14:22:41.000Z" });

    await restore([], { all: true, set: "photos", output });

    assert.equal(recordReads, 1);
  });

  it("an unrecorded absence beside a recorded one still exits 1", async () => {
    failures.set("bbb", noSuchKey("bbb")); // recorded
    failures.set("ccc", noSuchKey("ccc")); // unexplained
    deletionRecords.set("bbb", { deletedOn: "2026-07-19T14:22:41.000Z" });

    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(
      result.deleted.map((d) => d.path),
      [dest("gone.txt"), dest("gone-copy.txt")],
    );
    assert.deepEqual(result.missing, [dest("last.txt")]);
    assert.equal(process.exitCode, 1);
  });

  it("a record older than the snapshot's START doesn't explain its miss", async () => {
    // The object was in the bucket when this snapshot was uploaded, so an
    // earlier deletion of the same content isn't why it's gone now.
    failures.set("bbb", noSuchKey("bbb"));
    deletionRecords.set("bbb", { deletedOn: "2026-07-18T09:00:00.000Z" });

    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.missing, [dest("gone.txt"), dest("gone-copy.txt")]);
    assert.equal(process.exitCode, 1);
  });
});

describe("restore when something on disk is in the way", () => {
  it("skips a file whose folder is a file on disk, restores the rest, and exits 1", async () => {
    // A real disk's answer, not a faked error, on NTFS and ext4 alike: EEXIST
    // for a file in the place of the file's own folder, ENOTDIR for one higher.
    mkdirSync(join(output, "data"));
    writeFileSync(dest("first.txt"), "a file, not a folder");
    snapshot = {
      entries: new Map([
        ["/data/first.txt/inner.txt", { ...at, hash: "aaa" }],
        ["/data/first.txt/deeper/inner.txt", { ...at, hash: "bbb" }],
        ["/data/last.txt", { ...at, hash: "ccc" }],
      ]),
      dirs: ["/data"],
    };

    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(result.blocked, [
      dest(join("first.txt", "inner.txt")),
      dest(join("first.txt", "deeper", "inner.txt")),
    ]);
    assert.deepEqual(result.restored, [dest("last.txt")]);
    assert.equal(process.exitCode, 1);
  });

  it("skips a file whose place is a folder on disk before downloading it, --overwrite or not", async () => {
    // Not "skipped, rerun with --overwrite": that can't replace a folder, and
    // would download the whole object only to fail at the rename.
    for (const overwrite of [false, true]) {
      fetched = [];
      mkdirSync(join(output, "data", "gone.txt"), { recursive: true });
      mkdirSync(join(output, "data", "gone-copy.txt"), { recursive: true });

      const result = await restore([], {
        all: true,
        set: "photos",
        output,
        overwrite,
      });

      assert.deepEqual(result.blocked, [
        dest("gone.txt"),
        dest("gone-copy.txt"),
      ]);
      assert.deepEqual(fetched, ["aaa", "ccc"]);
      assert.equal(process.exitCode, 1);
      rmSync(join(output, "data"), { recursive: true });
    }
  });

  it("treats a link to a folder at the destination as a file, not a folder", async (t) => {
    // Skipped like any existing file, and under --overwrite replaced where the
    // disk allows it: ext4 renames over the link, NTFS refuses with EPERM.
    mkdirSync(join(output, "elsewhere"));
    mkdirSync(join(output, "data"));
    try {
      symlinkSync(join(output, "elsewhere"), dest("first.txt"), "dir");
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === "EPERM") {
        t.skip("creating a symlink needs a privilege this account lacks");
        return;
      }
      throw error;
    }

    const plain = await restore([], { all: true, set: "photos", output });
    assert.deepEqual(plain.skipped, [dest("first.txt")]);
    assert.deepEqual(plain.blocked, []);

    const over = await restore([], {
      all: true,
      set: "photos",
      output,
      overwrite: true,
    });
    if (process.platform === "win32") {
      assert.deepEqual(over.blocked, [dest("first.txt")]);
    } else {
      assert.ok(over.restored.includes(dest("first.txt")));
      assert.ok(lstatSync(dest("first.txt")).isFile());
    }
  });

  it("treats a junction to a folder that's gone as in the way on NTFS, and replaces it elsewhere", async () => {
    // A junction needs no privilege on Windows; elsewhere the type is ignored
    // and it's a plain dangling link, which the rename replaces.
    mkdirSync(join(output, "data"));
    mkdirSync(join(output, "gone-folder"));
    symlinkSync(join(output, "gone-folder"), dest("first.txt"), "junction");
    rmSync(join(output, "gone-folder"), { recursive: true });

    const plain = await restore([], { all: true, set: "photos", output });
    assert.deepEqual(plain.skipped, [dest("first.txt")]);

    const over = await restore([], {
      all: true,
      set: "photos",
      output,
      overwrite: true,
    });
    if (process.platform === "win32") {
      assert.deepEqual(over.blocked, [dest("first.txt")]);
    } else {
      assert.ok(over.restored.includes(dest("first.txt")));
      assert.ok(lstatSync(dest("first.txt")).isFile());
    }
  });

  it("reports a link where a file's folder should be as in the way, never writing through it", async () => {
    // A junction needs no privilege on Windows; elsewhere it's a plain link.
    mkdirSync(join(output, "elsewhere"));
    symlinkSync(join(output, "elsewhere"), join(output, "data"), "junction");

    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(
      result.blocked,
      [...fourFiles.entries.keys()].map((path) =>
        dest(path.slice("/data/".length)),
      ),
    );
    assert.deepEqual(readdirSync(join(output, "elsewhere")), []);
    assert.deepEqual(fetched, []);
    assert.equal(process.exitCode, 1);
  });

  it("reports a file already beyond such a link as in the way, not skipped", async () => {
    // `lstat` follows the link at the folder, so it sees the file.
    mkdirSync(join(output, "elsewhere"));
    writeFileSync(join(output, "elsewhere", "gone.txt"), "outside");
    symlinkSync(join(output, "elsewhere"), join(output, "data"), "junction");

    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(result.skipped, []);
    assert.ok(result.blocked.includes(dest("gone.txt")));
    assert.equal(
      readFileSync(join(output, "elsewhere", "gone.txt"), "utf8"),
      "outside",
    );
    assert.deepEqual(readdirSync(join(output, "elsewhere")), ["gone.txt"]);
    assert.deepEqual(fetched, []);
    assert.equal(process.exitCode, 1);
  });

  it("replaces a link at a copied path under --overwrite, never writing through it", async (t) => {
    // `gone-copy.txt` shares `gone.txt`'s content, so it is copied from it.
    mkdirSync(join(output, "data"));
    writeFileSync(join(output, "outside.txt"), "precious");
    try {
      symlinkSync(join(output, "outside.txt"), dest("gone-copy.txt"), "file");
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === "EPERM") {
        t.skip("creating a symlink needs a privilege this account lacks");
        return;
      }
      throw error;
    }

    const result = await restore([], {
      all: true,
      set: "photos",
      output,
      overwrite: true,
    });

    assert.deepEqual(fetched, ["aaa", "bbb", "ccc"]);
    assert.ok(result.restored.includes(dest("gone-copy.txt")));
    assert.ok(lstatSync(dest("gone-copy.txt")).isFile());
    assert.equal(readFileSync(dest("gone-copy.txt"), "utf8"), "bbb");
    assert.equal(readFileSync(join(output, "outside.txt"), "utf8"), "precious");
  });

  it("replaces a link to a file restored earlier in the run under --overwrite, rather than calling it collided", async (t) => {
    snapshot = {
      entries: new Map([
        ["/data/a.txt", { ...at, hash: "aaa" }],
        ["/data/b.txt", { ...at, hash: "bbb" }],
      ]),
      dirs: ["/data"],
    };
    mkdirSync(join(output, "data"));
    writeFileSync(dest("a.txt"), "old");
    try {
      symlinkSync(dest("a.txt"), dest("b.txt"), "file");
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === "EPERM") {
        t.skip("creating a symlink needs a privilege this account lacks");
        return;
      }
      throw error;
    }

    const result = await restore([], {
      all: true,
      set: "photos",
      output,
      overwrite: true,
    });

    assert.deepEqual(result.collided, []);
    assert.ok(lstatSync(dest("b.txt")).isFile());
    assert.equal(readFileSync(dest("b.txt"), "utf8"), "bbb");
    assert.equal(readFileSync(dest("a.txt"), "utf8"), "aaa");
  });

  it("reports a folder at a file's temp name as in the way, rather than stopping", async () => {
    mkdirSync(tempPathFor(dest("gone.txt")), { recursive: true });

    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(result.blocked, [dest("gone.txt")]);
    assert.deepEqual(result.restored, [
      dest("first.txt"),
      dest("gone-copy.txt"),
      dest("last.txt"),
    ]);
    assert.equal(process.exitCode, 1);
  });

  it("reports a copied file as missing when its source has changed and its object is gone", async () => {
    afterFetch = (label) => {
      if (label === "bbb") {
        writeFileSync(dest("gone.txt"), "changed");
        failures.set("bbb", noSuchKey("bbb"));
      }
    };

    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(result.missing, [dest("gone-copy.txt")]);
    assert.ok(!existsSync(dest("gone-copy.txt")));
    assert.equal(process.exitCode, 1);
  });

  it("blocks a file whose place became a folder mid-run, before copying or fetching it", async () => {
    // The folders appear after the run began, as another row's folder would.
    // Each file's place is looked at on its turn, so neither content is copied
    // or downloaded only to fail at the landing.
    afterFetch = (label) => {
      if (label === "bbb") {
        mkdirSync(dest("gone-copy.txt"));
        mkdirSync(dest("last.txt"));
      }
    };

    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(result.restored, [dest("first.txt"), dest("gone.txt")]);
    assert.deepEqual(result.blocked, [
      dest("gone-copy.txt"), // would be copied from gone.txt
      dest("last.txt"), // would be downloaded
    ]);
    assert.deepEqual(fetched, ["aaa", "bbb"]);
    assert.equal(process.exitCode, 1);
  });
});

describe("restore with a snapshot row the reader refused (ADR-0101)", () => {
  const reason = "its hash isn't 64 lowercase hex digits";

  it("restores the rest, reports the path with why, and exits 1", async () => {
    snapshot = { ...fourFiles, refused: new Map([["/data/torn.txt", reason]]) };

    const result = await restore([], { all: true, set: "photos", output });

    assert.deepEqual(result.invalid, [{ path: "/data/torn.txt", reason }]);
    assert.equal(result.restored.length, 4);
    assert.equal(process.exitCode, 1);
  });

  it("answers a request for just that path with the refusal, not 'no match'", async () => {
    snapshot = { ...fourFiles, refused: new Map([["/data/torn.txt", reason]]) };

    const result = await restore(["/data/torn.txt"], { set: "photos", output });

    assert.deepEqual(result.invalid, [{ path: "/data/torn.txt", reason }]);
    assert.deepEqual(result.unmatched, []);
    assert.deepEqual(fetched, []);
  });
});
