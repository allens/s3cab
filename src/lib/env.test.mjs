import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { customEndpoint } from "./s3.mjs";

// Tests for env.mjs's env loading (see docs/design/auth.md). The one s3cab layer
// is a set's env file, applied by loadSet over the ambient shell (ADR-0055).
// applyEnvLayer mutates process.env and applies each file at most once per run —
// so each test (a) points S3CAB_HOME at a temp dir, (b) gets a *fresh* copy of the
// module so the once-per-run guard starts empty, and (c) has process.env
// snapshotted and restored around it.

const mkTmpDir = async () => mkdtempDisposable(join("test", ".tmp"));

// A query string makes each import a distinct module key, so the module's
// `appliedEnvFiles` guard is reset between tests.
let moduleCounter = 0;
const freshEnv = async () => import(`./env.mjs?case=${moduleCounter++}`);

/** @type {NodeJS.ProcessEnv} */
let savedEnv;
beforeEach(() => {
  savedEnv = { ...process.env };
  // Start each test from a clean shell so an inherited AWS_PROFILE / region on
  // the dev's machine can't skew an assertion; afterEach puts them back.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("AWS_") || key.startsWith("S3CAB_")) {
      delete process.env[key];
    }
  }
});
afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, savedEnv);
});

/**
 * Write an env file, creating its parent dirs.
 * @param {string} path
 * @param {string} contents
 */
function writeEnv(path, contents) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

/**
 * Wire up a temp home, point S3CAB_HOME at it, and return a fresh `loadSet` plus
 * a helper to populate a set's env file.
 * @param {string} root - The disposable temp directory.
 */
async function setup(root) {
  const home = join(root, "home");
  // Point s3cab's home at the temp dir via S3CAB_HOME (not the OS HOME), so the
  // loader reads these env files and nothing leaks from the real ~/.s3cab. Set
  // before importing env.mjs, which derives its paths from s3cabDir().
  process.env.S3CAB_HOME = join(home, ".s3cab");
  const env = await freshEnv();
  // The set's env-file path — writing it (with an `S3CAB_BUCKET`) is what makes
  // a set resolvable, so `loadSet` can pick it up. sets.mjs owns this layout.
  /** @param {string} name */
  const setEnvPath = (name) => join(home, ".s3cab", "sets", name, "env");
  return {
    loadSet: env.loadSet,
    applyEnv: env.applyEnv,
    envSource: env.envSource,
    setEnvPath,
    /** @param {string} name @param {string} contents */
    set: (name, contents) => writeEnv(setEnvPath(name), contents),
  };
}

describe("loadSet", () => {
  // `loadSet` applies the set layer over the ambient shell (set > shell — the one
  // s3cab layer, ADR-0055), and is the only door that applies one.

  it("resolves the cloud-ready set and surfaces it", async () => {
    await using dir = await mkTmpDir();
    const t = await setup(dir.path);
    t.set("photos", "S3CAB_BUCKET=photobucket\nAWS_REGION=us-set\n");

    const set = t.loadSet("photos");

    // The resolved set, surfaced through the door:
    assert.equal(set.name, "photos");
    assert.equal(set.bucket, "photobucket");
  });

  it("applies the set layer over the shell (and the shell fills the gaps)", async () => {
    await using dir = await mkTmpDir();
    const t = await setup(dir.path);
    process.env.AWS_REGION = "us-shell";
    process.env.AWS_PROFILE = "shellprof";
    t.set("photos", "S3CAB_BUCKET=photobucket\nAWS_REGION=us-set\n");

    t.loadSet("photos");

    assert.equal(process.env.AWS_REGION, "us-set"); // set wins over shell
    assert.equal(process.env.AWS_PROFILE, "shellprof"); // shell fills what set omits
  });

  it("parses comments and quoted values in a set env file (util.parseEnv)", async () => {
    await using dir = await mkTmpDir();
    const t = await setup(dir.path);
    t.set(
      "photos",
      '# a comment\nS3CAB_BUCKET=photobucket\nAWS_PROFILE="quoted value"\n',
    );

    t.loadSet("photos");

    assert.equal(process.env.AWS_PROFILE, "quoted value");
  });

  it("stops a corrupt bucket-less set before loading its env", async () => {
    await using dir = await mkTmpDir();
    const t = await setup(dir.path);
    // No S3CAB_BUCKET → a corrupt set (ADR-0026 removed local-only); resolveSet
    // rejects it via readSet, and it must do so *before* the env layer is applied.
    t.set("local", "AWS_REGION=us-set\n");

    assert.throws(() => t.loadSet("local"), /no S3CAB_BUCKET/);
    assert.equal(process.env.AWS_REGION, undefined);
  });
});

