import { createServer } from "node:net";
import { inspect } from "node:util";

import { ASSERTION_CODES, toHex, WITNESS_ERRORS } from "@clearshade/financing-registry";
import { ProofServerError } from "@midnightntwrk/midnight-js-types";
import { describe, expect, it } from "vitest";

import {
  backoffDelay,
  ClaimExists,
  ClaimNotFound,
  ExpiryBeyondCap,
  MidnightError,
  MidnightNetworkError,
  NotAMember,
  NotClaimOwner,
  ProofServerUnavailable,
  RegistryRefusal,
  RejectedOnChain,
  StaleMembershipRoot,
  StaleRegisteredAt,
  toMidnightError,
  withRetry,
} from "../src/index.js";
import { CLAIM_SECRET_A, filled } from "./fixtures.js";

/** An error as compact-runtime throws it for a failed assertion. */
const assertion = (message: string) =>
  Object.assign(new Error(`failed assert: ${message}`), { name: "CompactError" });

/** A Midnight.js error, as its `code` and `category` fields show it. */
const coded = (code: string, category: string, cause?: unknown) =>
  Object.assign(new Error(`midnight-js: ${code}`, { cause }), { code, category });

const noSleep = { sleep: () => Promise.resolve() };

describe("error_mapping_from_assertion_messages", () => {
  it("gives every assertion of the contract a refusal with its code", () => {
    for (const [message, code] of Object.entries(ASSERTION_CODES)) {
      const error = toMidnightError(assertion(message), { circuit: "registerClaim" });
      expect(error, message).toBeInstanceOf(RegistryRefusal);
      expect(error.code).toBe(code);
      expect(error.message.startsWith("registerClaim: ")).toBe(true);
    }
  });

  it("names the refusals a caller decides on", () => {
    const classOf = (message: string) => toMidnightError(assertion(message)).constructor;
    expect(classOf("Shipment already has an active claim")).toBe(ClaimExists);
    expect(classOf("Not a member")).toBe(NotAMember);
    expect(classOf("Path is not for this member")).toBe(NotAMember);
    expect(classOf("Not the claim owner")).toBe(NotClaimOwner);
    expect(classOf("No claim for this key")).toBe(ClaimNotFound);
    expect(classOf("Expiry beyond lifetime cap")).toBe(ExpiryBeyondCap);
    expect(classOf("registered_at is stale")).toBe(StaleRegisteredAt);
    // The others have a code and no class of their own.
    expect(classOf("Only the admin can do this")).toBe(RegistryRefusal);
    expect(toMidnightError(assertion("registered_at is in the future")).code).toBe("registered_at_in_future");
  });

  it("maps what a witness throws before any proof", () => {
    expect(toMidnightError(new Error(WITNESS_ERRORS.notAMember))).toBeInstanceOf(NotAMember);
    expect(toMidnightError(new Error(WITNESS_ERRORS.noClaimSecret)).code).toBe("claim_secret_missing");
    expect(toMidnightError(new Error(WITNESS_ERRORS.noMemberSecret)).code).toBe("member_secret_missing");
    expect(toMidnightError(new Error(WITNESS_ERRORS.noAdminSecret)).code).toBe("admin_secret_missing");
  });

  it("finds the assertion under the wrappers Midnight.js puts around it", () => {
    const inner = assertion("Shipment already has an active claim");
    const wrapped = coded(
      "MIDNIGHT_JS_P_CONTRACT_EXECUTION_FAILED",
      "REJECTED",
      new Error("circuit registerClaim failed", { cause: inner }),
    );
    expect(toMidnightError(wrapped)).toBeInstanceOf(ClaimExists);
    // In a list of failures, as ContractExecutionError keeps them.
    const listed = Object.assign(new Error("execution failed"), { errors: [new Error("other"), inner] });
    expect(toMidnightError(listed)).toBeInstanceOf(ClaimExists);
    // A refusal wins over the code of its wrapper.
    expect(toMidnightError(coded("MIDNIGHT_JS_X_SOMETHING", "TRANSIENT", inner))).toBeInstanceOf(ClaimExists);
  });

  it("does not take text that merely mentions a message for a refusal", () => {
    const error = toMidnightError(new Error("Shipment already has an active claim"));
    expect(error).not.toBeInstanceOf(RegistryRefusal);
    expect(error.code).toBe("midnight_failure");
  });

  it("passes a MidnightError through unchanged", () => {
    const original = new MidnightNetworkError("the indexer did not answer", false);
    expect(toMidnightError(original)).toBe(original);
  });
});

