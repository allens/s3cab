import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  authNotice,
  bucketPolicy,
  bucketVersioning,
  clientConfig,
  customEndpoint,
  formatUploadProgress,
  getText,
  isAnyNotFound,
  isNetworkError,
  isObjectNotFound,
  isPreconditionFailed,
  networkRetryDelay,
  putFile,
  putObjectParams,
  putText,
  requestErrorRelay,
} from "./s3.mjs";

/** @import { S3ClientConfig } from "@aws-sdk/client-s3" */
/** @import { Server } from "node:http" */
/** @import { AddressInfo } from "node:net" */
/** @import { TestContext } from "node:test" */

// Always-on, no-bucket guard for the non-AWS request shaping: an upload through a
// custom endpoint must carry NO data-integrity checksum trailer, NO server-side
// encryption, and NO storage-class header (several S3-compatible providers reject
// them — docs/design/s3-provider-compatibility.md Finding 3). The gating lives in two
// places — clientConfig() (checksum mode) and putObjectParams() (SSE/storage-class)
// — and only manifests in the *outgoing request*, so we capture the request the SDK
// would put on the wire rather than asserting an upload "succeeds" (a trailer-tolerant
// provider would pass that vacuously — see docs/design/testing.md, the request-shaping row).

/**
 * Send `command` through a client built from `config` plus a capturing
 * requestHandler (static creds, no network), and return the serialized HTTP
 * request the SDK would have sent.
 * @param {S3ClientConfig} config
 * @param {PutObjectCommand} command
 * @returns {Promise<any>}
 */
async function captureRequest(config, command) {
  /** @type {any} */
  let captured;
  /** @type {any} */
  const requestHandler = {
    async handle(/** @type {any} */ request) {
      captured = request;
      return {
        response: {
          statusCode: 200,
          headers: { etag: '"test"' },
          body: undefined,
        },
      };
    },
    updateHttpClientConfig() {},
    httpHandlerConfigs() {
      return {};
    },
  };
  const client = new S3Client({
    ...config,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    requestHandler,
  });
  await client.send(command);
  return captured;
}

/**
 * The lowercased `x-amz-*` header names on a captured request.
 * @param {any} request
 * @returns {string[]}
 */
const amzHeaders = (request) =>
  Object.keys(request.headers)
    .map((h) => h.toLowerCase())
    .filter((h) => h.startsWith("x-amz-"));

const ENDPOINT_VARS = [
  "AWS_ENDPOINT_URL_S3",
  "AWS_ENDPOINT_URL",
  "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS",
];

/** @type {Record<string, string | undefined>} */
let savedEnv;

beforeEach(() => {
  // Start each test from a known no-endpoint state, restoring the host's env after.
  savedEnv = {};
  for (const v of ENDPOINT_VARS) {
    savedEnv[v] = process.env[v];
    delete process.env[v];
  }
});

afterEach(() => {
  for (const v of ENDPOINT_VARS) {
    if (savedEnv[v] === undefined) {
      delete process.env[v];
    } else {
      process.env[v] = savedEnv[v];
    }
  }
});

/**
 * Capture the PutObject request that `putFile` would send through `endpoint`,
 * built from the real `clientConfig()` + `putObjectParams()`. `putObjectParams`
 * is pure (putFile supplies the Body stream), so the test needs no real file; a
 * small string Body lets the raw command serialize cleanly, and the header gating
 * under test is independent of the body.
 * @param {string} [endpoint] - None means AWS.
 * @returns {Promise<any>}
 */
function putRequest(endpoint) {
  const params = putObjectParams("s3://bucket/key", {
    noClobber: false,
    endpoint,
  });
  return captureRequest(
    clientConfig(endpoint),
    new PutObjectCommand({ ...params, Body: "hello" }),
  );
}

// The timeouts, asserted by *behaviour* (ADR-0065). A server that accepts the request
// and then goes silent is precisely the half-open link the timeouts exist for, and the
// only way to tell an idle timeout that kills the request from one that merely logs a
// warning and lets it hang. Loopback only; no bucket, no network.
//
// This suite used to assert the *values* ("both timeouts are set and non-zero") — which
// is exactly how the bug it now guards shipped: `requestTimeout` was non-zero the whole
// time, and never once broke a hang.

describe("clientConfig request timeouts", () => {
  /** @type {Server} */
  let server;

  /** Long enough that only a genuine hang trips it, next to the 500 ms below. */
  const HANG_GUARD_MS = 5_000;

  before(async () => {
    // Accept the connection, drain the request, then never answer — the silence
    // has to come *after* a fully received request, or the socket goes idle for
    // the wrong reason. Left undrained, a body bigger than the socket buffer
    // would stall on write backpressure instead, which trips the same timeout
    // and would pass this test for a scenario it doesn't describe.
    server = createServer((request) => request.resume());
    await new Promise((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve(undefined)),
    );
  });

  after(async () => {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  });

  it("fails a silent connection instead of hanging on it", async () => {
    const { port } = /** @type {AddressInfo} */ (server.address());
    // Production's own handler options, with every duration cut to keep the test
    // quick. Taking the *keys* from clientConfig() is the point: switch back to
    // `requestTimeout` — which only warns — and this fails here rather than in
    // someone's backup.
    const options = /** @type {Record<string, unknown>} */ (
      clientConfig().requestHandler
    );
    const requestHandler = Object.fromEntries(
      Object.entries(options).map(([option, value]) => [
        option,
        typeof value === "number" ? 500 : value,
      ]),
    );
    const client = new S3Client({
      ...clientConfig(),
      requestHandler,
      endpoint: `http://127.0.0.1:${port}`,
      forcePathStyle: true,
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
      // One shot: we're asserting the timeout fires at all, not the retry policy.
      maxAttempts: 1,
    });
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let guard;
    const hang = new Promise((_, reject) => {
      guard = setTimeout(
        () => reject(new Error("the request hung: no idle timeout ever fired")),
        HANG_GUARD_MS,
      );
    });
    const put = new PutObjectCommand({
      Bucket: "bucket",
      Key: "key",
      Body: "hello",
    });
    try {
      await assert.rejects(
        () => Promise.race([client.send(put), hang]),
        { name: "TimeoutError" },
        "a silent connection must raise a TimeoutError, not hang",
      );
    } finally {
      clearTimeout(guard);
      client.destroy();
    }
  });

  it("caps the connection phase as well", () => {
    // No behavioural twin for this one: a connect that never completes needs a
    // blackholed address, which isn't hermetic. Non-zero is the invariant — zero
    // or undefined is the SDK default that waits forever.
    const requestHandler = /** @type {{ connectionTimeout?: number }} */ (
      clientConfig().requestHandler
    );
    assert.ok(
      Number.isFinite(requestHandler?.connectionTimeout) &&
        Number(requestHandler.connectionTimeout) > 0,
      `connectionTimeout must be a positive number, got ${requestHandler?.connectionTimeout}`,
    );
  });
});