describe("a set's credentials over the shell's", () => {
  /** Export a whole sign-in, as a shell might. */
  const exportShellCredentials = () => {
    process.env.AWS_PROFILE = "shellprof";
    process.env.AWS_ACCESS_KEY_ID = "AKIAFROMSHELL";
    process.env.AWS_SECRET_ACCESS_KEY = "shell-secret";
    process.env.AWS_SESSION_TOKEN = "shell-token";
    process.env.AWS_CREDENTIAL_EXPIRATION = "2099-01-01T00:00:00Z";
    process.env.AWS_CREDENTIAL_SCOPE = "shell-scope";
    process.env.AWS_ACCOUNT_ID = "111111111111";
  };

  it("keys replace every credential variable the shell exports", async () => {
    await using dir = await mkTmpDir();
    const t = await setup(dir.path);
    exportShellCredentials();
    t.set(
      "photos",
      "S3CAB_BUCKET=photobucket\nAWS_ACCESS_KEY_ID=AKIAFROMSET\nAWS_SECRET_ACCESS_KEY=set-secret\n",
    );

    t.loadSet("photos");

    assert.equal(process.env.AWS_ACCESS_KEY_ID, "AKIAFROMSET");
    assert.equal(process.env.AWS_SECRET_ACCESS_KEY, "set-secret");
    for (const name of [
      "AWS_PROFILE",
      "AWS_SESSION_TOKEN",
      "AWS_CREDENTIAL_EXPIRATION",
      "AWS_CREDENTIAL_SCOPE",
      "AWS_ACCOUNT_ID",
    ]) {
      assert.equal(process.env[name], undefined, name);
      assert.equal(t.envSource(name), undefined, name);
    }
  });

  it("setup's keys replace them too", async () => {
    await using dir = await mkTmpDir();
    const t = await setup(dir.path);
    exportShellCredentials();

    t.applyEnv(
      { AWS_ACCESS_KEY_ID: "AKIAFROMSETUP", AWS_SECRET_ACCESS_KEY: "s" },
      "the setup command",
    );

    assert.equal(process.env.AWS_PROFILE, undefined);
    assert.equal(process.env.AWS_SESSION_TOKEN, undefined);
  });

  it("a profile replaces only AWS_PROFILE, so the shell's keys stay for it", async () => {
    // A profile with `credential_source = Environment` signs in with them.
    await using dir = await mkTmpDir();
    const t = await setup(dir.path);
    exportShellCredentials();
    t.set("photos", "S3CAB_BUCKET=photobucket\nAWS_PROFILE=setprof\n");

    t.loadSet("photos");

    assert.equal(process.env.AWS_PROFILE, "setprof");
    assert.equal(process.env.AWS_ACCESS_KEY_ID, "AKIAFROMSHELL");
    assert.equal(process.env.AWS_SESSION_TOKEN, "shell-token");
    assert.equal(t.envSource("AWS_SESSION_TOKEN"), "your environment");
  });

  it("a set with no credentials leaves the shell's alone", async () => {
    await using dir = await mkTmpDir();
    const t = await setup(dir.path);
    exportShellCredentials();
    t.set(
      "photos",
      "S3CAB_BUCKET=photobucket\nAWS_REGION=auto\nAWS_ENDPOINT_URL_S3=https://example.com\n",
    );

    t.loadSet("photos");

    assert.equal(process.env.AWS_PROFILE, "shellprof");
    assert.equal(process.env.AWS_ACCESS_KEY_ID, "AKIAFROMSHELL");
    assert.equal(process.env.AWS_SESSION_TOKEN, "shell-token");
  });
});

