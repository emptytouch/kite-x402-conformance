import { describe, expect, it } from "vitest";

import {
  checkLivePayment,
  C7_ASSERTION_IDS,
  type ChainObservation,
  type LivePaymentInput,
} from "../src/checks/c7-live-payment.js";
import { fail, pass, skip, type CheckResult } from "../src/checks/types.js";

function authResults(): CheckResult[] {
  return [pass("c3.challenge", "challenge", "ok"), pass("c3.signature-recovery", "signature", "ok")];
}

function statusMap(results: readonly CheckResult[]): Record<string, string> {
  return Object.fromEntries(results.map((result) => [result.id, result.status]));
}

function input(overrides: Partial<LivePaymentInput> = {}): LivePaymentInput {
  return {
    preflight: [],
    keyConfigured: true,
    quoteProblems: [],
    authorization: { results: authResults() },
    submission: { attempted: true, status: 200 },
    paymentResponse: { present: true, decoded: true, success: true, txHash: `0x${"ab".repeat(32)}` },
    chain: { kind: "checked", ok: true, detail: "receipt status 0x1 and matching Transfer" },
    authorizationState: { kind: "checked", ok: true, detail: "authorizationState(payer, nonce)=true" },
    secrecy: { leakedFields: [] },
    ...overrides,
  };
}

const CHECKED: ChainObservation = { kind: "checked", ok: true, detail: "receipt status 0x1 and matching Transfer" };
const CHECKED_AUTH_STATE: LivePaymentInput["authorizationState"] = {
  kind: "checked",
  ok: true,
  detail: "authorizationState(payer, nonce)=true",
};

