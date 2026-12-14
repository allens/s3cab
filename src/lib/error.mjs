// How s3cab shapes its *own* errors — a deliberate three-way mix, decided by two
// orthogonal questions, not an inconsistency:
//
//   1. Is the error caught by *type* at some catch site to branch behaviour?
//        yes → an Error *subclass* (e.g. `ParseArgsError`, `MissingArgError`,
//              `ValidationError`), so the catch can `instanceof` it. `ParseArgsError`
//              also guarantees a discriminator (`code`) across many throw sites by
//              setting it once in the constructor. Reserve a subclass for owned types
//              whose identity is read — `ParseArgsError`/`ValidationError` drive the
//              CLI's exit code (`isInputError` → 2), and `MissingArgError` decides
//              whether the dispatcher may re-spell the message (ADR-0038).
//        no  → a plain `Error`; nothing inspects its type, it just flows to the
//              CLI's top-level catch (src/s3cab.mjs) which prints `message`.
//   2. (plain-Error branch only) Is the message heavy / actionable / reused?
//        yes → a named factory returning `new Error(msg, { cause })` —
//              `noCredentialsError` / `expiredCredentialsError` (auth.mjs),
//              `collisionError` (commands/setup.mjs).
//        no  → an inline `throw new Error("…")` at the site (the URI /
//              validation / invariant throws).
//
// Foreign errors we can't subclass (Node's `ERR_PARSE_ARGS_UNKNOWN_OPTION`, the
// AWS SDK's `ExpiredToken` / `NotFound`) sit outside this — match them by
// `code` / `name`, as `isUsageError` and the s3.mjs guards do, or by HTTP status
// where a name can't be relied on: `isAnyNotFound` (any 404, whatever its body,
// since one the SDK's parser refuses has no name) and `isRefusedWithoutReason`
// (a 403 with no body). The *wording* of user-facing messages is ADR-0030; this
// is only about their *shape*.

export class ParseArgsError extends Error {
  /**
   * @param {string} message
   * @param {ErrorOptions & { argName?: string }} [options]
   */
  constructor(message, options) {
    super(message, options);
    this.code = "ERR_PARSE_ARGS";
    /**
     * The registry arg this concerns (plain name, e.g. `set`/`bucket`), so the
     * dispatcher can gloss the error with its description (ADR-0038). Undefined
     * for generic parse failures that name no single arg. Naming an arg is *only*
     * a request for that gloss — it does not license rewriting the message, which
     * is what {@link MissingArgError} exists to signal (`aws` names `from-stack`
     * on its `--save needs --from-stack` error and must keep its own wording).
     * @type {string | undefined}
     */
    this.argName = options?.argName;
  }
}

/**
 * A bad argument *value* — e.g. an invalid set name or bucket. An input error
 * (exit 2) like a parse failure, but it carries its own tailored fix, so unlike
 * `ParseArgsError` it does NOT also dump the generic usage block. Reserve it for
 * malformed argument *values*; operational/state failures (directory not found, a
 * name already claimed) stay plain Errors at exit 1.
 */
export class ValidationError extends Error {
  /**
   * @param {string} message
   * @param {ErrorOptions} [options]
   */
  constructor(message, options) {
    super(message, options);
    this.name = "ValidationError";
  }
}

/**
 * Roles Anywhere's `CreateSession` endpoint answered, and the answer was not a
 * session: a rejection (a 403 for a profile or trust anchor the region doesn't
 * know, a 400 for a certificate the trust anchor doesn't vouch for), a body that
 * wasn't the session JSON, or a connected socket that went silent past the
 * timeout — raised by `createSession` / `sessionTimeoutError` (lib/roles-anywhere.mjs).
 *
 * A subclass because `resolveCredentials` (lib/auth.mjs) catches it *by type* to
 * branch behaviour: these are a **credential** failure and get the same set-scoped
 * "no credentials for set X, looked in …" frame the standard chain's failures get
 * ([ADR-0075](../../docs/adr/0075-resolve-time-credential-expiry.md)). Anything
 * else the request throws — an `ENOTFOUND`/`ECONNRESET` from the socket — is a
 * transport failure that must reach the request-time relay (lib/s3.mjs) untouched,
 * so its errno still drives the network retry.
 */
