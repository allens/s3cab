import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  ListMultipartUploadsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import {
  bucketVersioning,
  clientConfig,
  customEndpoint,
  deleteObject,
  getStream,
  objectExists,
  putFile,
} from "../../src/lib/s3.mjs";
import { bucket } from "../helpers/integration.mjs";

/** @import { Readable } from "node:stream" */

// putFile's multipart path and the versioning read against real S3 (S3 test
// strategy, ADR-0019). The
// loopback fake in src/lib/s3.test.mjs pins what requests lib-storage makes; a
// fake can't prove *S3's* answers — that a multipart body lands intact, that a
// HEAD skip means what we think, that parts-in-flight are invisible to HEAD —
// so those live here. Everything under a unique content-addressed key, deleted
// in teardown, mirroring upload.test.mjs's hygiene.

const endpoint = await customEndpoint();

/** Must match s3.mjs's private `partSize` — the multipart threshold. */
const PART_SIZE = 16 * 1024 * 1024;

/**
 * SHA-256 of a fully-read stream, so a round-trip is checked by content, not
 * just presence.
 * @param {Readable} stream
 * @returns {Promise<string>}
 */
async function sha256(stream) {
  const hash = createHash("sha256");
  for await (const chunk of stream) {
    hash.update(/** @type {Buffer} */ (chunk));
  }
  return hash.digest("hex");
}

