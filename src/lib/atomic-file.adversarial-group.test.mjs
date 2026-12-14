import assert from "node:assert/strict";
import { chmodSync, chownSync, lstatSync, writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Readable } from "node:stream";
import { writeFileAtomic } from "./atomic-file.mjs";

// An overwritten file keeps its permission bits, but the file that carries them
// is a new one: its group is the restoring user's own (or the folder's, where
// that is set-group-ID), not the group the bits were given to.
//
// Under the system temp folder, not test/: on WSL the checkout is a Windows
// drive, which holds neither modes nor groups.

const posix = process.platform !== "win32";
// A group this user is in besides their own, to share a file with.
const shared = posix
  ? process.getgroups?.().find((gid) => gid !== process.getgid?.())
  : undefined;

describe("writeFileAtomic over a file shared with a group", () => {
  it(
    "leaves the group's bits with that group",
    {
      skip:
        shared === undefined ? "needs a POSIX user in a second group" : false,
      todo: "proposals/bugs.md: an overwritten file keeps its group's permission bits but not its group",
    },
    async (t) => {
      await using dir = await mkdtempDisposable(join(tmpdir(), "s3cab-group-"));
      const dest = join(dir.path, "shared.txt");
      writeFileSync(dest, "old");
      try {
        chownSync(dest, -1, /** @type {number} */ (shared));
      } catch {
        // A folder that refuses a group change; the check below skips.
      }
      chmodSync(dest, 0o640);
      const before = lstatSync(dest);
      // The state the defect needs: the file is the second group's, and the
      // folder doesn't hand its own group on.
      const handsGroupOn = (lstatSync(dir.path).mode & 0o2000) !== 0;
      if (before.gid !== shared || handsGroupOn) {
        t.skip(
          "needs a temp folder that takes a group change and isn't set-group-ID",
        );
        return;
      }

      await writeFileAtomic(dest, Readable.from(["new"]));

      const after = lstatSync(dest);
      const groupBits = (after.mode & 0o070).toString(8).padStart(3, "0");
      assert.ok(
        after.gid === before.gid || (after.mode & 0o070) === 0,
        `the file was group ${before.gid}'s to read; it is now group ${after.gid}'s, mode bits ${groupBits}`,
      );
    },
  );
});