describe("failures of the transaction, the proof server and the network", () => {
  it("a transaction refused on chain is RejectedOnChain, and StaleMembershipRoot for registerClaim", () => {
    const failed = coded("MIDNIGHT_JS_C_TX_FAILED", "REJECTED");
    const register = toMidnightError(failed, { circuit: "registerClaim" });
    expect(register).toBeInstanceOf(StaleMembershipRoot);
    expect(register).toBeInstanceOf(RejectedOnChain);
    expect(register.code).toBe("stale_membership_root");
    const release = toMidnightError(failed, { circuit: "releaseClaim" });
    expect(release).toBeInstanceOf(RejectedOnChain);
    expect(release).not.toBeInstanceOf(StaleMembershipRoot);
    expect(release.code).toBe("rejected_on_chain");
  });

  it("reads the proof server's absence from the error Midnight.js itself raises", () => {
    const real = new ProofServerError("could not reach the proof server", undefined, {
      cause: new TypeError("fetch failed"),
    });
    expect(real.code).toBe("MIDNIGHT_JS_PR_PROOF_SERVER_UNAVAILABLE");
    const error = toMidnightError(real, { circuit: "registerClaim" });
    expect(error).toBeInstanceOf(ProofServerUnavailable);
    expect(error.code).toBe("proof_server_unavailable");
    // A wrapper around it changes nothing.
    expect(toMidnightError(new Error("call failed", { cause: real }))).toBeInstanceOf(ProofServerUnavailable);
  });

  it("a proof server that answers and refuses is not 'unavailable', and is not retried", () => {
    const refused = new ProofServerError("the proof server refused the request", 400);
    expect(refused.code).toBe("MIDNIGHT_JS_PR_PROOF_SERVER_REFUSED");
    const error = toMidnightError(refused);
    expect(error).not.toBeInstanceOf(ProofServerUnavailable);
    expect(error.code).toBe("midnight_failure");
  });

  it("a transient Midnight.js failure is a network error: retryable before sending, unknown after", () => {
    const transient = coded("MIDNIGHT_JS_PR_INDEXER_QUERY_FAILED", "TRANSIENT");
    const before = toMidnightError(transient, { submitted: false });
    expect(before).toBeInstanceOf(MidnightNetworkError);
    expect(before).toMatchObject({ submitted: false, code: "network_error" });
    const after = toMidnightError(transient, { submitted: true });
    expect(after).toMatchObject({ submitted: true, code: "outcome_unknown" });
    // Midnight.js's own "check on chain first" category is always an unknown outcome.
    expect(toMidnightError(coded("MIDNIGHT_JS_C_SUBMIT_REJECTION_UNDIAGNOSED", "UNCERTAIN"))).toMatchObject({
      submitted: true,
      code: "outcome_unknown",
    });
  });

  it("other Midnight.js failures are not retried", () => {
    for (const category of ["USAGE", "ENVIRONMENT", "INTEGRITY", "INTERNAL", "REJECTED"]) {
      const error = toMidnightError(coded("MIDNIGHT_JS_X_OTHER", category));
      expect(error.constructor).toBe(MidnightError);
      expect(error.code).toBe("midnight_failure");
    }
  });

  it("recognises a refused connection as Node reports it", async () => {
    // A port nothing listens on: bind one, note it, close it.
    const port = await new Promise<number>((resolve) => {
      const server = createServer();
      server.listen(0, "127.0.0.1", () => {
        const { port: free } = server.address() as { port: number };
        server.close(() => resolve(free));
      });
    });
    const failure: unknown = await fetch(`http://127.0.0.1:${port}/`).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(TypeError);
    const error = toMidnightError(failure, { submitted: false });
    expect(error).toBeInstanceOf(MidnightNetworkError);
    expect(error).toMatchObject({ submitted: false });
    expect(error.causes.map((cause) => cause.code)).toContain("ECONNREFUSED");
  });

  it("recognises a timeout", () => {
    const timeout = Object.assign(new Error("The operation was aborted due to timeout"), {
      name: "TimeoutError",
    });
    expect(toMidnightError(timeout)).toBeInstanceOf(MidnightNetworkError);
  });

  it("anything else is a failure that is not retried", () => {
    for (const failure of [new Error("boom"), "text", undefined, null, 42, { message: "odd" }]) {
      const error = toMidnightError(failure);
      expect(error.constructor).toBe(MidnightError);
      expect(error.code).toBe("midnight_failure");
    }
  });
});

