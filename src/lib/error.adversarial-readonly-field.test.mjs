import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposable } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { redactEchoedCredentials } from "./error.mjs";

/** @import { Server } from "node:http" */
/** @import { AddressInfo } from "node:net" */

// A reply that isn't S3's error XML — here an error page that lists the
// request's headers, as an echo backend or a debugging proxy does — makes the
// SDK keep the body on the error as `$responseBodyText`, a read-only field. The
// redactor finds the token header in it and assigns.
describe("redactEchoedCredentials, a reply the SDK can't parse", () => {
  const TOKEN = "IQoJb3JpZ2luX2VjEXAMPLETOKEN";
  const OPEN = {
    todo: "proposals/bugs.md: an error reply the SDK can't parse that shows a token header crashes s3cab's error report",
  };
  /** @type {Server} */
  let server;
  let endpoint = "";

  before(async () => {
    server = createServer((request, response) => {
      request.resume();
      response.writeHead(400, { "content-type": "text/html" });
      response.end(
        `<html><body><h1>Bad request</h1><hr><pre>` +
          Object.entries(request.headers)
            .map(([name, value]) => `${name}:${value}`)
            .join("\n") +
          `</pre></body></html>`,
      );
    });
    await new Promise((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve(undefined)),
    );
    const { port } = /** @type {AddressInfo} */ (server.address());
    endpoint = `http://127.0.0.1:${port}`;
  });
  after(() => server.close());

  it(
    "doesn't throw on the SDK's read-only $responseBodyText",
    OPEN,
    async () => {
      const client = new S3Client({
        region: "us-east-1",
        endpoint,
        forcePathStyle: true,
        maxAttempts: 1,
        credentials: {
          accessKeyId: "ASIAEXAMPLE",
          secretAccessKey: "secret",
          sessionToken: TOKEN,
        },
      });
      /** @type {any} */
      let cause;
      try {
        await client.send(new GetObjectCommand({ Bucket: "b", Key: "k" }));
      } catch (error) {
        cause = error;
      } finally {
        client.destroy();
      }
      // The state the defect needs: the reply's text, token header and all, on a
      // field that can't be assigned.
      assert.match(cause.$responseBodyText, /x-amz-security-token:/);
      assert.equal(
        Object.getOwnPropertyDescriptor(cause, "$responseBodyText")?.writable,
        false,
      );

      assert.doesNotThrow(() =>
        redactEchoedCredentials(new Error("translated", { cause })),
      );
    },
  );

  for (const debug of ["", "1"]) {
    it(
      `the CLI still reports the request's own failure${debug ? ", under S3CAB_DEBUG too" : ""}`,
      OPEN,
      async () => {
        await using dir = await mkdtempDisposable(join("test", ".tmp"));
        const child = spawn(
          process.execPath,
          ["src/s3cab.mjs", "hashes", "some-bucket"],
          {
            env: {
              ...process.env,
              HOME: dir.path,
              USERPROFILE: dir.path,
              // Either, exported in the shell, would keep the child from the
              // server: the first names another home, the second another
              // sign-in.
              S3CAB_HOME: join(dir.path, ".s3cab"),
              S3CAB_RA: "",
              S3CAB_DEBUG: debug,
              AWS_PROFILE: "",
              AWS_ENDPOINT_URL: endpoint,
              AWS_ENDPOINT_URL_S3: endpoint,
              AWS_REGION: "us-east-1",
              AWS_MAX_ATTEMPTS: "1",
              AWS_ACCESS_KEY_ID: "ASIAEXAMPLE",
              AWS_SECRET_ACCESS_KEY: "secret",
              AWS_SESSION_TOKEN: TOKEN,
            },
          },
        );
        let stderr = "";
        child.stderr.setEncoding("utf8").on("data", (chunk) => {
          stderr += chunk;
        });
        await once(child, "close");

        assert.ok(!stderr.includes(TOKEN), "the token is printed");
        assert.doesNotMatch(stderr, /TypeError: Cannot assign to read only/);
        assert.match(stderr, /^ERROR: /m);
      },
    );
  }
});