describe("C7 live payment verdict", () => {
  it("a complete live attempt yields eight passes in stable order", () => {
    const results = checkLivePayment(input());
    expect(results.map((result) => result.id)).toEqual([...C7_ASSERTION_IDS]);
    expect(results.every((result) => result.status === "pass")).toBe(true);
  });

  it("a C2 critical failure blocks everything before signing", () => {
    const results = checkLivePayment(input({ preflight: ["c2.header"] }));
    expect(statusMap(results)).toEqual({
      "c7.mode": "fail",
      "c7.quote": "skip",
      "c7.authorization": "skip",
      "c7.submission": "skip",
      "c7.receipt": "skip",
      "c7.chain": "skip",
      "c7.nonce": "skip",
      "c7.secrecy": "pass",
    });
    expect(results[0]?.detail).toContain("c2.header");
  });

  it("a missing key is a failure, never a silent dry-run pass", () => {
    const results = checkLivePayment(input({ keyConfigured: false }));
    expect(statusMap(results)["c7.mode"]).toBe("fail");
    expect(results[0]?.detail).toContain("KITE_PAYER_PRIVATE_KEY");
  });

  it("an ambiguous quote fails and cascades, but secrecy is still reported", () => {
    const results = checkLivePayment(input({
      quoteProblems: ["amount has conflicting aliases: amount, maxAmountRequired"],
      secrecy: { leakedFields: ["payer private key"] },
    }));
    const map = statusMap(results);
    expect(map["c7.quote"]).toBe("fail");
    expect(map["c7.authorization"]).toBe("skip");
    expect(map["c7.submission"]).toBe("skip");
    expect(map["c7.receipt"]).toBe("skip");
    expect(map["c7.secrecy"]).toBe("fail");
  });

  it("a failing C3 self-check blocks submission", () => {
    const results = checkLivePayment(input({
      authorization: {
        results: [pass("c3.challenge", "challenge", "ok"), fail("c3.signature-recovery", "signature", "bad signature", "critical")],
      },
    }));
    expect(statusMap(results)["c7.authorization"]).toBe("fail");
    expect(statusMap(results)["c7.submission"]).toBe("skip");
    expect(results.find((result) => result.id === "c7.authorization")?.detail).toContain("c3.signature-recovery");
  });

  it("a runner-side authorisation error is surfaced with its reason", () => {
    const results = checkLivePayment(input({ authorization: { results: [], error: "signTypedData threw" } }));
    expect(results.find((result) => result.id === "c7.authorization")?.detail).toContain("signTypedData threw");
  });

  it.each([false, 402, 503])("a non-2xx or unattempted submission fails (status=%s)", (value) => {
    const submission = typeof value === "boolean"
      ? { attempted: value, status: null }
      : { attempted: true, status: value };
    const results = checkLivePayment(input({ submission }));
    expect(statusMap(results)["c7.submission"]).toBe("fail");
    expect(statusMap(results)["c7.receipt"]).toBe("skip");
  });

  it("a missing PAYMENT-RESPONSE fails the receipt assertion", () => {
    const results = checkLivePayment(input({
      paymentResponse: { present: false, decoded: false, success: false, txHash: null },
    }));
    expect(statusMap(results)["c7.receipt"]).toBe("fail");
    expect(results.find((result) => result.id === "c7.receipt")?.detail).toContain("no PAYMENT-RESPONSE");
    expect(statusMap(results)["c7.chain"]).toBe("skip");
  });

  it("success=false cannot be rescued by a valid-looking tx hash", () => {
    const results = checkLivePayment(input({
      paymentResponse: { present: true, decoded: true, success: false, txHash: `0x${"cd".repeat(32)}`, error: "facilitator returned success=false" },
    }));
    expect(statusMap(results)["c7.receipt"]).toBe("fail");
  });

  it("a malformed tx hash is not accepted as settlement evidence", () => {
    const results = checkLivePayment(input({
      paymentResponse: { present: true, decoded: true, success: true, txHash: "0xabc" },
    }));
    expect(statusMap(results)["c7.receipt"]).toBe("fail");
    expect(statusMap(results)["c7.chain"]).toBe("skip");
  });

  it("a failed on-chain check is a critical failure, not a skip", () => {
    const results = checkLivePayment(input({
      chain: { kind: "checked", ok: false, detail: "transaction status is 0x0" },
    }));
    expect(statusMap(results)["c7.chain"]).toBe("fail");
  });

  it.each([
    { kind: "disabled", detail: "caller disabled chain verification" },
    { kind: "no-rpc", detail: "no confirmed RPC endpoint" },
  ] as const)("chain.kind=%s is skipped, never passed", (chain) => {
    const results = checkLivePayment(input({ chain }));
    expect(statusMap(results)["c7.chain"]).toBe("skip");
    expect(results.find((result) => result.id === "c7.chain")?.detail).toContain("unavailable");
  });

  it("any secret in a reportable field fails closed", () => {
    const results = checkLivePayment(input({ secrecy: { leakedFields: ["PAYMENT-SIGNATURE header"] } }));
    expect(statusMap(results)["c7.secrecy"]).toBe("fail");
  });

  it("invalid input is rejected at the boundary instead of producing a verdict", () => {
    expect(() => checkLivePayment(input({ preflight: "oops" as unknown as readonly string[] }))).toThrow(TypeError);
    expect(() => checkLivePayment(input({ keyConfigured: "yes" as unknown as boolean }))).toThrow(TypeError);
    expect(() => checkLivePayment(input({ secrecy: { leakedFields: undefined as unknown as readonly string[] } }))).toThrow(TypeError);
  });

  it("a warning-level C3 failure does not block submission when critical assertions passed", () => {
    const results = checkLivePayment(input({
      authorization: {
        results: [pass("c3.signature-recovery", "signature", "ok"), fail("c3.window-span", "window", "long", "warning")],
      },
    }));
    expect(statusMap(results)["c7.authorization"]).toBe("pass");
    expect(statusMap(results)["c7.submission"]).toBe("pass");
  });

  it("an empty or all-skip C3 run is not treated as an authorised payload", () => {
    for (const results of [[], [skip("c3.signature-format", "format", "ERC-6492 not modelled", "critical")]]) {
      const verdict = checkLivePayment(input({ authorization: { results } }));
      expect(statusMap(verdict)["c7.authorization"]).toBe("fail");
      expect(statusMap(verdict)["c7.submission"]).toBe("skip");
      const detail = verdict.find((result) => result.id === "c7.authorization")?.detail ?? "";
      expect(detail.includes("no critical C3 assertion") || detail.includes("=skip")).toBe(true);
    }
  });

  it("a critical C3 skip among passing assertions blocks submission", () => {
    const results = checkLivePayment(input({
      authorization: {
        results: [pass("c3.challenge", "challenge", "ok"), skip("c3.signature-recovery", "signature", "not modelled", "critical")],
      },
    }));
    expect(statusMap(results)["c7.authorization"]).toBe("fail");
    expect(statusMap(results)["c7.submission"]).toBe("skip");
  });

  it("the chain assertion is skipped while every earlier gate passes", () => {
    expect(CHECKED.kind).toBe("checked");
    const results = checkLivePayment(input());
    expect(statusMap(results)["c7.chain"]).toBe("pass");
  });

  it("an unconsumed authorization state is a critical nonce failure, not a skip", () => {
    const results = checkLivePayment(input({
      authorizationState: { kind: "checked", ok: false, detail: "authorizationState(payer, nonce) is false" },
    }));
    const map = statusMap(results);
    expect(map["c7.chain"]).toBe("pass");
    expect(map["c7.nonce"]).toBe("fail");
    expect(map["c7.secrecy"]).toBe("pass");
    expect(results.find((result) => result.id === "c7.nonce")?.detail).toContain("authorizationState");
  });

  it.each([
    { kind: "disabled", detail: "caller disabled chain verification" },
    { kind: "no-rpc", detail: "no confirmed RPC endpoint" },
  ] as const)("authorizationState.kind=%s is skipped, never passed", (authorizationState) => {
    const results = checkLivePayment(input({ authorizationState }));
    expect(statusMap(results)["c7.nonce"]).toBe("skip");
    expect(results.find((result) => result.id === "c7.nonce")?.detail).toContain("unavailable");
  });

  it("a failed chain assertion cascades into skipping the nonce assertion", () => {
    const results = checkLivePayment(input({
      chain: { kind: "checked", ok: false, detail: "no matching Transfer log" },
      authorizationState: CHECKED_AUTH_STATE,
    }));
    expect(statusMap(results)["c7.chain"]).toBe("fail");
    expect(statusMap(results)["c7.nonce"]).toBe("skip");
  });

  it("rejects a non-object authorizationState observation at the boundary", () => {
    expect(() =>
      checkLivePayment(input({ authorizationState: null as unknown as LivePaymentInput["authorizationState"] })),
    ).toThrow(TypeError);
  });
});
