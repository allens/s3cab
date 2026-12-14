import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { useTempHome } from "../../test/helpers/temp-home.mjs";
import { credentialsUsed, resolveCredentials } from "./auth.mjs";
import { updateEnvFile } from "./env-file.mjs";
import { loadSet } from "./env.mjs";
import { writeSet } from "./sets.mjs";

/** @import { AddressInfo } from "node:net" */

// A set's profile replaces only AWS_PROFILE, so the rest of the chain still
// reads the machine: here the container credentials a CI job, an ECS task or an
// EKS pod is handed (an EC2 instance role is the same link of the chain). A set
// profile that yields nothing falls through to them.
//
// One case per file: auth.mjs builds its chain once (auth.shell-keys.test.mjs).

const mkTmpDir = async () => mkdtempDisposable(join("test", ".tmp"));

const MACHINE_KEY = "ASIAMACHINEMACHINE00";

/** @type {NodeJS.ProcessEnv} */
let savedEnv;
beforeEach(() => {
  savedEnv = { ...process.env };
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("AWS_")) {
      delete process.env[name];
    }
  }
  // Exported in the shell, it picks the sign-in ahead of the whole chain.
  delete process.env.S3CAB_RA;
  mock.method(console, "warn", () => {});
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

describe("a set whose profile isn't in the AWS config", () => {
  it(
    "has no credentials, whatever role the machine itself holds",
    {
      todo: "proposals/bugs.md: a set whose profile isn't in the AWS config signs in with the machine's own role",
    },
    async () => {
      await using dir = await mkTmpDir();
      useTempHome(dir.path);
      // The machine: a role of its own, served the way a container's is.
      const server = createServer((request, response) => {
        request.resume();
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            AccessKeyId: MACHINE_KEY,
            SecretAccessKey: "machine-secret",
            Token: "machine-token",
            Expiration: new Date(Date.now() + 3_600_000).toISOString(),
          }),
        );
      });
      await new Promise((resolve) =>
        server.listen(0, "127.0.0.1", () => resolve(undefined)),
      );
      try {
        const { port } = /** @type {AddressInfo} */ (server.address());
        process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI = `http://127.0.0.1:${port}/role`;
        // The AWS config: other profiles, not the set's.
        const credentials = join(dir.path, "credentials");
        writeFileSync(
          credentials,
          "[other]\naws_access_key_id = AKIAOTHEROTHEROTHER0\naws_secret_access_key = other-secret\n",
        );
        process.env.AWS_SHARED_CREDENTIALS_FILE = credentials;
        process.env.AWS_CONFIG_FILE = join(dir.path, "no-config");
        // The set: a profile, as `provider --profile` saves it.
        const { envPath } = writeSet("photos", {
          dirs: [dir.path],
          bucket: "b",
        });
        updateEnvFile(envPath, { AWS_PROFILE: "work" });

        loadSet("photos");
        const outcome = await resolveCredentials().then(
          ({ accessKeyId }) =>
            `signed in with ${accessKeyId}, while s3cab reports: ${credentialsUsed()}`,
          (/** @type {Error} */ error) => error.message,
        );

        assert.match(
          outcome,
          /uses AWS profile 'work', but it isn't in your AWS/,
        );
      } finally {
        server.closeAllConnections();
        server.close();
      }
    },
  );
});