describe("what an error keeps of its cause", () => {
  it("keeps name, code and message as text, and not the causing object", () => {
    const privateState = { memberSecret: filled(0xa1) };
    const cause = Object.assign(new Error("inner"), { privateState });
    const failure = Object.assign(new Error("outer", { cause }), {
      code: "MIDNIGHT_JS_C_TX_FAILED",
      privateState,
    });
    const error = toMidnightError(failure, { circuit: "releaseClaim" });

    expect(error.causes).toEqual([
      { name: "Error", code: "MIDNIGHT_JS_C_TX_FAILED", message: "outer" },
      { name: "Error", message: "inner" },
    ]);
    expect(error.cause).toBeUndefined();
    expect(inspect(error, { depth: 10, showHidden: true })).not.toContain(toHex(filled(0xa1)));
    expect(inspect(error, { depth: 10, showHidden: true })).not.toContain("privateState");
  });

  it("scrubs the secrets of the call from every message, in either case", () => {
    const secret = toHex(CLAIM_SECRET_A);
    const failure = new Error(`bad witness ${secret}`, {
      cause: new Error(`received ${secret.toUpperCase()} twice ${secret}`),
    });
    const error = toMidnightError(failure, { secrets: [CLAIM_SECRET_A] });
    const text = inspect(error, { depth: 10 }) + JSON.stringify(error.causes);
    expect(text.toLowerCase()).not.toContain(secret);
    expect(error.causes[1]?.message).toBe("received [secret] twice [secret]");
  });

  it("survives a cause chain that loops", () => {
    const a = new Error("a");
    const b = new Error("b", { cause: a });
    a.cause = b;
    expect(toMidnightError(a).causes.map((cause) => cause.message)).toEqual(["a", "b"]);
  });
});