export class RolesAnywhereSessionError extends Error {
  /**
   * @param {string} message
   * @param {ErrorOptions} [options]
   */
  constructor(message, options) {
    super(message, options);
    this.name = "RolesAnywhereSessionError";
  }
}

/**
 * The exit code for a run the user interrupted: 128 + SIGINT(2), the shell's
 * convention for a signal-terminated process. One constant rather than a
 * signal→code table — Ctrl+C is the documented interrupt, and on the
 * best-effort SIGHUP/SIGTERM paths the console is going away anyway, so nobody
 * reads the code.
 */
export const EXIT_INTERRUPTED = 130;

/**
 * A run the user stopped with Ctrl+C (or SIGHUP/SIGTERM) part-way through —
 * thrown by the snapshot writer once it has parked its work
 * ([ADR-0067](../../docs/adr/0067-park-hashes-on-interrupt.md)). A subclass
 * because the CLI catches it *by type* to branch behaviour: a deliberate stop
 * prints as a stop and exits {@link EXIT_INTERRUPTED}, never as an `ERROR:` at
 * exit 1.
 */
export class InterruptedError extends Error {
  /**
   * @param {string} message
   * @param {ErrorOptions} [options]
   */
  constructor(message, options) {
    super(message, options);
    this.name = "InterruptedError";
  }
}

/**
 * The bytes actually streamed to the store did not hash to the digest the
 * caller promised — raised by `putFile` (lib/s3.mjs) before the upload
 * completes, so throwing it certifies the store holds nothing wrong.
 * The one way this happens in practice is a file rewritten mid-transfer: the
 * drift guard re-checks size/mtime before the PUT starts, but a multipart
 * upload re-reads the file for minutes, and a write landing inside that window
 * produces bytes that are not the preimage of the object's key.
 *
 * A subclass because `uploadObjects` (lib/upload.mjs) catches it *by type* to
 * branch behaviour: this is a per-file drift (skip the file, keep uploading the
 * rest, report it like every other drift), while any other `putFile` throw is a
 * transport failure that stops the remaining transfers. `upload --file` catches
 * it too, to say the file changed.
 */
export class ContentMismatchError extends Error {
  /**
   * @param {string} message
   * @param {ErrorOptions} [options]
   */
  constructor(message, options) {
    super(message, options);
    this.name = "ContentMismatchError";
  }
}

/**
 * A downloaded object whose bytes do not hash to its key — the stored copy is
 * corrupt. Raised by `writeFileAtomic` (lib/atomic-file.mjs) after it has
 * discarded the bad bytes, so nothing wrong lands on disk. The download-side
 * twin of {@link ContentMismatchError}, kept a separate type because the two
 * certify opposite things: that one says the store holds nothing wrong, this
 * one says it does.
 *
 * A subclass because `restore` catches it *by type* to branch behaviour: a
 * corrupt object is one file's casualty (report it, restore the rest, exit 1),
 * while any other fetch failure — network, credentials — is wrong about the
 * whole run and aborts it.
 */
export class IntegrityError extends Error {
  /**
   * @param {string} message
   * @param {ErrorOptions} [options]
   */
  constructor(message, options) {
    super(message, options);
    this.name = "IntegrityError";
  }
}

/**
 * Something already at the destination of a write told not to replace it —
 * `writeFileAtomic`'s `noClobber` — found once the bytes are verified. What is
 * there is left alone, and no temp is left beside it.
 *
 * A subclass because `restore` catches it *by type*: what is there then decides
 * the report (skipped, collided or blocked), where a plain `EEXIST` would read
 * as the file's temp being in the way.
 */
export class DestinationExistsError extends Error {
  /**
   * @param {string} message
   * @param {ErrorOptions} [options]
   */
  constructor(message, options) {
    super(message, options);
    this.name = "DestinationExistsError";
  }
}

/**
 * A file whose read returned another number of bytes than its `lstat` reported:
 * it changed while `fileProps` (lib/file-props.mjs) hashed it.
 *
 * A subclass because `upload --file` and the folder seed (`uploadDir`) catch it
 * *by type*, to report the file as changed rather than unreadable. The snapshot
 * pass needs no type: any hashing failure there is an `#error` row.
 */