describe("putFile multipart (real bucket)", () => {
  /** @type {string} */
  let dir;
  /** @type {string} */
  let file;
  /** @type {Buffer} */
  let content;
  /** @type {string} Content hash — the object key, as putObject would key it. */
  let hash;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "s3cab-it-multipart-"));
    file = join(dir, "multipart.bin");
    // PART_SIZE + 1: the smallest true multipart body (two parts; the second is
    // one byte). Random content → a unique hash, so the shared store stays
    // isolated from other runs and teardown deletes exactly what we made.
    content = Buffer.concat([randomBytes(PART_SIZE), randomBytes(1)]);
    hash = createHash("sha256").update(content).digest("hex");
    writeFileSync(file, content);
  });

  after(() => rmSync(dir, { recursive: true, force: true }));

  it("uploads, HEAD-skips a re-upload, and force-overwrites — bytes intact", async () => {
    const uri = `s3://${bucket}/objects/${hash}`;
    try {
      // Absent → the full multipart choreography runs and the object lands.
      const wrote = await putFile(file, uri, { noClobber: true });
      assert.equal(wrote, true);

      // The round trip is content-true: what S3 assembled from the parts is
      // byte-for-byte what we hashed locally (design #1's whole premise).
      assert.equal(await sha256(await getStream(uri)), hash);

      // Present + no-clobber → skipped. At multipart size that answer comes
      // from the HEAD preflight — the real bucket confirming a skip, not a fake.
      const again = await putFile(file, uri, { noClobber: true });
      assert.equal(again, false);

      // Force (no noClobber) → the overwrite is accepted, even though present.
      const forced = await putFile(file, uri, {});
      assert.equal(forced, true);
      assert.equal(await sha256(await getStream(uri)), hash);
    } finally {
      await deleteObject(uri);
    }
  });

  it("stores nothing when the streamed bytes mismatch `sha256` (the C1 guard)", async () => {
    // The mid-transfer-mutation shape, arranged statically: the file on disk
    // already differs from the digest the caller recorded for it. putFile hashes
    // the bytes it actually streams and compares before the upload completes, so
    // a later backup's conditional PUT never finds the wrong bytes under the key.
    // Both sizes: a single PUT that is never sent, and a multipart upload that is
    // aborted, leaving no parts behind either.
    const smallFile = join(dir, "mismatch.bin");
    const smallContent = randomBytes(1024);
    writeFileSync(smallFile, smallContent);
    const recorded = createHash("sha256")
      .update(Buffer.concat([smallContent, Buffer.from("stale")]))
      .digest("hex");
    const uri = `s3://${bucket}/objects/${recorded}`;
    const client = new S3Client(clientConfig(endpoint));
    try {
      for (const sent of [smallFile, file]) {
        await assert.rejects(
          putFile(sent, uri, { noClobber: true, sha256: recorded }),
          { name: "ContentMismatchError" },
        );
        assert.equal(await objectExists(uri), false, `no object from ${sent}`);
        const { Uploads = [] } = await client.send(
          new ListMultipartUploadsCommand({
            Bucket: bucket,
            Prefix: `objects/${recorded}`,
          }),
        );
        assert.deepEqual(Uploads, [], `no unfinished upload from ${sent}`);
      }

      // And the honest digest still uploads — the guard rejects mismatches,
      // not the feature.
      const trueHash = createHash("sha256").update(smallContent).digest("hex");
      const trueUri = `s3://${bucket}/objects/${trueHash}`;
      try {
        const wrote = await putFile(smallFile, trueUri, {
          noClobber: true,
          sha256: trueHash,
        });
        assert.equal(wrote, true);
        assert.equal(await sha256(await getStream(trueUri)), trueHash);
      } finally {
        await deleteObject(trueUri);
      }
    } finally {
      client.destroy();
      // Absent unless the guard failed.
      await deleteObject(uri).catch(() => {});
    }
  });

  it("an incomplete multipart upload is not 'present' — the object still uploads fully", async () => {
    // Seed the failure-mode remnant directly through the SDK: a Create +
    // one uploaded part, never Completed — what an interrupted backup leaves
    // behind. Parts-in-flight must be invisible (HEAD 404s) or a resumed backup
    // would "skip" an object that was never actually stored.
    const uri = `s3://${bucket}/objects/${hash}`;
    const client = new S3Client(clientConfig(endpoint));
    const { UploadId } = await client.send(
      new CreateMultipartUploadCommand({
        Bucket: bucket,
        Key: `objects/${hash}`,
      }),
    );
    try {
      await client.send(
        new UploadPartCommand({
          Bucket: bucket,
          Key: `objects/${hash}`,
          UploadId,
          PartNumber: 1,
          Body: content.subarray(0, 1024),
        }),
      );

      const wrote = await putFile(file, uri, { noClobber: true });
      assert.equal(wrote, true, "seeded parts must not read as present");
      assert.equal(await sha256(await getStream(uri)), hash);
    } finally {
      // Abort the seeded upload — orphaned parts are billed until aborted.
      await client
        .send(
          new AbortMultipartUploadCommand({
            Bucket: bucket,
            Key: `objects/${hash}`,
            UploadId,
          }),
        )
        .catch(() => {});
      await deleteObject(uri);
      client.destroy();
    }
  });

  it("aborts the upload another writer beats to completion — no parts left", async (t) => {
    // Two writers sending the same content: the other's PUT lands after this
    // one's HEAD preflight, so S3 refuses only the CompleteMultipartUpload, with
    // every part already sent, and leaves the upload open.
    const raced = randomBytes(PART_SIZE + 1);
    const racedHash = createHash("sha256").update(raced).digest("hex");
    const racedFile = join(dir, "raced.bin");
    writeFileSync(racedFile, raced);
    const Key = `objects/${racedHash}`;
    const uri = `s3://${bucket}/${Key}`;
    const other = new S3Client(clientConfig(endpoint));
    const send = /** @type {(...args: any[]) => Promise<any>} */ (
      S3Client.prototype.send
    );
    t.mock.method(
      S3Client.prototype,
      "send",
      /** @this {S3Client} @param {any[]} args */
      async function (...args) {
        if (
          this !== other &&
          args[0] instanceof CompleteMultipartUploadCommand
        ) {
          await other.send(
            new PutObjectCommand({ Bucket: bucket, Key, Body: raced }),
          );
        }
        return send.apply(this, args);
      },
    );
    try {
      const wrote = await putFile(racedFile, uri, { noClobber: true });
      assert.equal(wrote, false);
      const { Uploads = [] } = await other.send(
        new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: Key }),
      );
      assert.deepEqual(Uploads, [], "no unfinished upload left behind");
    } finally {
      try {
        // What a failing run leaves open is billed until aborted.
        const { Uploads = [] } = await other.send(
          new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: Key }),
        );
        for (const { UploadId } of Uploads) {
          await other
            .send(
              new AbortMultipartUploadCommand({
                Bucket: bucket,
                Key,
                UploadId,
              }),
            )
            .catch(() => {});
        }
        await deleteObject(uri);
      } finally {
        other.destroy();
      }
    }
  });
});

describe("bucketVersioning (real bucket)", () => {
  it("reads the bucket's state under the test identity's grant", async () => {
    const versioning = await bucketVersioning(bucket);
    assert.ok(
      ["enabled", "suspended", "never-enabled"].includes(versioning.state),
      `unexpected answer: ${JSON.stringify(versioning)}`,
    );
  });
});