describe("a set's endpoint over the shell's", () => {
  it("a set's AWS_ENDPOINT_URL beats an AWS_ENDPOINT_URL_S3 exported in the shell", async () => {
    await using dir = await mkTmpDir();
    const t = await setup(dir.path);
    // Never the real ~/.aws/config.
    process.env.AWS_CONFIG_FILE = join(dir.path, "config");
    process.env.AWS_ENDPOINT_URL_S3 = "https://shell.example";
    // Hand-written, as the env file invites: `provider --endpoint` writes the
    // `_S3` spelling.
    t.set("media", "S3CAB_BUCKET=b\nAWS_ENDPOINT_URL=https://set.example\n");

    t.loadSet("media");

    assert.equal(await customEndpoint(), "https://set.example");
  });

  it("a set's AWS_ENDPOINT_URL_S3 leaves the shell's AWS_ENDPOINT_URL for the other services", async () => {
    await using dir = await mkTmpDir();
    const t = await setup(dir.path);
    process.env.AWS_CONFIG_FILE = join(dir.path, "config");
    process.env.AWS_ENDPOINT_URL = "https://shell.example";
    t.set("media", "S3CAB_BUCKET=b\nAWS_ENDPOINT_URL_S3=https://set.example\n");

    t.loadSet("media");

    assert.equal(await customEndpoint(), "https://set.example");
    assert.equal(process.env.AWS_ENDPOINT_URL, "https://shell.example");
  });

  for (const spelling of ["AWS_ENDPOINT_URL_S3", "AWS_ENDPOINT_URL"]) {
    it(`a set's ${spelling} is refused under AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true, which stays`, async () => {
      // The library would send the set's requests to AWS. Dropping the
      // variable would turn the other services' endpoints back on.
      await using dir = await mkTmpDir();
      const t = await setup(dir.path);
      process.env.AWS_CONFIG_FILE = join(dir.path, "config");
      process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS = "true";
      t.set("media", `S3CAB_BUCKET=b\n${spelling}=https://set.example\n`);

      assert.throws(
        () => t.loadSet("media"),
        /turns off the endpoint[\s\S]*with an endpoint from set 'media'/,
      );
      assert.equal(process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS, "true");
    });
  }

  it("a set refused under AWS_IGNORE_CONFIGURED_ENDPOINT_URLS loads in full once it goes", async () => {
    await using dir = await mkTmpDir();
    const t = await setup(dir.path);
    process.env.AWS_CONFIG_FILE = join(dir.path, "config");
    process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS = "true";
    t.set("media", "S3CAB_BUCKET=b\nAWS_ENDPOINT_URL_S3=https://set.example\n");
    assert.throws(() => t.loadSet("media"));

    delete process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS;
    t.loadSet("media");

    assert.equal(await customEndpoint(), "https://set.example");
  });

  it("a set with no endpoint of its own loads under AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true", async () => {
    await using dir = await mkTmpDir();
    const t = await setup(dir.path);
    process.env.AWS_CONFIG_FILE = join(dir.path, "config");
    process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS = "true";
    t.set("media", "S3CAB_BUCKET=b\n");

    t.loadSet("media");

    assert.equal(await customEndpoint(), undefined);
  });
});

describe("envSource", () => {
  it("is undefined when no profile is set", async () => {
    await using dir = await mkTmpDir();
    const t = await setup(dir.path);

    assert.equal(t.envSource("AWS_PROFILE"), undefined);
  });

  it("reports 'your environment' for a shell/ambient profile s3cab didn't set", async () => {
    await using dir = await mkTmpDir();
    const t = await setup(dir.path);
    // Set directly on process.env — a shell export or a Node --env-file both land
    // here before s3cab's layering runs, indistinguishable from each other.
    process.env.AWS_PROFILE = "shellprof";

    assert.equal(t.envSource("AWS_PROFILE"), "your environment");
  });

  it("names the set config when the set layer supplies the profile", async () => {
    await using dir = await mkTmpDir();
    const t = await setup(dir.path);
    t.set("photos", "S3CAB_BUCKET=photobucket\nAWS_PROFILE=setprof\n");

    t.loadSet("photos");

    assert.equal(process.env.AWS_PROFILE, "setprof");
    assert.equal(t.envSource("AWS_PROFILE"), "set 'photos' config");
  });

  it("attributes the winning layer: a set profile overriding an ambient one", async () => {
    await using dir = await mkTmpDir();
    const t = await setup(dir.path);
    process.env.AWS_PROFILE = "shellprof";
    t.set("photos", "S3CAB_BUCKET=photobucket\nAWS_PROFILE=setprof\n");

    t.loadSet("photos");

    // The set value wins the merge, so the reported source follows it — not the
    // shadowed shell export.
    assert.equal(process.env.AWS_PROFILE, "setprof");
    assert.equal(t.envSource("AWS_PROFILE"), "set 'photos' config");
  });

  it("traces any variable, not just the profile", async () => {
    // The reason this takes a name: credentials arrive as a key just as often,
    // and a caller that assumed the profile would have to guess for the rest.
    await using dir = await mkTmpDir();
    const t = await setup(dir.path);
    process.env.AWS_REGION = "ambient";
    t.set(
      "photos",
      "S3CAB_BUCKET=photobucket\nAWS_ACCESS_KEY_ID=AKIAFROMSET\n",
    );

    t.loadSet("photos");

    assert.equal(t.envSource("AWS_ACCESS_KEY_ID"), "set 'photos' config");
    assert.equal(t.envSource("AWS_REGION"), "your environment");
    assert.equal(t.envSource("AWS_SECRET_ACCESS_KEY"), undefined);
  });
});