// Connection *reuse*, and the bound on it (ADR-0091) — asserted by behaviour for
// the same reason the timeouts above are. The fault it guards: S3 closes an idle
// connection from its end, and when that close goes unheard (a firewall or NAT
// dropping the flow) the socket sits in the pool looking usable, so writing to it
// goes unanswered until the 30 s socket timeout. Only a connection count can see
// whether an idle socket was handed out again, so only a connection count can
// guard it.
describe("clientConfig connection reuse", () => {
  /** @type {Server} */
  let server;
  /** @type {number} TCP connections the server has accepted this test. */
  let connections;

  /** The bound under test. Short enough for a unit test; the production value is
   * asserted separately below. */
  const IDLE_MS = 200;
  /** How long to leave a socket idle. Longer than IDLE_MS, and far under Node's
   * own 5 s server-side `keepAliveTimeout` — were the gap itself what closed the
   * connection, both arms would pass and the test would prove nothing. */
  const GAP_MS = 600;

  /** How long the server sits on a request for the slow key, comfortably past
   * IDLE_MS so an agent bound that leaked onto a live request would fire. */
  const SLOW_REPLY_MS = 600;

  before(async () => {
    server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        const reply = () => {
          response.writeHead(200, {
            ETag: '"d41d8cd98f00b204e9800998ecf8427e"',
          });
          response.end();
        };
        if (request.url?.includes("slow")) {
          setTimeout(reply, SLOW_REPLY_MS);
        } else {
          reply();
        }
      });
    });
    server.on("connection", () => {
      connections += 1;
    });
    await new Promise((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve(undefined)),
    );
  });

  after(async () => {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  });

  beforeEach(() => {
    connections = 0;
  });

  /**
   * Production's own config with one duration replaced, so what runs is the
   * option `clientConfig()` actually ships rather than a shape invented here.
   * @param {number} idleMs
   * @returns {S3Client}
   */
  const clientIdlingFor = (idleMs) => {
    const { port } = /** @type {AddressInfo} */ (server.address());
    const config = clientConfig();
    return new S3Client({
      ...config,
      requestHandler: {
        .../** @type {Record<string, unknown>} */ (config.requestHandler),
        httpAgent: { timeout: idleMs },
      },
      endpoint: `http://127.0.0.1:${port}`,
      forcePathStyle: true,
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
      // One shot: this is about which socket carries the request, not retries.
      maxAttempts: 1,
    });
  };

  const put = () =>
    new PutObjectCommand({ Bucket: "bucket", Key: "key", Body: "hello" });

  it("reuses a pooled connection for back-to-back requests", async () => {
    const client = clientIdlingFor(IDLE_MS);
    try {
      await client.send(put());
      await client.send(put());
      assert.equal(connections, 1, "keep-alive must still pool a warm socket");
    } finally {
      client.destroy();
    }
  });

  it("discards a connection that has sat idle past the bound", async () => {
    const client = clientIdlingFor(IDLE_MS);
    try {
      await client.send(put());
      await delay(GAP_MS);
      await client.send(put());
      assert.equal(
        connections,
        2,
        "an idle socket must be thrown away, not handed out again",
      );
    } finally {
      client.destroy();
    }
  });

  it("keeps it across the same gap when the bound is long", async () => {
    // The control. Same server, same gap, only the bound changed — without it the
    // test above would pass just as well if the *server* had done the closing,
    // which would make the option under test inert and the suite none the wiser.
    const client = clientIdlingFor(60_000);
    try {
      await client.send(put());
      await delay(GAP_MS);
      await client.send(put());
      assert.equal(connections, 1, "only the bound should close a warm socket");
    } finally {
      client.destroy();
    }
  });

  it("leaves a request in flight alone, however long it takes", async () => {
    // The invariant the whole change rests on, and the one whose failure would be
    // expensive: the bound must govern *idle* sockets only. Node applies the
    // agent's timeout to the socket when it creates it, and the handler installs
    // its own per-request one over the top — after a 3 s deferral, so for the
    // first three seconds of every request the agent's value is the live one.
    // Were a live socket destroyed on that timer, a 10 s bound would abort any
    // upload whose reads stall longer than that — routine on the Cloud Files
    // driver this work came from, and the reason ADR-0091 rejects shortening
    // `socketTimeout` instead.
    const client = clientIdlingFor(IDLE_MS);
    try {
      const slow = new PutObjectCommand({
        Bucket: "bucket",
        Key: "slow",
        Body: "hello",
      });
      await client.send(slow);
      assert.equal(connections, 1, "the request must survive its own duration");
    } finally {
      client.destroy();
    }
  });

  it("ships a bound for both schemes, in the range ADR-0091 argues for", () => {
    // The value half, and not redundant: the behavioural tests can only drive the
    // http agent (loopback TLS would need a certificate), while the https one is
    // what every real run uses. A bound on one and not the other would leave
    // production exactly as exposed as it was.
    //
    // A range, not the shipped number. Pinning 10 s would fail on any retune —
    // a change-detector, since nothing about 10 s versus 8 s is behaviour. The
    // range is where the argument lives: below a second the bound would start
    // discarding sockets between back-to-back parts, and past a minute it is
    // inert, because S3 closes an idle connection long before that (measured at
    // ~5 s, scripts/idle-socket-probe.mjs).
    const requestHandler =
      /** @type {{ httpAgent?: { timeout?: number }, httpsAgent?: { timeout?: number } }} */ (
        clientConfig().requestHandler
      );
    for (const scheme of /** @type {const} */ (["httpAgent", "httpsAgent"])) {
      const timeout = Number(requestHandler[scheme]?.timeout);
      assert.ok(
        timeout >= 1_000 && timeout <= 60_000,
        `${scheme} must bound idle sockets within 1–60 s, got ${timeout}`,
      );
    }
  });
});