describe("retry", () => {
  /** An attempt that fails with `failures` in turn and then succeeds. */
  const failing = (...failures: Error[]) => {
    let calls = 0;
    const attempt = () => {
      const failure = failures[calls];
      calls += 1;
      return failure === undefined ? Promise.resolve(`ok after ${calls}`) : Promise.reject(failure);
    };
    return { attempt, calls: () => calls };
  };
  const recorded = () => {
    const delays: number[] = [];
    return { delays, options: { sleep: (ms: number) => (delays.push(ms), Promise.resolve()) } };
  };
  const proofDown = () =>
    new ProofServerUnavailable("proof_server_unavailable", "the proof server did not answer");
  const onChain = () => new StaleMembershipRoot("stale_membership_root", "refused on chain");

  it("backs off 1 s, 2 s, 4 s, 8 s and caps at 30 s", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(backoffDelay)).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
    ]);
  });

  describe("retries_proof_server_unavailable_with_backoff", () => {
    it("tries again after 1 s and 2 s and returns the result", async () => {
      const { attempt, calls } = failing(proofDown(), proofDown());
      const { delays, options } = recorded();
      await expect(withRetry(attempt, options)).resolves.toBe("ok after 3");
      expect(calls()).toBe(3);
      expect(delays).toEqual([1_000, 2_000]);
    });

    it("gives up after five attempts with ProofServerUnavailable, and nothing is left unhandled", async () => {
      const { attempt, calls } = failing(
        proofDown(),
        proofDown(),
        proofDown(),
        proofDown(),
        proofDown(),
        proofDown(),
      );
      const { delays, options } = recorded();
      await expect(withRetry(attempt, options)).rejects.toBeInstanceOf(ProofServerUnavailable);
      expect(calls()).toBe(5);
      expect(delays).toEqual([1_000, 2_000, 4_000, 8_000]);
    });

    it("treats a network failure before sending the same way", async () => {
      const { attempt, calls } = failing(new MidnightNetworkError("the indexer did not answer", false));
      const { delays, options } = recorded();
      await expect(withRetry(attempt, options)).resolves.toBe("ok after 2");
      expect(calls()).toBe(2);
      expect(delays).toEqual([1_000]);
    });
  });

  it("never retries once the transaction was sent: the outcome is unknown", async () => {
    const { attempt, calls } = failing(new MidnightNetworkError("lost the connection", true));
    const { delays, options } = recorded();
    await expect(withRetry(attempt, options)).rejects.toMatchObject({
      code: "outcome_unknown",
      submitted: true,
    });
    expect(calls()).toBe(1);
    expect(delays).toEqual([]);
  });

  describe("retries_stale_membership_root_then_succeeds", () => {
    it("tries again at once, with no wait", async () => {
      const { attempt, calls } = failing(onChain());
      const { delays, options } = recorded();
      await expect(withRetry(attempt, options)).resolves.toBe("ok after 2");
      expect(calls()).toBe(2);
      expect(delays).toEqual([]);
    });

    it("gives up after three attempts with StaleMembershipRoot", async () => {
      const { attempt, calls } = failing(onChain(), onChain(), onChain(), onChain());
      await expect(withRetry(attempt, noSleep)).rejects.toBeInstanceOf(StaleMembershipRoot);
      expect(calls()).toBe(3);
    });
  });

  describe("does_not_retry_claim_exists", () => {
    it("throws a refusal at once", async () => {
      const { attempt, calls } = failing(assertion("Shipment already has an active claim"));
      const { delays, options } = recorded();
      await expect(withRetry(attempt, options)).rejects.toBeInstanceOf(ClaimExists);
      expect(calls()).toBe(1);
      expect(delays).toEqual([]);
    });

    it("throws any other refusal, and any unknown failure, at once", async () => {
      for (const failure of [
        assertion("Not the claim owner"),
        assertion("registered_at is stale"),
        new Error("boom"),
      ]) {
        const { attempt, calls } = failing(failure);
        await expect(withRetry(attempt, noSleep)).rejects.toBeInstanceOf(MidnightError);
        expect(calls()).toBe(1);
      }
    });
  });

  it("counts backoff failures and on-chain rejections separately", async () => {
    const { attempt, calls } = failing(proofDown(), onChain(), proofDown(), onChain());
    const { delays, options } = recorded();
    await expect(withRetry(attempt, options)).resolves.toBe("ok after 5");
    expect(calls()).toBe(5);
    expect(delays).toEqual([1_000, 2_000]);
  });

  it("tells the caller about each retry, with the error and the wait", async () => {
    const seen: [string, number, number][] = [];
    const { attempt } = failing(proofDown(), onChain());
    await withRetry(attempt, {
      ...noSleep,
      onRetry: (error, attemptNumber, delayMs) => seen.push([error.code, attemptNumber, delayMs]),
    });
    expect(seen).toEqual([
      ["proof_server_unavailable", 1, 1_000],
      ["stale_membership_root", 2, 0],
    ]);
  });
});
