import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, it, mock } from "node:test";
import { s3Seam } from "../../test/helpers/s3-seam.mjs";

// The marker's reader, the set listing and the holder check, with the s3.mjs
// seam mocked (docs/design/testing.md: "mock at s3.mjs, not the AWS SDK"). The
// marker's real S3 behaviour (the conditional claim) is exercised against a real
// bucket in test/integration/set-marker.test.mjs. Same load-bearing ordering
// rule as objects.test.mjs: register the mock first, import set-marker.mjs
// dynamically — no static import of it.

/** @type {Record<string, string | undefined>} */
let remoteText = {};
mock.module("./s3.mjs", {
  exports: s3Seam({
    getText: async (/** @type {string} */ uri) => remoteText[uri],
    listObjects: async function* (/** @type {string} */ prefix) {
      for (const uri of Object.keys(remoteText)) {
        if (uri.startsWith(prefix)) {
          yield { Key: uri.slice("s3://b/".length) };
        }
      }
    },
    deleteObject: async (/** @type {string} */ uri) => {
      delete remoteText[uri];
    },
  }),
});
const {
  assertHeld,
  listConfiguredSets,
  listRemoteSets,
  parseInfo,
  parseSnapshotsKey,
  readSetConfig,
  removeRemoteSet,
} = await import("./set-marker.mjs");

const mkTmpDir = async () => mkdtempDisposable(join("test", ".tmp"));

beforeEach(() => {
  remoteText = {};
});

describe("parseInfo", () => {
  it("reads KEY=value lines, splitting at the first '=' and skipping unknown keys", () => {
    assert.deepEqual(
      parseInfo("OWNER=a=b@pc\nNOTE=hi\nCLAIMED=c\nCREATED=d\n"),
      { owner: "a=b@pc", claimed: "c", created: "d" },
    );
  });

  it("keeps a '#' in a value, where a dotenv reader would cut it short", () => {
    assert.equal(parseInfo("OWNER=dev#2@pc\n").owner, "dev#2@pc");
  });

  it("skips a line with no '=', such as the empty one after the final LF", () => {
    assert.deepEqual(parseInfo("OWNER=me@pc\njunk\n\nCLAIMED=c\nCREATED=d\n"), {
      owner: "me@pc",
      claimed: "c",
      created: "d",
    });
  });

  it("strips one trailing CR, so a file saved with CRLF reads the same", () => {
    assert.deepEqual(parseInfo("OWNER=me@pc\r\nCLAIMED=c\r\nCREATED=d\r\n"), {
      owner: "me@pc",
      claimed: "c",
      created: "d",
    });
  });
});

describe("parseSnapshotsKey", () => {
  it("reads a set's marker, a file under its folder, and the folder itself", () => {
    assert.deepEqual(parseSnapshotsKey("snapshots/photos.info"), {
      set: "photos",
    });
    assert.deepEqual(
      parseSnapshotsKey("snapshots/photos/20260612T0915.tsv.gz"),
      {
        set: "photos",
        file: "20260612T0915.tsv.gz",
      },
    );
    assert.deepEqual(parseSnapshotsKey("snapshots/photos/"), {
      set: "photos",
      file: "",
    });
    assert.deepEqual(parseSnapshotsKey("snapshots/photos/old/x"), {
      set: "photos",
      file: "old/x",
    });
  });

  it("reads nothing into a key that isn't a canonical set's", () => {
    // Each is a key a console can make and none is a set: an empty name, a
    // case or a dot the name rule refuses, the prefix itself, a bare name.
    for (const key of [
      "snapshots/.info",
      "snapshots/Photos.info",
      "snapshots/notes.old.info",
      "snapshots/photos.info/x",
      "snapshots/Not A Set/x",
      "snapshots/",
      "snapshots/photos",
      "objects/photos.info",
    ]) {
      assert.equal(parseSnapshotsKey(key), undefined, key);
    }
  });
});

describe("listRemoteSets", () => {
  it("finds every set under snapshots/, one with only a marker included", async () => {
    remoteText = {
      "s3://b/snapshots/photos/20260612T0915.tsv.gz": "",
      "s3://b/snapshots/photos.info": "",
      "s3://b/snapshots/docs.info": "",
      "s3://b/snapshots/Not A Set/x": "",
      "s3://b/snapshots/notes.old.info": "",
    };

    assert.deepEqual(await listRemoteSets("b"), ["docs", "photos"]);
  });
});

describe("listConfiguredSets", () => {
  it("finds each canonical folder under s3cab's config, whatever is in it", async () => {
    remoteText = {
      "s3://b/.s3cab/sets/photos/dirs.txt": "",
      "s3://b/.s3cab/sets/docs/": "",
      "s3://b/.s3cab/sets/Not A Set/dirs.txt": "",
      "s3://b/.s3cab/sets/stray": "",
    };

    assert.deepEqual([...(await listConfiguredSets("b"))].sort(), [
      "docs",
      "photos",
    ]);
  });
});

describe("removeRemoteSet", () => {
  it("removes every key that names the set but a snapshot, and no other set's", async () => {
    remoteText = {
      "s3://b/.s3cab/sets/photos/dirs.txt": "",
      "s3://b/.s3cab/sets/photos/exclude.txt": "",
      "s3://b/.s3cab/sets/photos/notes.txt": "",
      "s3://b/.s3cab/sets/photos-old/dirs.txt": "",
      "s3://b/snapshots/photos/": "",
      "s3://b/snapshots/photos.info": "",
      "s3://b/snapshots/photos-old.info": "",
    };

    const left = await removeRemoteSet("b", "photos");

    assert.deepEqual(await listRemoteSets("b"), ["photos-old"]);
    assert.deepEqual([...(await listConfiguredSets("b"))], ["photos-old"]);
    assert.deepEqual(left, []);
  });

  it("leaves a file s3cab didn't write in the set's folder, and says which", async () => {
    remoteText = {
      "s3://b/snapshots/photos/": "",
      "s3://b/snapshots/photos/notes.txt": "",
      "s3://b/snapshots/photos.info": "",
    };

    const left = await removeRemoteSet("b", "photos");

    assert.deepEqual(left, ["snapshots/photos/notes.txt"]);
    assert.deepEqual(await listRemoteSets("b"), ["photos"]);
  });
});

