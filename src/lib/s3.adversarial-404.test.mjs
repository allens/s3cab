import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { listLocks } from "./locks.mjs";
import { getText } from "./s3.mjs";
import { assertHeld, formatInfo } from "./set-marker.mjs";

/** @import { Server } from "node:http" */
/** @import { AddressInfo } from "node:net" */

// The real s3.mjs and the real SDK against a local server, for the readers
// that count a miss by the error's name (`isObjectNotFound`): the SDK gives a
// 404 with no S3 error code the name `NotFound` itself, whatever sent it.

const BUCKET = "bucket";
const LOCK_KEY = "locks/upload-20261204T101500.000Z";

/** A 404 with S3's error body. */
const s3Error = (/** @type {string} */ code) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n` +
  `<Error><Code>${code}</Code><Message>${code}</Message></Error>`;

/** 404s no S3 store sent as "no such key": nothing says the object is gone. */
const NOT_THE_STORES = [
  { what: "no body", type: "application/octet-stream", body: "" },
  {
    what: "a well-formed HTML page",
    type: "text/html",
    body:
      `<!DOCTYPE HTML PUBLIC "-//IETF//DTD HTML 2.0//EN">\n<html><head>\n` +
      `<title>404 Not Found</title>\n</head><body>\n<h1>Not Found</h1>\n` +
      `<p>The requested URL was not found on this server.</p>\n</body></html>\n`,
  },
  {
    what: "an XML error with no code",
    type: "application/xml",
    body: `<?xml version="1.0"?>\n<Error><Message>no route</Message></Error>`,
  },
];

const OPEN = {
  todo: 'proposals/bugs.md: a 404 that no store sent still reads as "gone"',
};

describe("a 404 that isn't the store's own, at the name-keyed readers", () => {
  /** @type {Server} */
  let server;
  /** What a GET is answered with. */
  let answer = { status: 404, type: "application/xml", body: "" };
  /** @type {NodeJS.ProcessEnv} */
  let savedEnv;

  before(async () => {
    server = createServer((request, response) => {
      request.resume();
      // The one LIST these tests make: `locks/` holds one upload lock.
      if (request.url?.includes("list-type=2")) {
        response.writeHead(200, { "content-type": "application/xml" });
        response.end(
          `<?xml version="1.0" encoding="UTF-8"?>\n` +
            `<ListBucketResult><Name>${BUCKET}</Name><Prefix>locks/</Prefix>` +
            `<KeyCount>1</KeyCount><MaxKeys>1000</MaxKeys>` +
            `<IsTruncated>false</IsTruncated><Contents><Key>${LOCK_KEY}</Key>` +
            `<LastModified>2026-12-04T10:15:00.000Z</LastModified>` +
            `<ETag>&quot;0&quot;</ETag><Size>90</Size></Contents>` +
            `</ListBucketResult>`,
        );
        return;
      }
      response.writeHead(answer.status, { "content-type": answer.type });
      response.end(answer.body);
    });
    await new Promise((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve(undefined)),
    );
    const { port } = /** @type {AddressInfo} */ (server.address());
    savedEnv = { ...process.env };
    // s3.mjs builds its one client on first use, from the environment.
    delete process.env.AWS_PROFILE;
    delete process.env.AWS_SESSION_TOKEN;
    delete process.env.S3CAB_RA;
    delete process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS;
    process.env.AWS_ENDPOINT_URL_S3 = `http://127.0.0.1:${port}`;
    process.env.AWS_ACCESS_KEY_ID = "test";
    process.env.AWS_SECRET_ACCESS_KEY = "test";
  });

  after(async () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, savedEnv);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  });

  it("control: NoSuchKey is no object, NoSuchBucket and nginx's page are errors", async () => {
    answer = {
      status: 404,
      type: "application/xml",
      body: s3Error("NoSuchKey"),
    };
    assert.equal(
      await getText(`s3://${BUCKET}/snapshots/photos.info`),
      undefined,
    );

    answer = {
      status: 404,
      type: "application/xml",
      body: s3Error("NoSuchBucket"),
    };
    await assert.rejects(getText(`s3://${BUCKET}/snapshots/photos.info`));

    answer = {
      status: 404,
      type: "text/html",
      body: "<html>\r\n<body>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>\r\n",
    };
    await assert.rejects(getText(`s3://${BUCKET}/snapshots/photos.info`));
  });

  for (const { what, type, body } of NOT_THE_STORES) {
    it(
      `getText doesn't read a 404 with ${what} as "no object"`,
      OPEN,
      async () => {
        answer = { status: 404, type, body };
        await assert.rejects(
          getText(`s3://${BUCKET}/snapshots/photos.info`),
          `a 404 with ${what} read as "the bucket has no such object"`,
        );
      },
    );
  }

  it(
    "one 404 with no body on the marker read doesn't cost this machine its claim",
    OPEN,
    async () => {
      await using dir = await mkdtempDisposable(join("test", ".tmp"));
      const claimPath = join(dir.path, "claim");
      writeFileSync(
        claimPath,
        formatInfo({
          owner: "me@laptop",
          claimed: "2026-12-01T09:00:00.000Z",
          created: "2026-12-01T09:00:00.000Z",
        }),
      );

      answer = { status: 404, type: "application/octet-stream", body: "" };
      // Refusing the backup is fine: nothing said who holds the set.
      await assertHeld(BUCKET, "photos", claimPath).catch(() => {});

      assert.ok(
        existsSync(claimPath),
        "the claim file is deleted, so every later backup is refused until a takeover",
      );
    },
  );

  it("control: a 404 NoSuchBucket on the marker read leaves the claim", async () => {
    await using dir = await mkdtempDisposable(join("test", ".tmp"));
    const claimPath = join(dir.path, "claim");
    writeFileSync(
      claimPath,
      formatInfo({
        owner: "me@laptop",
        claimed: "2026-12-01T09:00:00.000Z",
        created: "2026-12-01T09:00:00.000Z",
      }),
    );

    answer = {
      status: 404,
      type: "application/xml",
      body: s3Error("NoSuchBucket"),
    };
    await assert.rejects(assertHeld(BUCKET, "photos", claimPath));

    assert.ok(existsSync(claimPath));
  });

  it("control: a lock the bucket lists, and can be read, is seen", async () => {
    answer = {
      status: 200,
      type: "application/octet-stream",
      body: "COMMAND=backup\nBY=me@laptop\nOS=linux\nPID=4242\nSTARTED=2026-12-04T10:15:00.000Z\n",
    };
    const locks = await listLocks(BUCKET);

    assert.deepEqual(
      locks.map(({ id, pid }) => ({ id, pid })),
      [{ id: LOCK_KEY.slice("locks/".length), pid: 4242 }],
    );
  });

  it(
    "a lock the bucket lists is still a lock when its read gets a 404 with no body",
    OPEN,
    async () => {
      answer = { status: 404, type: "application/octet-stream", body: "" };
      const locks = await listLocks(BUCKET).catch(() => "refused");

      assert.notDeepEqual(
        locks,
        [],
        `'${LOCK_KEY}' is listed, and no store said it was gone, yet no lock is seen`,
      );
    },
  );
});