export class ChangedWhileReadError extends Error {
  /**
   * @param {string} message
   * @param {ErrorOptions} [options]
   */
  constructor(message, options) {
    super(message, options);
    this.name = "ChangedWhileReadError";
  }
}

/**
 * A set whose `env` names no bucket (`readSet`, lib/sets.mjs).
 *
 * A subclass because `find` catches it *by type*: such a set can't be shown to
 * share the searched set's bucket, so the other-copies check leaves it out,
 * where any other failure to read a set fails the search.
 */
export class NoBucketError extends Error {
  /**
   * @param {string} message
   * @param {ErrorOptions} [options]
   */
  constructor(message, options) {
    super(message, options);
    this.name = "NoBucketError";
  }
}

/**
 * A set this machine doesn't hold (`assertHeld`, lib/set-marker.mjs).
 *
 * A subclass because `forget` catches it *by type* inside the retire lock: by
 * then its snapshots are deleted, so a takeover elsewhere is an outcome to
 * report beside the audit record, not a failure.
 */
export class NotHeldError extends Error {
  /**
   * @param {string} message
   * @param {string | undefined} holder - The marker's `OWNER`, if it has one
   */
  constructor(message, holder) {
    super(message);
    this.name = "NotHeldError";
    this.holder = holder;
  }
}

/**
 * The missing-argument sentence, given an argument's *display* form. One home for
 * the wording, two callers: {@link MissingArgError} composes it from the plain
 * name at the throw site, and the dispatcher recomposes it from the registry's
 * spelling — `<snapshot>` for a positional, `-b, --bucket` for a flag (ADR-0038).
 * A command module can't render that spelling itself: it would have to import the
 * registry that imports it.
 * @param {string} display - The argument as shown to the user, e.g. `-b, --bucket`
 * @returns {string}
 */
export const missingArg = (display) => `Missing required argument: ${display}`;

/**
 * "You left out a required argument" — the one usage error the dispatcher is
 * allowed to *rewrite*, re-spelling the arg from the registry so a flag shows its
 * short form (ADR-0038). That permission is the whole reason this is a subclass
 * rather than a `ParseArgsError` with a flag set: `argName` alone means only
 * "gloss me with this arg's description", and other errors set it for exactly
 * that (`aws`'s `--save needs --from-stack`), so identity is what separates the
 * two. The message stores the *bare* name; every CLI path replaces it, so the
 * undecorated form surfaces only to a direct caller (a unit test) or when the
 * name isn't in the registry at all, which is a bug rather than a user error.
 */
export class MissingArgError extends ParseArgsError {
  /**
   * @param {string} name - The argument's plain name, e.g. `bucket`
   */
  constructor(name) {
    super(missingArg(name), { argName: name });
  }
}

/**
 * Assert a required argument is present, throwing {@link MissingArgError} if it is
 * missing or empty. Covers positionals *and* options with one helper: the two used
 * to differ only in the decoration they wrote into the message (`<set>` vs
 * `--set`), and that now comes from the registry, which already knows which map
 * the name lives in. Required options exist because a command with a bulk
 * positional operand addresses its target by flag
 * ([ADR-0062](../../docs/adr/0062-bulk-operands-positional-addressing-by-flag.md)):
 * `--set` on `setup`/`restore`/`forget`, and `--bucket` on `setup`.
 * @param {unknown} value - The value to check
 * @param {string} name - The argument's plain name, e.g. `bucket`
 * @returns {asserts value}
 */
export function requireArg(value, name) {
  if (!value) {
    throw new MissingArgError(name);
  }
}

/**
 * Blank the session tokens an AWS error reply echoes back, before s3cab prints
 * the error. The SDK copies every field of the reply onto the error.
 * SignatureDoesNotMatch's canonical request carries the signed token header
 * (`x-amz-security-token`, or `x-amz-s3session-token` for a directory bucket):
 * as text in S3's `CanonicalRequest`, as hex bytes in `CanonicalRequestBytes`,
 * and in the message from a query-protocol service like CloudFormation, which
 * also keeps the reply as a nested `Error` object, and so in the stack too.
 * ExpiredToken's and InvalidToken's `Token-0` is the token itself. Changes each
 * error in the `cause` chain in place, so a debug dump still reads as the error
 * it is.
 * @param {unknown} error
 */