// Each source the SDK takes an endpoint from. `customEndpoint` asks the SDK's
// internal hook, so these are what catch an SDK update that moves it: s3cab
// would otherwise take every endpoint for AWS.
describe("customEndpoint", () => {
  /** The SDK's other endpoint inputs; the file-wide hooks clear `ENDPOINT_VARS`. */
  const CONFIG_VARS = ["AWS_CONFIG_FILE", "AWS_PROFILE"];
  /** @type {Record<string, string | undefined>} */
  let saved;
  /** @type {string} */
  let dir;
  /** @type {string} */
  let configFile;

  beforeEach(() => {
    saved = Object.fromEntries(CONFIG_VARS.map((v) => [v, process.env[v]]));
    for (const v of CONFIG_VARS) {
      delete process.env[v];
    }
    // Never the real ~/.aws/config, and a new path each time: the SDK reads a
    // config file once per path and keeps it.
    dir = mkdtempSync(join(tmpdir(), "s3cab-endpoint-"));
    configFile = join(dir, "config");
    process.env.AWS_CONFIG_FILE = configFile;
  });

  afterEach(() => {
    for (const v of CONFIG_VARS) {
      if (saved[v] === undefined) {
        delete process.env[v];
      } else {
        process.env[v] = saved[v];
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("is none when nothing names one", async () => {
    assert.equal(await customEndpoint(), undefined);
  });

  it("takes AWS_ENDPOINT_URL_S3 over AWS_ENDPOINT_URL", async () => {
    process.env.AWS_ENDPOINT_URL_S3 = "https://s3-only.test";
    process.env.AWS_ENDPOINT_URL = "https://every-service.test";
    assert.equal(await customEndpoint(), "https://s3-only.test");
  });

  it("takes AWS_ENDPOINT_URL over the config file", async () => {
    writeFileSync(
      configFile,
      "[default]\nendpoint_url = https://config.test\n",
    );
    process.env.AWS_ENDPOINT_URL = "https://every-service.test";
    assert.equal(await customEndpoint(), "https://every-service.test");
  });

  it("skips an empty AWS_ENDPOINT_URL_S3, as the SDK does", async () => {
    process.env.AWS_ENDPOINT_URL_S3 = "";
    process.env.AWS_ENDPOINT_URL = "https://every-service.test";
    assert.equal(await customEndpoint(), "https://every-service.test");
  });

  it("takes endpoint_url from the profile in the config file", async () => {
    writeFileSync(
      configFile,
      "[default]\nendpoint_url = https://config.test\n",
    );
    assert.equal(await customEndpoint(), "https://config.test");
  });

  it("takes endpoint_url from the profile's services section", async () => {
    writeFileSync(
      configFile,
      "[profile work]\nservices = provider\n" +
        "[services provider]\ns3 =\n  endpoint_url = https://services.test\n",
    );
    process.env.AWS_PROFILE = "work";
    assert.equal(await customEndpoint(), "https://services.test");
  });

  it("is none under AWS_IGNORE_CONFIGURED_ENDPOINT_URLS, which the SDK obeys", async () => {
    writeFileSync(
      configFile,
      "[default]\nendpoint_url = https://config.test\n",
    );
    process.env.AWS_ENDPOINT_URL_S3 = "https://s3-only.test";
    process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS = "true";
    assert.equal(await customEndpoint(), undefined);
  });
});

describe("off-AWS upload request shaping (custom endpoint)", () => {
  const endpoint = "https://s3.example-provider.test";

  it("omits the integrity checksum, SSE, and storage-class headers", async () => {
    const request = await putRequest(endpoint);
    const headers = amzHeaders(request);

    assert.ok(
      !headers.some((h) => h.startsWith("x-amz-checksum-")),
      `unexpected checksum header off-AWS: ${headers.join(", ")}`,
    );
    assert.ok(
      !headers.includes("x-amz-sdk-checksum-algorithm"),
      `unexpected checksum-algorithm header off-AWS: ${headers.join(", ")}`,
    );
    assert.ok(
      // The checksum can ride as a trailer (streamed body) rather than an
      // x-amz-checksum-* header — assert that channel is clear too.
      !headers.includes("x-amz-trailer"),
      `unexpected checksum trailer off-AWS: ${headers.join(", ")}`,
    );
    assert.ok(
      !headers.includes("x-amz-server-side-encryption"),
      `unexpected SSE header off-AWS: ${headers.join(", ")}`,
    );
    assert.ok(
      !headers.includes("x-amz-storage-class"),
      `unexpected storage-class header off-AWS: ${headers.join(", ")}`,
    );
  });

  it("sends no x-amz-meta-* metadata at all", async () => {
    const request = await putRequest(endpoint);
    const headers = amzHeaders(request);
    // An object under objects/<sha256> is content, not a file: dedup shares it across
    // many paths, so per-file facts stamped here would name an arbitrary one of them.
    // They also can't survive the wire — HTTP headers are Latin-1 (see the non-ASCII
    // putFile test). The snapshot TSV is where per-file facts belong.
    assert.deepEqual(
      headers.filter((h) => h.startsWith("x-amz-meta-")),
      [],
    );
  });
});

describe("bucketPolicy", () => {
  it("scopes object actions to …/* and bucket actions to the bare bucket ARN", () => {
    const { Statement } = bucketPolicy("my-backups");
    const bucket = Statement.find((s) => s.Action.includes("s3:ListBucket"));
    const objects = Statement.find((s) => s.Action.includes("s3:GetObject"));
    assert.deepEqual(bucket?.Action, [
      "s3:ListBucket",
      "s3:GetBucketVersioning",
    ]);
    assert.deepEqual(bucket?.Resource, ["arn:aws:s3:::my-backups"]);
    assert.deepEqual(objects?.Resource, ["arn:aws:s3:::my-backups/*"]);
  });

  it("grants explicit soft-delete object verbs — never the s3:*Object wildcard", () => {
    const actions = bucketPolicy("my-backups").Statement.flatMap(
      (s) => s.Action,
    );
    assert.deepEqual([...actions].sort(), [
      "s3:AbortMultipartUpload",
      "s3:DeleteObject",
      "s3:GetBucketVersioning",
      "s3:GetObject",
      "s3:ListBucket",
      "s3:PutObject",
    ]);
    // The security seam: a wildcard would silently re-grant DeleteObjectVersion,
    // which the everyday key must never hold (it must not erase a version itself
    // — docs/adr/0033). Guard both the wildcard and the version verb.
    assert.ok(
      !actions.some((a) => a.includes("*")),
      `unexpected wildcard: ${actions}`,
    );
    assert.ok(
      !actions.includes("s3:DeleteObjectVersion"),
      "everyday policy must not grant DeleteObjectVersion",
    );
  });
});

describe("formatUploadProgress", () => {
  it("humanizes the byte counts rather than printing raw integers", () => {
    const { message } = formatUploadProgress(
      { loaded: 1000, total: 10000 },
      "photos/beach.jpg",
    );
    assert.match(message, /1\.0kB of 10\.0kB/);
    // Guards against the regression to raw integers ("1000 of 10000").
    assert.doesNotMatch(message, /\b1000\b/);
    assert.doesNotMatch(message, /\b10000\b/);
  });

  it("labels the line with the file path, not the object hash", () => {
    const { message } = formatUploadProgress(
      { loaded: 1000, total: 10000 },
      "photos/beach.jpg",
    );
    assert.match(message, /photos\/beach\.jpg/);
    // The content-addressed key is storage machinery, never shown to the user.
    assert.doesNotMatch(message, /s3:\/\//);
    assert.doesNotMatch(message, /objects\//);
  });

  it("leads with the fixed-width bar and trails with the variable path", () => {
    const { message } = formatUploadProgress(
      { loaded: 1000, total: 10000 },
      "photos/beach.jpg",
    );
    // Bar first (fixed 20 chars), path last: fixed columns lead so the bar edge
    // and byte counts stay aligned as paths vary from file to file.
    assert.match(message, /^[*.]{20} /);
    assert.match(message, /photos\/beach\.jpg$/);
    assert.ok(
      message.indexOf("kB") < message.indexOf("photos"),
      "byte counts must precede the trailing path",
    );
  });

  it("pads the byte columns so the path starts at a fixed column", () => {
    const small = formatUploadProgress({ loaded: 41, total: 41 }, "a.txt");
    const large = formatUploadProgress(
      { loaded: 176400, total: 176400 },
      "b.txt",
    );
    // A tiny "41B" file and a "176.4kB" file must put their paths in the same
    // column — the whole point of padding the size fields.
    assert.equal(
      small.message.indexOf("a.txt"),
      large.message.indexOf("b.txt"),
    );
  });

  it("stops the fill at full when a growing file sends more than its size", () => {
    const { message, fill } = formatUploadProgress(
      { loaded: 48 * 1024 * 1024, total: 32 * 1024 * 1024 },
      "capture.mp4",
    );
    assert.equal(fill, 20);
    assert.match(message, /^\*{20} /);
  });

  it("fills the bar proportionally when total is known", () => {
    const { fill } = formatUploadProgress(
      { loaded: 5, total: 10 },
      "photos/beach.jpg",
    );
    assert.equal(fill, 10); // half of the 20-char bar
  });
});

describe("authNotice", () => {
  it("reports the profile alone when no custom endpoint is set", () => {
    assert.equal(authNotice({ profile: "work" }), "Using AWS profile: work");
  });

  it("appends where the profile came from when a source is given", () => {
    assert.equal(
      authNotice({ profile: "work", profileSource: "your environment" }),
      "Using AWS profile: work (from your environment)",
    );
    assert.equal(
      authNotice({ profile: "work", profileSource: "set 'photos' config" }),
      "Using AWS profile: work (from set 'photos' config)",
    );
  });

  it("reports both profile and endpoint when both are set", () => {
    assert.equal(
      authNotice({ profile: "work", endpoint: "https://example.r2" }),
      "Using AWS profile: work, endpoint: https://example.r2",
    );
  });

  it("places the profile source before the endpoint when both are present", () => {
    assert.equal(
      authNotice({
        profile: "work",
        profileSource: "set 'photos' config",
        endpoint: "https://example.r2",
      }),
      "Using AWS profile: work (from set 'photos' config), endpoint: https://example.r2",
    );
  });

  it("reports the endpoint alone when there's no profile (keys-based)", () => {
    assert.equal(
      authNotice({ endpoint: "https://example.r2" }),
      "Using S3 endpoint: https://example.r2",
    );
  });

  it("reports Roles Anywhere, taking precedence over any profile/endpoint", () => {
    assert.equal(
      authNotice({ rolesAnywhere: true }),
      "Using Roles Anywhere (keyless)",
    );
    // RA routes to the cert signer, so profile/endpoint (even if hand-left in the
    // env) are irrelevant — the notice mirrors resolveCredentials' RA-first check.
    assert.equal(
      authNotice({
        rolesAnywhere: true,
        profile: "work",
        endpoint: "https://example.r2",
      }),
      "Using Roles Anywhere (keyless)",
    );
  });

  it("falls back to a generic line for default AWS credentials with no profile", () => {
    // Never silent: something must print before the first network request so a
    // slow first S3 call doesn't look hung (clig.dev responsiveness).
    assert.equal(authNotice({}), "Contacting the cloud…");
  });

  it("treats an empty profile as none", () => {
    assert.equal(authNotice({ profile: "" }), "Contacting the cloud…");
  });
});

describe("requestErrorRelay", () => {
  /** An error carrying the AWS-style `name` the SDK sets from the service code. */
  const named = (/** @type {string} */ name) =>
    Object.assign(new Error(`raw text for ${name}`), { name });

  /**
   * Run the relay over a `next` that throws `cause`, optionally with a request
   * input. A zero retry window keeps these tests about *translation* — a network
   * cause would otherwise be retried for the production two minutes first, which
   * is its own suite below.
   */
  const rejectWith = (
    /** @type {Error} */ cause,
    /** @type {any} */ input = {},
  ) =>
    requestErrorRelay({ windowMs: 0 })(async () => {
      throw cause;
    })({ input });

  // Each recognized code routes to its factory's message; the relay matches on
  // error.name (never HTTP status) and first match wins (ADR-0037).
  for (const { code, expect } of [
    { code: "ExpiredToken", expect: /Your AWS credentials have expired/ },
    {
      code: "TokenRefreshRequired",
      expect: /Your AWS credentials have expired/,
    },
    { code: "InvalidToken", expect: /rejected as invalid/ },
    { code: "InvalidAccessKeyId", expect: /rejected as invalid/ },
    { code: "InvalidSecurity", expect: /rejected as invalid/ },
    { code: "SignatureDoesNotMatch", expect: /signature mismatch/ },
    { code: "RequestTimeTooSkewed", expect: /clock is too far out of sync/ },
  ]) {
    it(`maps a request-time ${code} rejection to its actionable error`, async () => {
      const cause = named(code);
      await assert.rejects(rejectWith(cause), (/** @type {any} */ error) => {
        assert.equal(error.cause, cause); // original kept for the debug path
        assert.match(error.message, expect);
        return true;
      });
    });
  }

  it("threads the request bucket into the AccessDenied remedy", async () => {
    await assert.rejects(
      rejectWith(named("AccessDenied"), { Bucket: "my-backups" }),
      (/** @type {any} */ error) => {
        assert.match(error.message, /the bucket "my-backups"/);
        assert.match(error.message, /s3cab aws my-backups/); // AWS remedy (no custom endpoint)
        return true;
      },
    );
  });

  // A HEAD's response has no body, so a rejected one carries no `<Code>` for the
  // rows above to key on. It reached the raw dump instead — which is why
  // `backup` (whose first S3 call is the baseline-trust HEAD) printed a bare
  // `ERROR: UnknownError` while `status` reported the same refusal properly.
  it("maps a code-less 403 to the refused-without-reason error", async () => {
    const cause = Object.assign(new Error("UnknownError"), {
      name: "Unknown",
      $metadata: { httpStatusCode: 403, requestId: "ABC123" },
    });
    await assert.rejects(
      rejectWith(cause, { Bucket: "my-backups" }),
      (/** @type {any} */ error) => {
        assert.equal(error.cause, cause);
        assert.match(error.message, /didn't say why/);
        assert.match(error.message, /the bucket "my-backups"/);
        // The useless string that used to *be* the whole error is gone.
        assert.doesNotMatch(error.message, /UnknownError/);
        return true;
      },
    );
  });

  // Row order is what keeps ADR-0037 intact: a refusal that *did* name its
  // problem must still get that problem's remedy, not the hedged fallback.
  it("still routes a coded AccessDenied to its own remedy, not the fallback", async () => {
    const cause = Object.assign(named("AccessDenied"), {
      $metadata: { httpStatusCode: 403, requestId: "ABC123" },
      Code: "AccessDenied",
    });
    await assert.rejects(
      rejectWith(cause, { Bucket: "my-backups" }),
      (/** @type {any} */ error) => {
        assert.match(error.message, /don't have permission/);
        assert.doesNotMatch(error.message, /didn't say why/);
        return true;
      },
    );
  });

  // A dropped network never reaches the AWS-code rows above — no response, no
  // `<Code>` — so it is matched on the errno instead.
  for (const code of ["ECONNRESET", "ENETUNREACH", "ETIMEDOUT", "EAI_AGAIN"]) {
    it(`maps a ${code} transport failure to the reconnect-and-retry error`, async () => {
      const cause = Object.assign(new Error(`connect ${code} 1.2.3.4:443`), {
        code,
      });
      await assert.rejects(rejectWith(cause), (/** @type {any} */ error) => {
        assert.equal(error.cause, cause);
        assert.match(error.message, /the request didn't get through/);
        assert.match(
          error.message,
          /Everything already uploaded is safely stored/,
        );
        assert.match(
          error.message,
          new RegExp(`connect ${code} 1\\.2\\.3\\.4:443`),
        );
        return true;
      });
    });
  }

  it("maps the SDK's own socket TimeoutError to the same error", async () => {
    await assert.rejects(
      rejectWith(named("TimeoutError")),
      (/** @type {any} */ error) => {
        assert.match(error.message, /the request didn't get through/);
        return true;
      },
    );
  });

  // The real shape of a VPN switching on mid-upload: Node's happy-eyeballs
  // connect fails across every address the endpoint resolves to and wraps them
  // in an AggregateError that carries NO message of its own — the bug that
  // printed a bare `ERROR:`. It is matched by the `code` Node promotes from the
  // first sub-failure, and the sub-messages are what reach the user.
  it("maps a message-less happy-eyeballs AggregateError, and shows its detail", async () => {
    const cause = Object.assign(
      new AggregateError([
        new Error("connect ENETUNREACH 52.219.72.100:443"),
        new Error("connect ENETUNREACH 52.219.98.20:443"),
      ]),
      { code: "ENETUNREACH" },
    );
    assert.equal(cause.message, ""); // the premise: nothing to print
    assert.ok(isNetworkError(cause));
    await assert.rejects(rejectWith(cause), (/** @type {any} */ error) => {
      assert.match(error.message, /the request didn't get through/);
      assert.match(
        error.message,
        /52\.219\.72\.100:443; connect ENETUNREACH 52\.219\.98\.20:443/,
      );
      return true;
    });
  });

  it("rethrows an unrecognized code raw (no mushy middle)", async () => {
    const cause = named("AccountProblem");
    await assert.rejects(rejectWith(cause), (error) => error === cause);
  });

  it("leaves a non-network errno (a local file error) alone", async () => {
    const cause = Object.assign(new Error("ENOENT: no such file"), {
      code: "ENOENT",
    });
    assert.equal(isNetworkError(cause), false);
    await assert.rejects(rejectWith(cause), (error) => error === cause);
  });

  it("passes a successful result through", async () => {
    const next = async () => "ok";
    assert.equal(await requestErrorRelay()(next)({ input: {} }), "ok");
  });
});

describe("requestErrorRelay network retries", () => {
  /** A dropped-connection error, the shape Node raises for a vanished link. */
  const dropped = () =>
    Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });

  /**
   * Collect what the relay writes to stderr while `run` executes. The status
   * lines go to the real `process.stderr` — production has no other stream, so
   * the relay takes none as a parameter — so the write is swapped out for the
   * duration.
   * @param {() => Promise<unknown>} run
   * @returns {Promise<string>}
   */
  async function captureStderr(run) {
    /** @type {string[]} */
    const written = [];
    const original = process.stderr.write;
    process.stderr.write = /** @type {typeof process.stderr.write} */ (
      (/** @type {any} */ chunk) => {
        written.push(String(chunk));
        return true;
      }
    );
    try {
      await run();
    } finally {
      process.stderr.write = original;
    }
    return written.join("");
  }

  it("says nothing about a blip that clears on the first retry", async () => {
    // A hiccup resolves inside one backoff — under a second. Announcing it would
    // put a line in the log every time a flaky link twitches.
    let calls = 0;
    const next = async () => {
      calls += 1;
      if (calls === 1) {
        throw dropped();
      }
      return "ok";
    };
    const output = await captureStderr(() =>
      requestErrorRelay()(next)({ input: {} }),
    );
    assert.equal(output, "", "a single fast retry should be silent");
  });

  it("reports the wait, then the recovery, for a real interruption", async (t) => {
    // The clock is faked because the line names what is left of the window after
    // the first retry, and half a second spent there (its random wait, a slow
    // runner) rounds "2 minutes" down to "1 minute, 59 seconds". Pinning the
    // random wait only keeps the test quick.
    t.mock.method(Date, "now", () => 0);
    t.mock.method(Math, "random", () => 0);
    let calls = 0;
    const next = async () => {
      calls += 1;
      if (calls <= 3) {
        throw dropped();
      }
      return "ok";
    };
    const output = await captureStderr(() =>
      requestErrorRelay()(next)({ input: {} }),
    );
    assert.match(output, /Connection lost — waiting for the network/);
    assert.match(output, /up to 2 minutes/);
    assert.match(output, /Back online after .+ — continuing\./);
  });

  it("does not claim recovery when the window closes", async () => {
    const next = async () => {
      throw dropped();
    };
    const output = await captureStderr(async () => {
      await assert.rejects(
        requestErrorRelay({ windowMs: 50 })(next)({ input: {} }),
      );
    });
    assert.ok(
      !output.includes("Back online"),
      "the run is failing; saying it is back online would be a lie",
    );
  });

  it("retries a dropped network until the link comes back", async () => {
    let calls = 0;
    const next = async () => {
      calls += 1;
      if (calls <= 3) {
        throw dropped();
      }
      return "ok";
    };
    assert.equal(await requestErrorRelay()(next)({ input: {} }), "ok");
    // Each `next` here stands for a whole SDK attempt-and-retry cycle, so any
    // count above 1 is the outer loop doing work the SDK had already given up on.
    assert.equal(calls, 4, "should keep retrying until the call succeeds");
  });

  it("gives up once the window closes, with the friendly error", async () => {
    let calls = 0;
    const next = async () => {
      calls += 1;
      throw dropped();
    };
    // A 50ms window, so the give-up path is testable without waiting out the
    // production two minutes.
    await assert.rejects(
      requestErrorRelay({ windowMs: 50 })(next)({ input: {} }),
      (/** @type {any} */ error) => {
        assert.match(error.message, /the request didn't get through/);
        return true;
      },
    );
    assert.ok(calls > 1, `should have retried before giving up (got ${calls})`);
  });

  it("starts the window at the first failure, not at the request", async () => {
    // The silent-link shape (ADR-0091). One pass through `next` is a whole SDK
    // attempt-and-retry cycle, and against a half-open socket that costs three
    // socket timeouts — so measured from the request, the first pass spends the
    // whole window and the relay gives up having retried once. Here the first
    // pass outlasts the window on its own, and the retry must still happen.
    let calls = 0;
    const next = async () => {
      calls += 1;
      if (calls === 1) {
        await delay(80);
        throw dropped();
      }
      return "ok";
    };
    assert.equal(
      await requestErrorRelay({ windowMs: 50 })(next)({ input: {} }),
      "ok",
    );
    assert.equal(calls, 2, "a slow first failure must not consume the window");
  });

  it("announces what is left of the window, not the whole of it", async (t) => {
    // ADR-0091: discovering the second failure can eat most of the window, and
    // the line must not promise a ceiling the request won't honour. The clock
    // is faked because rounding hides the few real milliseconds a test spends:
    // the full window and what is left of it both print as "2 minutes".
    let now = 0;
    t.mock.method(Date, "now", () => now);
    let calls = 0;
    const next = async () => {
      calls += 1;
      if (calls === 2) {
        now += 90_000;
      }
      if (calls <= 2) {
        throw dropped();
      }
      return "ok";
    };
    const output = await captureStderr(() =>
      requestErrorRelay()(next)({ input: {} }),
    );
    assert.match(output, /up to 30 seconds/);
  });

  it("never retries a request whose body is a stream", async () => {
    // Retrying a consumed stream would PUT a truncated object under the correct
    // hash — silent corruption. Nothing does this today; the guard is a tripwire.
    let calls = 0;
    const next = async () => {
      calls += 1;
      throw dropped();
    };
    await assert.rejects(
      requestErrorRelay()(next)({ input: { Body: Readable.from(["chunk"]) } }),
      (/** @type {any} */ error) => {
        assert.match(error.message, /the request didn't get through/);
        return true;
      },
    );
    assert.equal(calls, 1, "a stream body must be attempted exactly once");
  });

  it("does not retry a server rejection — only the network", async () => {
    let calls = 0;
    const next = async () => {
      calls += 1;
      throw Object.assign(new Error("nope"), { name: "AccessDenied" });
    };
    await assert.rejects(requestErrorRelay()(next)({ input: {} }));
    assert.equal(calls, 1, "AccessDenied is the server answering, not a retry");
  });
});

// The guarantee, end to end: a real client, a real outage, the relay wired the
// way client() wires it. The unit tests above prove the loop; this proves it
// still works *through the SDK's middleware stack* — the part that could break
// silently if the SDK ever reordered the initialize step relative to its own
// retry middleware.
describe("surviving an outage through the real middleware stack", () => {
  /** @type {Server} */
  let server;
  /** Dead for long enough that the SDK's own retries cannot cover it: at 32 */
  /** concurrent requests its shared token budget gives up after ~180ms. */
  const OUTAGE_MS = 600;
  const CONCURRENCY = 32;
  let healthyAt = 0;

  before(async () => {
    server = createServer((request, response) => {
      request.resume();
      if (Date.now() < healthyAt) {
        request.socket.destroy();
        return;
      }
      response.setHeader("ETag", '"deadbeef"');
      response.end();
    });
    await new Promise((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve(undefined)),
    );
  });

  after(async () => {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  });

  it("completes every concurrent request across a dropped link", async () => {
    healthyAt = Date.now() + OUTAGE_MS;
    const { port } = /** @type {AddressInfo} */ (server.address());
    const client = new S3Client({
      ...clientConfig(),
      endpoint: `http://127.0.0.1:${port}`,
      forcePathStyle: true,
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
    });
    // Exactly what client() does — the relay is only load-bearing when wired in.
    client.middlewareStack.add(requestErrorRelay(), {
      step: "initialize",
      name: "requestErrors",
    });
    try {
      const results = await Promise.allSettled(
        Array.from({ length: CONCURRENCY }, (_, i) =>
          client.send(
            new PutObjectCommand({ Bucket: "bucket", Key: `k${i}`, Body: "x" }),
          ),
        ),
      );
      const failed = results.filter((r) => r.status === "rejected");
      assert.deepEqual(
        failed.map((r) => String(r.reason)),
        [],
        "every request should have ridden out the outage",
      );
    } finally {
      client.destroy();
    }
  });
});

describe("networkRetryDelay", () => {
  it("grows with the attempt but never exceeds the cap", () => {
    for (let attempt = 0; attempt < 12; attempt++) {
      for (let sample = 0; sample < 50; sample++) {
        const delay = networkRetryDelay(attempt);
        assert.ok(delay >= 0, `delay must not be negative (got ${delay})`);
        assert.ok(
          delay <= 2_000,
          `delay must stay under the cap that bounds recovery (got ${delay})`,
        );
      }
    }
  });

  it("jitters, so parts that failed together do not stampede on recovery", () => {
    // Attempt 3's window is 2s (capped); 40 samples landing on one value would
    // mean no jitter at all.
    const seen = new Set(
      Array.from({ length: 40 }, () => networkRetryDelay(3)),
    );
    assert.ok(seen.size > 1, "delays should not all be identical");
  });
});

describe("AWS upload request shaping (no custom endpoint)", () => {
  it("sends the integrity checksum, SSE, and storage-class headers", async () => {
    const request = await putRequest();
    const headers = amzHeaders(request);

    assert.ok(
      // Representation-independent: x-amz-sdk-checksum-algorithm is set whether the
      // checksum rides as an x-amz-checksum-* header (in-memory body) or an
      // x-amz-trailer (streamed body), so this guards the gate regardless of body.
      headers.includes("x-amz-sdk-checksum-algorithm"),
      `missing checksum on AWS: ${headers.join(", ")}`,
    );
    assert.ok(
      headers.includes("x-amz-server-side-encryption"),
      `missing SSE header on AWS: ${headers.join(", ")}`,
    );
    assert.ok(
      headers.includes("x-amz-storage-class"),
      `missing storage-class header on AWS: ${headers.join(", ")}`,
    );
    // Pin the tier, not just its presence: s3cab uploads straight to Glacier
    // Instant Retrieval — the cheapest instant-access class — so an accidental
    // revert to Intelligent-Tiering (which strands sub-128 KB objects at
    // Standard price) fails here. See ADR-0066.
    assert.equal(
      request.headers["x-amz-storage-class"],
      "GLACIER_IR",
      `expected Glacier IR storage class, got ${request.headers["x-amz-storage-class"]}`,
    );
  });
});

/** The XML S3 answers an error with. */
const errorXml = (/** @type {string} */ code) =>
  `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`;

/** nginx's own 404 page, whose `<hr>` is never closed. */
const NGINX_404 =
  "<html>\r\n<head><title>404 Not Found</title></head>\r\n<body>\r\n" +
  "<center><h1>404 Not Found</h1></center>\r\n<hr><center>nginx</center>\r\n" +
  "</body>\r\n</html>\r\n";

describe("isObjectNotFound", () => {
  it("recognizes a GET NoSuchKey and a HEAD/provider NotFound", () => {
    assert.equal(
      isObjectNotFound(Object.assign(new Error("gone"), { name: "NoSuchKey" })),
      true,
    );
    assert.equal(
      isObjectNotFound(Object.assign(new Error("gone"), { name: "NotFound" })),
      true,
    );
  });

  it("is false for other S3 / non-Error failures", () => {
    assert.equal(
      isObjectNotFound(
        Object.assign(new Error("denied"), { name: "AccessDenied" }),
      ),
      false,
    );
    assert.equal(isObjectNotFound(new Error("plain")), false);
    assert.equal(isObjectNotFound("NoSuchKey"), false);
    assert.equal(isObjectNotFound(undefined), false);
  });

  it("is false for a 404 that isn't a missing key", () => {
    // The 404s only a restore's fetch counts as a miss (`isAnyNotFound`).
    const status = { $metadata: { httpStatusCode: 404 } };
    assert.equal(
      isObjectNotFound(
        Object.assign(new Error("gone"), { name: "NoSuchBucket", ...status }),
      ),
      false,
    );
    assert.equal(
      isObjectNotFound(
        Object.assign(new Error("Unexpected close tag"), status),
      ),
      false,
    );
  });
});

// Against the real SDK's errors, since what it throws for a 404 depends on
// whether its XML parser accepts the body.
describe("isAnyNotFound", () => {
  /** @type {Server} */
  let server;
  /** What the server answers every request with. */
  let answer = { status: 404, type: "application/xml", body: "" };

  before(async () => {
    server = createServer((request, response) => {
      request.resume();
      response.writeHead(answer.status, { "content-type": answer.type });
      response.end(answer.body);
    });
    await new Promise((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve(undefined)),
    );
  });

  after(async () => {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  });

  /** What the SDK throws for a GET the server answers with `answer`. */
  const thrownByGet = async () => {
    const { port } = /** @type {AddressInfo} */ (server.address());
    const client = new S3Client({
      ...clientConfig(),
      endpoint: `http://127.0.0.1:${port}`,
      forcePathStyle: true,
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
      maxAttempts: 1,
    });
    try {
      await client.send(new GetObjectCommand({ Bucket: "bucket", Key: "key" }));
    } catch (error) {
      return error;
    } finally {
      client.destroy();
    }
    return assert.fail("the GET succeeded");
  };

  for (const { what, type, body } of [
    {
      what: "S3's NoSuchKey",
      type: "application/xml",
      body: errorXml("NoSuchKey"),
    },
    {
      what: "NoSuchBucket",
      type: "application/xml",
      body: errorXml("NoSuchBucket"),
    },
    { what: "no body", type: "application/xml", body: "" },
    { what: "plain text", type: "text/plain", body: "Not Found" },
    { what: "nginx's 404 page", type: "text/html", body: NGINX_404 },
  ]) {
    it(`is true for a 404 with ${what}`, async () => {
      answer = { status: 404, type, body };
      assert.equal(isAnyNotFound(await thrownByGet()), true);
    });
  }

  it("gives a 404 its XML parser refuses no S3 name", async () => {
    // Why the status, not the name, is the test (guide/format.md says so too).
    answer = { status: 404, type: "text/html", body: NGINX_404 };
    const error = await thrownByGet();
    assert.equal(/** @type {Error} */ (error).name, "Error");
  });

  it("is false for a refusal that isn't a 404", async () => {
    answer = {
      status: 403,
      type: "application/xml",
      body: errorXml("AccessDenied"),
    };
    assert.equal(isAnyNotFound(await thrownByGet()), false);
  });

  it("is false for an error with no status, or what isn't an Error", () => {
    // A dropped connection aborts a restore; it says nothing about the file.
    assert.equal(
      isAnyNotFound(
        Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
      ),
      false,
    );
    assert.equal(isAnyNotFound("NoSuchKey"), false);
    assert.equal(isAnyNotFound(undefined), false);
  });
});

describe("isPreconditionFailed", () => {
  it("recognizes the conditional PUT's refusal", () => {
    assert.equal(
      isPreconditionFailed(
        Object.assign(new Error("At least one of the pre-conditions failed"), {
          name: "PreconditionFailed",
        }),
      ),
      true,
    );
  });

  it("is false for other S3 / non-Error failures", () => {
    // A 404 is not a 412: reading one as the other would turn a missing object
    // into "already there" and skip the upload.
    assert.equal(
      isPreconditionFailed(
        Object.assign(new Error("gone"), { name: "NotFound" }),
      ),
      false,
    );
    assert.equal(
      isPreconditionFailed(
        Object.assign(new Error("denied"), { name: "AccessDenied" }),
      ),
      false,
    );
    assert.equal(isPreconditionFailed(new Error("plain")), false);
    assert.equal(isPreconditionFailed("PreconditionFailed"), false);
    assert.equal(isPreconditionFailed(undefined), false);
  });
});

describe("putObjectParams", () => {
  it('makes the PUT conditional (IfNoneMatch: "*") only under noClobber', () => {
    // The conditional PUT is no-clobber's correctness backstop (the HEAD
    // preflight is only an optimization), so the flag must map to the param.
    const guarded = putObjectParams("s3://bucket/key", { noClobber: true });
    assert.equal(guarded.IfNoneMatch, "*");
    // …and --force (or a caller passing nothing) must NOT carry it, or every
    // overwrite would 412.
    const forced = putObjectParams("s3://bucket/key", { noClobber: false });
    assert.ok(!("IfNoneMatch" in forced));
    const defaulted = putObjectParams("s3://bucket/key");
    assert.ok(!("IfNoneMatch" in defaulted));
  });

  it("passes a non-ASCII key to the SDK verbatim, never percent-encoded", () => {
    // The URI parse is a plain string split, not `new URL` — WHATWG parsing
    // percent-encodes, so a set named `café` stored its manifests under
    // `caf%C3%A9` in the real bucket (found by the Tier 2 conformance run;
    // guide/format.md promises keys are `snapshots/<set>/…` verbatim). Latent
    // today (`validateSetName` allows only `[a-z0-9-]+`), but the parse must
    // not be what that validation is silently load-bearing for.
    const params = putObjectParams(
      "s3://bucket/snapshots/café/20260101T0000.tsv.gz",
    );
    assert.equal(params.Bucket, "bucket");
    assert.equal(params.Key, "snapshots/café/20260101T0000.tsv.gz");
  });
});

// The uploaders, driven end-to-end against a fake S3 on loopback. What went on the
// wire is only observable *as* the wire traffic, so this runs the real client()/SDK
// against a local server and records the requests it makes — captureRequest() above
// can't serve here: it builds its own client, while the uploaders go through the
// module's memoized client(). Loopback only; no bucket, no network.

/**
 * Must match s3.mjs's private `partSize` — the multipart threshold the preflight
 * gates on. Duplicated on purpose: a `partSize` env knob for cheap multipart tests
 * was considered and dropped (2026-07-16) — S3 enforces a 5 MiB minimum part size
 * (`Upload.MIN_PART_SIZE`), so a tiny partSize could never serve the real-bucket
 * tier, and a production knob that exists only for a fake isn't worth it (ADR-0006).
 *
 * The duplication is not merely cosmetic: the sizes below are cut *from* it, so
 * these suites pin the real `partSize` behaviourally. A file of exactly PART_SIZE
 * must go as one PUT and PART_SIZE + 1 as exactly two parts — both assertions
 * break if s3.mjs's value moves without this one (ADR-0060 raised it to 16 MiB).
 */
const PART_SIZE = 16 * 1024 * 1024;

/** A sink that swallows whatever it's given — the `pipeline` end-stop for a body we only need read, not kept. */
const discard = () =>
  new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });

/** Env this suite owns; saved and restored so the request-shaping suites stay clean. */
const SUITE_ENV = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_PROFILE",
  "AWS_REGION",
  "S3CAB_RA",
];

describe("putFile / putText / getText / bucketVersioning (fake S3 on loopback)", () => {
  /** @type {Server} */
  let server;
  /** @type {string[]} The requests the fake S3 received, in order — normalized to
   * "METHOD /path" plus the query key that names the multipart operation
   * (?uploads / ?uploadId / ?partNumber=N); the ?x-id= tag and uploadId values
   * are dropped. */
  let seen;
  /** @type {Map<string, string | undefined>} The If-None-Match header each
   * normalized request carried — the observable form of the conditional guard. */
  let conditions;
  /** @type {number} The status the fake answers the preflight HEAD with. */
  let headStatus;
  /** @type {number} The status for a plain (single-shot) PutObject. */
  let putStatus;
  /** @type {number} The status for CompleteMultipartUpload. */
  let completeStatus;
  /** @type {number} Which UploadPart to refuse with AccessDenied (0 = none). */
  let failPartNumber;
  /** @type {number} The status for an AbortMultipartUpload. */
  let deleteStatus;
  /** @type {{ status: number, body: string }} The answer to GetBucketVersioning. */
  let versioningAnswer;
  /** The answer to GetObject. */
  let getAnswer = { status: 404, type: "application/xml", body: "" };
  /** @type {string} */
  let dir;
  /** @type {string} */
  let file;
  /** @type {string} One byte past PART_SIZE — the smallest true multipart body. */
  let multipartFile;
  /** @type {string} Far below PART_SIZE — the preflight must never run for it. */
  let smallFile;
  /** @type {string} A path outside Latin-1 — the class HTTP headers cannot carry. */
  let unicodeFile;
  /** @type {Record<string, string | undefined>} */
  let savedEnv;

  /**
   * Collect what the rest of the test writes to stderr, instead of printing it.
   * @param {TestContext} t
   * @returns {string[]}
   */
  const captureStderr = (t) => {
    /** @type {string[]} */
    const written = [];
    t.mock.method(process.stderr, "write", (/** @type {string} */ chunk) => {
      written.push(String(chunk));
      return true;
    });
    return written;
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "s3cab-putfile-"));
    file = join(dir, "big.bin");
    // Exactly PART_SIZE: big enough to take the preflight branch (size >= partSize),
    // small enough that lib-storage still sends it as a single PutObject — so these
    // tests pin the single-shot boundary.
    writeFileSync(file, Buffer.alloc(PART_SIZE));
    // PART_SIZE + 1: the smallest body that forces real multipart choreography
    // (Create/UploadPart×2/Complete) — part 2 is a single byte, which S3 allows
    // for a final part.
    multipartFile = join(dir, "bigger.bin");
    writeFileSync(multipartFile, Buffer.alloc(PART_SIZE + 1));
    smallFile = join(dir, "small.bin");
    writeFileSync(smallFile, "tiny");
    // An accent and a CJK name together: ordinary filenames for most of the world, and
    // both outside what an HTTP header value can hold.
    unicodeFile = join(dir, "café-写真.jpg");
    writeFileSync(unicodeFile, "x");
    server = createServer(async (request, response) => {
      const [path, query = ""] = (request.url ?? "").split("?");
      const params = new URLSearchParams(query);
      if (params.has("versioning")) {
        response.writeHead(versioningAnswer.status, {
          "content-type": "application/xml",
        });
        response.end(versioningAnswer.body);
        return;
      }
      if (request.method === "GET") {
        response.writeHead(getAnswer.status, {
          "content-type": getAnswer.type,
        });
        response.end(getAnswer.body);
        return;
      }
      const partNumber = params.get("partNumber");
      // One normalized line per operation. The uploadId *value* is noise (the
      // fake mints it), as is the SDK's ?x-id= tag; the query *keys* are what
      // distinguish the multipart operations from a plain PUT/DELETE.
      const op =
        request.method === "HEAD"
          ? `HEAD ${path}`
          : request.method === "POST" && params.has("uploads")
            ? `POST ${path}?uploads`
            : request.method === "POST"
              ? `POST ${path}?uploadId`
              : request.method === "DELETE"
                ? params.has("uploadId")
                  ? `DELETE ${path}?uploadId`
                  : `DELETE ${path}`
                : partNumber
                  ? `PUT ${path}?partNumber=${partNumber}`
                  : `PUT ${path}`;
      seen.push(op);
      conditions.set(op, request.headers["if-none-match"]);

      if (request.method === "HEAD") {
        // No x-amz-meta-* headers: an object carrying NO custom metadata.
        response.writeHead(headStatus, { etag: '"abc"' });
        response.end();
        return;
      }
      // Read the body to the end before answering — even before an error — as
      // real S3 does. Replying early lets putFile resolve while the SDK is still
      // writing, so teardown would race an in-flight upload. The body itself is
      // never inspected — only that it was sent at all — so it drains to a sink
      // that discards.
      await pipeline(request, discard());

      /** @param {number} status @param {string} body */
      const xml = (status, body) => {
        response.writeHead(status, { "content-type": "application/xml" });
        response.end(body);
      };

      if (op.endsWith("?uploads")) {
        // CreateMultipartUpload
        xml(
          200,
          `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult>` +
            `<Bucket>bucket</Bucket><Key>key</Key><UploadId>fake-upload-id</UploadId>` +
            `</InitiateMultipartUploadResult>`,
        );
      } else if (partNumber) {
        // UploadPart — refusable per-test with a non-retryable error (a
        // retryable one would triple the request log under the SDK's default
        // three attempts).
        if (Number(partNumber) === failPartNumber) {
          xml(403, errorXml("AccessDenied"));
        } else {
          response.writeHead(200, { etag: `"part-${partNumber}"` });
          response.end();
        }
      } else if (request.method === "POST") {
        // CompleteMultipartUpload — where IfNoneMatch is evaluated for multipart,
        // i.e. only after every part is already uploaded.
        if (completeStatus === 200) {
          xml(
            200,
            `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult>` +
              `<Location>http://127.0.0.1/bucket/key</Location><Bucket>bucket</Bucket>` +
              `<Key>key</Key><ETag>"abc"</ETag></CompleteMultipartUploadResult>`,
          );
        } else {
          // Any other status is a refusal that isn't the no-clobber guard's.
          xml(
            completeStatus,
            errorXml(
              completeStatus === 412 ? "PreconditionFailed" : "InvalidPart",
            ),
          );
        }
      } else if (request.method === "DELETE") {
        // AbortMultipartUpload.
        if (deleteStatus === 204) {
          response.writeHead(204);
          response.end();
        } else {
          // Non-retryable, so a failing abort is one request, not three. A 404
          // is the upload already gone.
          xml(
            deleteStatus,
            errorXml(deleteStatus === 404 ? "NoSuchUpload" : "AccessDenied"),
          );
        }
      } else if (putStatus === 200) {
        response.writeHead(200, { etag: '"abc"' });
        response.end();
      } else {
        xml(putStatus, errorXml("PreconditionFailed"));
      }
    });
    await new Promise((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve(undefined)),
    );
  });

  after(async () => {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    savedEnv = {};
    for (const v of SUITE_ENV) {
      savedEnv[v] = process.env[v];
    }
    const { port } = /** @type {AddressInfo} */ (server.address());
    // An IP endpoint also puts the SDK in path-style addressing, so the fake sees
    // /bucket/key rather than a virtual host it could never resolve.
    process.env.AWS_ENDPOINT_URL_S3 = `http://127.0.0.1:${port}`;
    process.env.AWS_ACCESS_KEY_ID = "test";
    process.env.AWS_SECRET_ACCESS_KEY = "test";
    delete process.env.AWS_SESSION_TOKEN;
    delete process.env.AWS_PROFILE; // static env creds must beat any host profile
    delete process.env.S3CAB_RA; // the shell's Roles Anywhere marker: see resolveCredentials
    process.env.AWS_REGION = "us-east-1";
    seen = [];
    conditions = new Map();
    headStatus = 404;
    putStatus = 200;
    completeStatus = 200;
    failPartNumber = 0;
    deleteStatus = 204;
    getAnswer = {
      status: 404,
      type: "application/xml",
      body: errorXml("NoSuchKey"),
    };
  });

  afterEach(() => {
    for (const v of SUITE_ENV) {
      if (savedEnv[v] === undefined) {
        delete process.env[v];
      } else {
        process.env[v] = savedEnv[v];
      }
    }
  });

  it("getText reads a GET's NoSuchKey as no object", async () => {
    assert.equal(await getText("s3://bucket/key"), undefined);
  });

  // Not "no object": `assertHeld` would read a missing bucket as a set with no
  // `.info` and delete this machine's claim, and the snapshot scan a proxy's
  // page as a vanished snapshot whose objects `cleanup` may delete.
  for (const { what, type, body } of [
    {
      what: "NoSuchBucket",
      type: "application/xml",
      body: errorXml("NoSuchBucket"),
    },
    { what: "nginx's 404 page", type: "text/html", body: NGINX_404 },
  ]) {
    it(`getText throws on a GET's 404 with ${what}`, async () => {
      getAnswer = { status: 404, type, body };
      await assert.rejects(getText("s3://bucket/key"));
    });
  }

  it("skips the upload when the object exists but carries no custom metadata", async () => {
    headStatus = 200;
    const wrote = await putFile(file, "s3://bucket/key", { noClobber: true });
    assert.equal(wrote, false);
    // The whole point of the preflight: a present object costs one HEAD, never the
    // body. Any successful HEAD is "present" — an object another tool PUT without
    // x-amz-meta-* still counts (the conditional PUT would reject it anyway, but
    // only after the full body had been sent).
    assert.deepEqual(seen, ["HEAD /bucket/key"]);
  });

  it("uploads when the object is absent", async () => {
    headStatus = 404;
    const wrote = await putFile(file, "s3://bucket/key", { noClobber: true });
    assert.equal(wrote, true);
    assert.deepEqual(seen, ["HEAD /bucket/key", "PUT /bucket/key"]);
  });

  it("uploads a file whose path is not ASCII", async () => {
    // Nothing about the *request* may depend on the local path: S3 user metadata
    // rides as HTTP headers, which cannot carry café/写真/emoji — Node rejects the
    // header outright, so stamping the path onto the object made any such file
    // unbackupable, and the error surfaced as a bare TypeError mid-backup.
    const wrote = await putFile(unicodeFile, "s3://bucket/key", {});
    assert.equal(wrote, true);
    assert.deepEqual(seen, ["PUT /bucket/key"]);
  });

  // ——— The skip/accept matrix. Three layers decide whether bytes move: the
  // plan (planUpload — covered in upload.test.mjs, putFile never called), the
  // HEAD preflight (≥ partSize + noClobber only), and the conditional PUT
  // (IfNoneMatch, the correctness backstop). These pin who answers at each
  // size, in both directions, and that multipart never degrades to shipping
  // the whole body just to learn the object already existed.

  it("small + no-clobber, absent: one conditional PUT, no preflight", async () => {
    const wrote = await putFile(smallFile, "s3://bucket/key", {
      noClobber: true,
    });
    assert.equal(wrote, true);
    // Below partSize the HEAD would cost more than it saves — the conditional
    // PUT alone decides.
    assert.deepEqual(seen, ["PUT /bucket/key"]);
    assert.equal(conditions.get("PUT /bucket/key"), "*");
  });

  it("small + no-clobber, present: the conditional PUT itself refuses (412 → false)", async () => {
    putStatus = 412;
    const wrote = await putFile(smallFile, "s3://bucket/key", {
      noClobber: true,
    });
    // The PreconditionFailed catch — the guard that stops a losing racer
    // overwriting, and the one path to uploadSnapshotFile's byte-identity check.
    assert.equal(wrote, false);
    assert.deepEqual(seen, ["PUT /bucket/key"]);
  });

  // ——— The streamed-digest guard (the mid-transfer-mutation fix): with
  // `sha256` given, putFile hashes the bytes it actually streams and compares
  // before the upload completes. What must be observable on the wire: a
  // mismatch sends no PUT and no Complete, so a crash can't leave the wrong
  // bytes stored; a match adds no request; and a 412 means nothing was stored.

  /** The digest of some *earlier* content — the file has since been rewritten. */
  const stale = createHash("sha256").update("what was hashed").digest("hex");

  it("sends nothing when the streamed bytes mismatch `sha256`", async () => {
    await assert.rejects(
      putFile(smallFile, "s3://bucket/key", { noClobber: true, sha256: stale }),
      (/** @type {Error} */ error) => {
        assert.equal(error.name, "ContentMismatchError");
        assert.match(error.message, /Content changed during upload/);
        return true;
      },
    );
    assert.deepEqual(seen, []);
  });

  it("sends nothing on a forced upload either, so the key keeps what it held", async () => {
    await assert.rejects(
      putFile(smallFile, "s3://bucket/key", { sha256: stale }),
      {
        name: "ContentMismatchError",
      },
    );
    assert.deepEqual(seen, []);
  });

  it("aborts a multipart upload on a mismatch, never completing it", async () => {
    await assert.rejects(
      putFile(multipartFile, "s3://bucket/key", { sha256: stale }),
      (/** @type {Error} */ error) => {
        assert.equal(error.name, "ContentMismatchError");
        // The abort succeeded, so there is nothing else to report.
        assert.equal(error.cause, undefined);
        return true;
      },
    );
    // Part 1 went up before the stream ended; the last part, and the Complete
    // that would make the object, never did.
    assert.deepEqual(seen, [
      "POST /bucket/key?uploads",
      "PUT /bucket/key?partNumber=1",
      "DELETE /bucket/key?uploadId",
    ]);
  });

  it("draws the byte bar against the file's size when the body is hashed", async (t) => {
    // A hashed body is a generator stream, whose length lib-storage can't
    // measure, so the total has to come from the file.
    const digest = createHash("sha256")
      .update(Buffer.alloc(PART_SIZE + 1))
      .digest("hex");
    const wasTTY = process.stderr.isTTY;
    process.stderr.isTTY = true;
    t.after(() => {
      process.stderr.isTTY = wasTTY;
    });
    const written = captureStderr(t);
    await putFile(multipartFile, "s3://bucket/key", { sha256: digest });
    assert.ok(
      written.some((text) => / of .*bigger\.bin/.test(text)),
      `no total in ${JSON.stringify(written)}`,
    );
  });

  it("still reports the mismatch when the abort that follows it is refused, and warns", async (t) => {
    // An identity without s3:AbortMultipartUpload.
    deleteStatus = 403;
    const written = captureStderr(t);
    await assert.rejects(
      putFile(multipartFile, "s3://bucket/key", { sha256: stale }),
      (/** @type {Error} */ error) => {
        assert.equal(error.name, "ContentMismatchError");
        assert.equal(error.cause, undefined);
        return true;
      },
    );
    assert.equal(seen.at(-1), "DELETE /bucket/key?uploadId");
    // The abort's AccessDenied, as s3cab's client words it.
    assert.match(
      written.join(""),
      /Parts of an unfinished upload[^]*don't have permission/,
    );
  });

  it("verifies clean when the streamed bytes match `sha256` — no extra request", async () => {
    const digest = createHash("sha256").update("tiny").digest("hex");
    const wrote = await putFile(smallFile, "s3://bucket/key", {
      noClobber: true,
      sha256: digest,
    });
    assert.equal(wrote, true);
    assert.deepEqual(seen, ["PUT /bucket/key"]);
  });

  it("returns false when the conditional PUT of a checked upload finds the object present", async () => {
    putStatus = 412;
    const digest = createHash("sha256").update("tiny").digest("hex");
    const wrote = await putFile(smallFile, "s3://bucket/key", {
      noClobber: true,
      sha256: digest,
    });
    // The object already present is genuine content under that key.
    assert.equal(wrote, false);
    assert.deepEqual(seen, ["PUT /bucket/key"]);
  });

  it("reports a mismatch below multipart size even when the key is already held", async () => {
    // The body is checked before the conditional PUT that would find the key
    // held, so the file's change is reported, not hidden by the 412. At
    // multipart size the HEAD preflight answers first, without reading it.
    putStatus = 412;
    await assert.rejects(
      putFile(smallFile, "s3://bucket/key", { noClobber: true, sha256: stale }),
      { name: "ContentMismatchError" },
    );
    assert.deepEqual(seen, []);
  });

  it("multipart-sized + no-clobber, present: one HEAD, never the body", async () => {
    headStatus = 200;
    const wrote = await putFile(multipartFile, "s3://bucket/key", {
      noClobber: true,
    });
    assert.equal(wrote, false);
    // The preflight's whole purpose: without it, a multipart no-clobber upload
    // ships every part before Complete's IfNoneMatch finally answers 412.
    assert.deepEqual(seen, ["HEAD /bucket/key"]);
  });

  it("reports transfer bytes to onProgress, sized by the file rather than the SDK", async () => {
    // The seam the fused backup pass draws its line from (ADR-0076): given
    // `onProgress`, putFile hands the bytes out instead of drawing a bar.
    // `total` is the file's own size on purpose — the SDK's first event carries
    // none, and a percentage of an unknown is worse than no percentage.
    const { size } = statSync(smallFile);
    /** @type {{ path: string, loaded: number, total: number }[]} */
    const reported = [];
    const wrote = await putFile(smallFile, "s3://bucket/key", {
      onProgress: (transfer) => reported.push(transfer),
    });
    assert.equal(wrote, true);
    assert.ok(reported.length > 0, "expected at least one progress report");
    assert.ok(
      reported.every((r) => r.path === smallFile && r.total === size),
      `expected every report to name the file and its size, got ${JSON.stringify(reported)}`,
    );
    // A single PUT reports once, at the end — which is exactly why a small
    // upload can never show a percentage mid-flight.
    assert.equal(reported.at(-1)?.loaded, size);
  });

  it("multipart-sized + no-clobber, absent: full Create/Parts/Complete, guard on Complete", async () => {
    const wrote = await putFile(multipartFile, "s3://bucket/key", {
      noClobber: true,
    });
    assert.equal(wrote, true);
    // HEAD first, then the multipart choreography — parts may interleave
    // (lib-storage uploads them concurrently), so order-insensitive in the
    // middle, but Create precedes parts and Complete comes last.
    assert.equal(seen[0], "HEAD /bucket/key");
    assert.equal(seen[1], "POST /bucket/key?uploads");
    assert.deepEqual(seen.slice(2, -1).sort(), [
      "PUT /bucket/key?partNumber=1",
      "PUT /bucket/key?partNumber=2",
    ]);
    assert.equal(seen.at(-1), "POST /bucket/key?uploadId");
    // Never a whole-body single PUT once past partSize…
    assert.ok(!seen.includes("PUT /bucket/key"));
    // …and the conditional guard rides on Complete (S3 evaluates IfNoneMatch
    // there for multipart), so no-clobber stays raceproof even above partSize.
    assert.equal(conditions.get("POST /bucket/key?uploadId"), "*");
  });

  it("multipart race: object appears after the HEAD — Complete's 412 reads as already-present", async () => {
    completeStatus = 412;
    const wrote = await putFile(multipartFile, "s3://bucket/key", {
      noClobber: true,
    });
    // Same benign "already there" answer as the small-file 412 — not an error.
    assert.equal(wrote, false);
    // The cost of losing this race is inherent: every part was already sent
    // before the guard could answer. (Why the preflight exists at all.)
    assert.ok(seen.includes("PUT /bucket/key?partNumber=2"));
    // lib-storage doesn't abort a refused Complete, so putFile does: the parts
    // would otherwise stay stored, and billed.
    assert.equal(seen.at(-1), "DELETE /bucket/key?uploadId");
  });

  it("multipart race: a refused abort is a warning, and the file still reads as present", async (t) => {
    completeStatus = 412;
    deleteStatus = 403;
    const written = captureStderr(t);
    const wrote = await putFile(multipartFile, "s3://bucket/key", {
      noClobber: true,
    });
    assert.equal(wrote, false);
    assert.equal(seen.at(-1), "DELETE /bucket/key?uploadId");
    const said = written.join("");
    assert.match(said, /Parts of an unfinished upload are left in the bucket/);
    // The abort's AccessDenied, as s3cab's client words it, says what to fix.
    assert.match(said, /don't have permission/);
    assert.match(said, /https:\/\/s3cab\.plantegral\.com\/guide\/aws/);
  });

  it("multipart race: an upload already gone when aborted is no warning", async (t) => {
    completeStatus = 412;
    deleteStatus = 404;
    const written = captureStderr(t);
    const wrote = await putFile(multipartFile, "s3://bucket/key", {
      noClobber: true,
    });
    assert.equal(wrote, false);
    assert.equal(seen.at(-1), "DELETE /bucket/key?uploadId");
    assert.doesNotMatch(written.join(""), /Parts of an unfinished upload/);
  });

  it("force (noClobber off): no preflight, no condition, even at multipart size", async () => {
    headStatus = 200; // present — and it must not matter
    const wrote = await putFile(multipartFile, "s3://bucket/key", {});
    assert.equal(wrote, true);
    // --force means overwrite: nothing may ask first…
    assert.ok(!seen.some((line) => line.startsWith("HEAD ")));
    // …and nothing may make the write conditional, or the overwrite would 412.
    assert.equal(conditions.get("POST /bucket/key?uploadId"), undefined);
    assert.equal(seen.at(-1), "POST /bucket/key?uploadId");
  });

  it("a failing part aborts the multipart upload — no orphaned parts", async () => {
    failPartNumber = 2;
    await assert.rejects(
      () => putFile(multipartFile, "s3://bucket/key", { noClobber: true }),
      // The raw AccessDenied is relayed into the friendly permissions error
      // (ADR-0037), original kept on cause — assert the cause so this stays
      // about the wire, not the wording.
      (/** @type {any} */ error) => error.cause?.name === "AccessDenied",
    );
    // Exactly one: putFile's. Two means lib-storage's own abort is back on
    // (`leavePartsOnError`), costing a second network wait on a dead link.
    assert.deepEqual(
      seen.filter((line) => line.startsWith("DELETE ")),
      ["DELETE /bucket/key?uploadId"],
    );
  });

  it("a Complete refused for another reason aborts the upload too, and still fails", async (t) => {
    completeStatus = 400;
    const written = captureStderr(t);
    await assert.rejects(putFile(multipartFile, "s3://bucket/key", {}), {
      name: "InvalidPart",
    });
    assert.equal(seen.at(-1), "DELETE /bucket/key?uploadId");
    assert.doesNotMatch(written.join(""), /Parts of an unfinished upload/);
  });

  it("a warning on the failure path replaces the bar, with nothing drawn after it", async (t) => {
    completeStatus = 400;
    deleteStatus = 403;
    const wasTTY = process.stderr.isTTY;
    process.stderr.isTTY = true;
    t.after(() => {
      process.stderr.isTTY = wasTTY;
    });
    const written = captureStderr(t);
    await assert.rejects(putFile(multipartFile, "s3://bucket/key", {}), {
      name: "InvalidPart",
    });
    assert.ok(
      written.some((text) => / of .*bigger\.bin/.test(text)),
      "the bar was drawn",
    );
    assert.match(written.at(-1) ?? "", /guide\/aws\n$/);
    // The error thrown says why the run stopped; the abort's reason, the
    // refusal here, isn't printed on top of it.
    assert.doesNotMatch(written.join(""), /don't have permission/);
  });

  // ——— putText, the string twin. Its params come from putObjectParams, so the
  // suites above already pin its off-AWS gating and its IfNoneMatch mapping — but
  // only *given* it goes through them. These pin that it does, and which refusals
  // read as "already claimed" rather than as an error.

  it("putText: no-clobber rides on one conditional PUT, no preflight", async () => {
    headStatus = 200; // there is no preflight to answer — this must not be read
    const wrote = await putText("s3://bucket/key", "info", { noClobber: true });
    assert.equal(wrote, true);
    assert.deepEqual(seen, ["PUT /bucket/key"]);
    // The observable evidence that putText builds its params with
    // putObjectParams: re-inlining them and dropping the flag lands here.
    assert.equal(conditions.get("PUT /bucket/key"), "*");
  });

  it("putText: a losing racer gets false, not a throw (412)", async () => {
    putStatus = 412;
    const wrote = await putText("s3://bucket/key", "info", { noClobber: true });
    // The atomic "first person wins" claim ADR-0024's collision check relies on:
    // whoever loses the race must learn it without clobbering the winner's marker.
    assert.equal(wrote, false);
    assert.deepEqual(seen, ["PUT /bucket/key"]);
  });

  it("putText: a refusal on an unconditional PUT is a real failure", async () => {
    putStatus = 412;
    // Nothing asked for no-clobber, so a 412 is not the benign "already there" —
    // isPreconditionFailed alone must not swallow it (the pushed dirs.txt /
    // exclude.txt writes overwrite by design, and a silent no-op would lie).
    await assert.rejects(() => putText("s3://bucket/key", "info"));
  });

  it("a HEAD failure that isn't not-found rethrows — never silently re-uploads", async () => {
    headStatus = 403;
    // AccessDenied must not read as "absent": treating it so would re-send
    // bodies on every permissions hiccup and mask the real problem.
    await assert.rejects(() =>
      putFile(multipartFile, "s3://bucket/key", { noClobber: true }),
    );
    assert.deepEqual(seen, ["HEAD /bucket/key"]);
  });

  describe("bucketVersioning", () => {
    /** S3's answer, with `status` the inside of its VersioningConfiguration. */
    const configuration = (/** @type {string} */ status) => ({
      status: 200,
      body:
        `<?xml version="1.0" encoding="UTF-8"?><VersioningConfiguration ` +
        `xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${status}</VersioningConfiguration>`,
    });

    it("reads Enabled and Suspended as S3 reports them", async () => {
      versioningAnswer = configuration("<Status>Enabled</Status>");
      assert.deepEqual(await bucketVersioning("bucket"), { state: "enabled" });
      versioningAnswer = configuration("<Status>Suspended</Status>");
      assert.deepEqual(await bucketVersioning("bucket"), {
        state: "suspended",
      });
    });

    it("reads no status as a bucket that never had it", async () => {
      versioningAnswer = configuration("");
      assert.deepEqual(await bucketVersioning("bucket"), {
        state: "never-enabled",
      });
    });

    it("answers a refusal the relay rewords by the code underneath", async () => {
      versioningAnswer = { status: 403, body: errorXml("AccessDenied") };
      assert.deepEqual(await bucketVersioning("bucket"), {
        state: "unknown",
        reason: "AccessDenied",
      });
    });

    it("answers a refusal the relay passes through by its own code", async () => {
      versioningAnswer = { status: 501, body: errorXml("NotImplemented") };
      assert.deepEqual(await bucketVersioning("bucket"), {
        state: "unknown",
        reason: "NotImplemented",
      });
    });

    it("rethrows a server error that outlasted the SDK's retries", async () => {
      // A suspended bucket must not hide behind a passing 5xx on exit 0.
      versioningAnswer = { status: 500, body: errorXml("InternalError") };
      await assert.rejects(bucketVersioning("bucket"), {
        name: "InternalError",
      });
    });

    it("rethrows a credential rejection with the relay's advice", async () => {
      versioningAnswer = { status: 400, body: errorXml("ExpiredToken") };
      await assert.rejects(
        bucketVersioning("bucket"),
        /credentials have expired/,
      );
    });

    it("rethrows a failure that carries no S3 error code", async () => {
      // An answer the SDK can't parse stands in for a dropped link, which the
      // relay would retry for two minutes before throwing the same way.
      versioningAnswer = { status: 200, body: "<VersioningConfiguration>" };
      await assert.rejects(bucketVersioning("bucket"));
    });
  });
});