describe("assertHeld", () => {
  const MINE = "OWNER=me@pc\nCLAIMED=2026-01-01T00:00:00.000Z\nCREATED=x\n";
  const INFO = "s3://b/snapshots/photos.info";

  it("passes while the bucket's marker carries this machine's OWNER and CLAIMED", async () => {
    await using dir = await mkTmpDir();
    const claimPath = join(dir.path, "claim");
    writeFileSync(claimPath, MINE);
    // CREATED is no part of the pair: a takeover keeps it.
    remoteText[INFO] = MINE.replace("CREATED=x", "CREATED=y");

    await assertHeld("b", "photos", claimPath);
  });

  it("refuses a set this machine never claimed, naming its holder", async () => {
    await using dir = await mkTmpDir();
    remoteText[INFO] = "OWNER=bob@laptop\nCLAIMED=c\nCREATED=x\n";

    await assert.rejects(
      () => assertHeld("b", "photos", join(dir.path, "claim")),
      /held by bob@laptop, not this machine[\s\S]*s3cab takeover photos/,
    );
  });

  it("refuses once another machine has taken the set over, and deletes the stale pair", async () => {
    await using dir = await mkTmpDir();
    const claimPath = join(dir.path, "claim");
    writeFileSync(claimPath, MINE);
    remoteText[INFO] = "OWNER=bob@laptop\nCLAIMED=later\nCREATED=x\n";

    await assert.rejects(
      () => assertHeld("b", "photos", claimPath),
      /taken over by bob@laptop/,
    );
    assert.equal(existsSync(claimPath), false);
  });

  it("refuses the same OWNER with another CLAIMED: a second claim from one machine", async () => {
    await using dir = await mkTmpDir();
    const claimPath = join(dir.path, "claim");
    writeFileSync(claimPath, MINE);
    remoteText[INFO] = MINE.replace("2026-01-01", "2026-02-02");

    await assert.rejects(() => assertHeld("b", "photos", claimPath));
  });

  it("names the causes, not a holder, when the holder has this machine's name", async () => {
    // A cloned machine or a restored ~/.s3cab keeps this machine's name.
    await using dir = await mkTmpDir();
    const claimPath = join(dir.path, "claim");
    const me = `${userInfo().username}@${hostname()}`;
    writeFileSync(claimPath, `OWNER=${me}\nCLAIMED=early\nCREATED=x\n`);
    remoteText[INFO] = `OWNER=${me}\nCLAIMED=later\nCREATED=x\n`;

    await assert.rejects(
      () => assertHeld("b", "photos", claimPath),
      (/** @type {Error} */ error) => {
        assert.match(
          error.message,
          /has been taken over by .+, this machine's own name, under another claim: a cloned machine or a restored ~\/\.s3cab has a copy of this machine's claim, or a takeover here stopped part-way\./,
        );
        assert.match(error.message, /To make this machine the holder:\n/);
        return true;
      },
    );
  });

  it("says this machine keeps no claim when the holder has its name and it has none", async () => {
    // A reinstall that kept the user and host name.
    await using dir = await mkTmpDir();
    const me = `${userInfo().username}@${hostname()}`;
    remoteText[INFO] = `OWNER=${me}\nCLAIMED=later\nCREATED=x\n`;

    await assert.rejects(
      () => assertHeld("b", "photos", join(dir.path, "claim")),
      /is held by .+, this machine's own name, but this machine keeps no claim for it: it lost its claim/,
    );
  });

  it("passes, keeping the new pair, when a takeover here stores one while the marker is read", async () => {
    await using dir = await mkTmpDir();
    const claimPath = join(dir.path, "claim");
    writeFileSync(claimPath, MINE);
    const again = MINE.replace("2026-01-01", "2026-02-02");
    // The takeover has written the marker and is storing its pair.
    Object.defineProperty(remoteText, INFO, {
      enumerable: true,
      get: () => {
        writeFileSync(claimPath, again);
        return again;
      },
    });

    await assertHeld("b", "photos", claimPath);

    assert.equal(readFileSync(claimPath, "utf8"), again);
  });

  it("deletes a claim with no pair in it, as a write cut short leaves", async () => {
    await using dir = await mkTmpDir();
    const claimPath = join(dir.path, "claim");
    writeFileSync(claimPath, "");
    remoteText[INFO] = "CREATED=x\n";

    await assert.rejects(
      () => assertHeld("b", "photos", claimPath),
      /has no holder in its bucket/,
    );
    assert.equal(existsSync(claimPath), false);
  });
});

describe("readSetConfig", () => {
  it("reads s3cab's folder, dropping comment and blank lines in dirs.txt", async () => {
    // The remote dirs.txt mirrors the local one, so a commented-out directory
    // must not come back as a literal `# …` path for `takeover` to walk.
    remoteText = {
      "s3://b/.s3cab/sets/photos/dirs.txt":
        "# C:\\Retired\n\nC:\\Photos\n  # indented note\n",
    };

    assert.deepEqual(await readSetConfig("b", "photos"), {
      dirs: ["C:\\Photos"],
      exclude: undefined,
    });
  });
});