export function redactEchoedCredentials(error) {
  for (
    let fault = /** @type {any} */ (error);
    fault && typeof fault === "object";
    fault = fault.cause
  ) {
    // Own names, not keys: `message` and `stack` aren't enumerable.
    redactFields(fault, Object.getOwnPropertyNames(fault));
  }
}

/**
 * `redactEchoedCredentials` for one object's `keys`, and the plain objects under
 * them. Only plain ones: `$response` holds the live reply stream.
 * @param {any} target
 * @param {string[]} keys
 */
function redactFields(target, keys) {
  for (const key of keys) {
    const value = target[key];
    if (key === "CanonicalRequestBytes" || /^Token-\d+$/.test(key)) {
      target[key] = "[redacted]";
    } else if (typeof value === "string") {
      const redacted = value.replace(
        /(x-amz-[\w-]*token:)[^\r\n]*/gi,
        "$1[redacted]",
      );
      if (redacted !== value) {
        target[key] = redacted;
      }
    } else if (value && Object.getPrototypeOf(value) === Object.prototype) {
      redactFields(value, Object.keys(value));
    }
  }
}

/**
 * Whether an error should print command usage alongside its message — our own
 * ParseArgsError, or any of Node parseArgs' argument failures (unknown option,
 * but also a missing/invalid option value, e.g. `--bucket` with no value). Both
 * are usage-triggering failures, just thrown from different places. Matching the
 * whole `ERR_PARSE_ARGS*` family (not one exact code) keeps every malformed
 * invocation on the usage path.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isUsageError(error) {
  return (
    error instanceof ParseArgsError ||
    String(/** @type {NodeJS.ErrnoException} */ (error)?.code).startsWith(
      "ERR_PARSE_ARGS",
    )
  );
}

/**
 * Whether an error is the user's bad input (CLI exit 2) rather than a runtime
 * failure (exit 1): any usage error, plus a value `ValidationError`.
 * `isUsageError` — whether to also print the usage block — is the structural
 * *subset* of this, so every usage error is an input error but not vice versa.
 * @param {unknown} error
 * @returns {boolean}
 */
export const isInputError = (error) =>
  isUsageError(error) || error instanceof ValidationError;

/**
 * The CLI's exit code for a caught error — {@link EXIT_INTERRUPTED} for a
 * deliberate stop, 2 for bad input, 1 for anything else. `src/s3cab.mjs`'s
 * top-level catch sets `process.exitCode` from this.
 * @param {unknown} error
 * @returns {number}
 */
export const exitCodeFor = (error) =>
  error instanceof InterruptedError
    ? EXIT_INTERRUPTED
    : isInputError(error)
      ? 2
      : 1;

/**
 * Whether an error is the filesystem "no such file or directory" error — the
 * common "treat a missing file as absent, rethrow everything else" guard.
 * Keeps the unknown→ErrnoException cast in one place.
 * @param {unknown} error
 */
export const isENOENT = (error) =>
  /** @type {NodeJS.ErrnoException} */ (error)?.code === "ENOENT";

/**
 * The printable text of an error — including the ones that carry none, which is
 * the whole reason this exists. Node builds a **message-less** `AggregateError`
 * when every address a host resolves to fails to connect: its happy-eyeballs
 * path tries them all, collects the failures in `.errors`, and leaves `.message`
 * empty. S3 endpoints resolve to several addresses, so a network dropping
 * mid-upload printed as a bare `ERROR:` with nothing after it — the one way an
 * error can tell the user less than nothing. Joining the sub-errors is the only
 * way that failure says anything at all, and falling back to `name` means no
 * empty message can ever reach the terminal blank again.
 *
 * The aggregate branch *falls through* rather than returning: an `AggregateError`
 * carrying no sub-errors would otherwise join to `""` and hand the caller the very
 * blank line this exists to prevent. Node's happy-eyeballs path always supplies at
 * least one, so that shape is not reachable from the failure this was written for
 * — but a backstop with a hole in it is not a backstop.
 * @param {unknown} error
 * @returns {string}
 */
export function errorText(error) {
  if (!Error.isError(error)) {
    return String(error);
  }
  if (!error.message && error instanceof AggregateError) {
    const detail = error.errors.map((cause) => errorText(cause)).join("; ");
    if (detail) {
      return detail;
    }
  }
  return error.message || error.name;
}
