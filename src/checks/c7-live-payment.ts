/**
 * C7 — explicit opt-in live payment evidence.
 *
 * This is a pure verdict layer. It never reads an environment variable, never
 * fetches, and never sees a private key: the runner injects booleans and
 * observations. Keeping that boundary is what makes the assertions testable
 * with adversarial inputs and makes a `pass` meaningful — a service cannot
 * talk this layer into "settled" by echoing a header, because the runner is the
 * only source of the fields below.
 */

import { fail, pass, skip, type CheckLevel, type CheckResult } from "./types.js";

export type ChainObservation =
  | { readonly kind: "disabled" | "no-rpc"; readonly detail: string }
  | {
      readonly kind: "checked";
      readonly ok: boolean;
      readonly detail: string;
      /** Canonical hex block number of the verified receipt; required for a successful check. */
      readonly blockNumber?: string;
    };

export type AuthorizationStateObservation =
  | { readonly kind: "disabled" | "no-rpc"; readonly detail: string }
  | { readonly kind: "checked"; readonly ok: boolean; readonly detail: string };

export interface SubmissionObservation {
  readonly attempted: boolean;
  readonly status: number | null;
  readonly error?: string;
}

export interface PaymentResponseObservation {
  readonly present: boolean;
  readonly decoded: boolean;
  readonly success: boolean;
  readonly txHash: string | null;
  readonly error?: string;
}

export interface LivePaymentInput {
  /** C2 critical failures and runner-level blockers. Empty means ready to pay. */
  readonly preflight: readonly string[];
  /** Boolean only. The raw key must never reach this module. */
  readonly keyConfigured: boolean;
  /** Why the advertised quote cannot be paid. Empty means payable. */
  readonly quoteProblems: readonly string[];
  /** Local C3 self-check of the payload we built, before submitting it. */
  readonly authorization: {
    readonly results: readonly CheckResult[];
    readonly error?: string;
  };
  readonly submission: SubmissionObservation;
  readonly paymentResponse: PaymentResponseObservation;
  readonly chain: ChainObservation;
  /** On-chain EIP-3009 authorizationState(authorizer, nonce) for the exact signed nonce. */
  readonly authorizationState: AuthorizationStateObservation;
  /** Field names in which the runner found secret material. */
  readonly secrecy: { readonly leakedFields: readonly string[] };
}

const ID = {
  mode: "c7.mode",
  quote: "c7.quote",
  authorization: "c7.authorization",
  submission: "c7.submission",
  receipt: "c7.receipt",
  chain: "c7.chain",
  nonce: "c7.nonce",
  secrecy: "c7.secrecy",
} as const;

const ORDER = [
  ID.mode,
  ID.quote,
  ID.authorization,
  ID.submission,
  ID.receipt,
  ID.chain,
  ID.nonce,
  ID.secrecy,
] as const;

const TITLES: Record<string, string> = {
  [ID.mode]: "live mode is explicitly enabled and all preconditions hold",
  [ID.quote]: "the challenge yields one unambiguous, payable quote",
  [ID.authorization]: "the locally built payment passes every C3 assertion before submission",
  [ID.submission]: "the paid request was submitted and returned 2xx",
  [ID.receipt]: "PAYMENT-RESPONSE proves a successful on-chain transaction",
  [ID.chain]: "the chain receipt matches this transaction, payer, payee, asset and amount",
  [ID.nonce]: "the on-chain authorization state proves this exact signer and nonce were consumed by the settlement",
  [ID.secrecy]: "private key and signature never enter the report",
};

/**
 * Secrecy is deliberately outside the cascade: even a blocked payment must be
 * checked for leaked key material before the report is emitted.
 */
const GATE_ORDER = ORDER.filter((id) => id !== ID.secrecy);

function skipAfter(results: CheckResult[], id: string, reason: string): void {
  const start = GATE_ORDER.indexOf(id as (typeof GATE_ORDER)[number]);
  if (start < 0) return;
  for (const next of GATE_ORDER.slice(start + 1)) {
    results.push(skip(next, TITLES[next] ?? next, reason, "critical"));
  }
}

function withSecrecy(results: CheckResult[], leaked: readonly string[]): CheckResult[] {
  results.push(
    leaked.length === 0
      ? pass(
          ID.secrecy,
          TITLES[ID.secrecy] ?? ID.secrecy,
          "no private key, raw signature or complete payment header in the report",
          "critical",
        )
      : fail(
          ID.secrecy,
          TITLES[ID.secrecy] ?? ID.secrecy,
          `secret material reached reportable fields: ${leaked.join(", ")}`,
          "critical",
          { fields: [...leaked] },
        ),
  );
  return results;
}

function throwIfInvalid(input: LivePaymentInput): void {
  if (!Array.isArray(input.preflight)) throw new TypeError("checkLivePayment: preflight must be an array");
  if (typeof input.keyConfigured !== "boolean") {
    throw new TypeError("checkLivePayment: keyConfigured must be a boolean");
  }
  if (!Array.isArray(input.quoteProblems)) throw new TypeError("checkLivePayment: quoteProblems must be an array");
  if (!Array.isArray(input.authorization?.results)) {
    throw new TypeError("checkLivePayment: authorization.results must be an array");
  }
  if (input.submission === null || typeof input.submission !== "object") {
    throw new TypeError("checkLivePayment: submission must be an object");
  }
  if (input.paymentResponse === null || typeof input.paymentResponse !== "object") {
    throw new TypeError("checkLivePayment: paymentResponse must be an object");
  }
  if (input.chain === null || typeof input.chain !== "object") {
    throw new TypeError("checkLivePayment: chain must be an object");
  }
  if (input.authorizationState === null || typeof input.authorizationState !== "object") {
    throw new TypeError("checkLivePayment: authorizationState must be an object");
  }
  if (!Array.isArray(input.secrecy?.leakedFields)) {
    throw new TypeError("checkLivePayment: secrecy.leakedFields must be an array");
  }
}

/**
 * Decide whether a live payment attempt produced verifiable evidence.
 *
 * Assertion order is also the submission gate: everything after `mode` and
 * `quote` is skipped when an earlier gate fails, so a rejected quote can never
 * be reported as "paid" by accident.
 */
export function checkLivePayment(input: LivePaymentInput): CheckResult[] {
  throwIfInvalid(input);
  const results: CheckResult[] = [];

  // ------------------------------------------------------------------- mode
  const blockers = [...input.preflight];
  if (!input.keyConfigured) blockers.push("KITE_PAYER_PRIVATE_KEY is not configured");
  if (blockers.length > 0) {
    results.push(
      fail(ID.mode, TITLES[ID.mode] ?? ID.mode, `live payment was not attempted: ${blockers.join("; ")}`, "critical", {
        blockers,
      }),
    );
    skipAfter(results, ID.mode, "live payment was blocked before any request was submitted");
    return withSecrecy(results, input.secrecy.leakedFields);
  }
  results.push(
    pass(
      ID.mode,
      TITLES[ID.mode] ?? ID.mode,
      "explicit --pay and a configured key; no blocking C2 failure",
      "critical",
      { keyConfigured: true },
    ),
  );

  // ------------------------------------------------------------------ quote
  if (input.quoteProblems.length > 0) {
    results.push(
      fail(
        ID.quote,
        TITLES[ID.quote] ?? ID.quote,
        `the 402 challenge cannot be paid safely: ${input.quoteProblems.join("; ")}`,
        "critical",
        { problems: [...input.quoteProblems] },
      ),
    );
    skipAfter(results, ID.quote, "no unambiguous quote; no authorisation was submitted");
    return withSecrecy(results, input.secrecy.leakedFields);
  }
  results.push(pass(ID.quote, TITLES[ID.quote] ?? ID.quote, "all safety-bearing quote fields are unambiguous"));

  // ----------------------------------------------------------- authorization
  const criticalAuth = input.authorization.results.filter((result) => result.level === "critical");
  // A skip is not a pass. An empty result set or an all-skip C3 run (e.g. an
  // ERC-6492 wrapper) means nothing was actually verified, so the live payer
  // must not claim the payload was authorised.
  const authFailures = criticalAuth.filter((result) => result.status !== "pass");
  const authReason =
    input.authorization.error ??
    (criticalAuth.length === 0
      ? "no critical C3 assertion was evaluated"
      : authFailures.length > 0
        ? authFailures.map((result) => `${result.id}=${result.status}`).join(", ")
        : undefined);
  if (authReason !== undefined) {
    results.push(
      fail(
        ID.authorization,
        TITLES[ID.authorization] ?? ID.authorization,
        `the payload was not approved for submission: ${authReason}`,
        "critical",
        { failedChecks: authFailures.map((result) => result.id) },
      ),
    );
    skipAfter(results, ID.authorization, "the authorisation failed local verification; nothing was submitted");
    return withSecrecy(results, input.secrecy.leakedFields);
  }
  results.push(
    pass(
      ID.authorization,
      TITLES[ID.authorization] ?? ID.authorization,
      `${input.authorization.results.length} C3 assertions passed locally before submission`,
      "critical",
      { checked: input.authorization.results.length },
    ),
  );

  // ------------------------------------------------------------- submission
  const submission = input.submission;
  if (!submission.attempted) {
    results.push(
      fail(
        ID.submission,
        TITLES[ID.submission] ?? ID.submission,
        submission.error ?? "the paid request was never submitted",
      ),
    );
    skipAfter(results, ID.submission, "no paid request reached the service");
    return withSecrecy(results, input.secrecy.leakedFields);
  }
  if (submission.status === null || submission.status < 200 || submission.status > 299) {
    results.push(
      fail(
        ID.submission,
        TITLES[ID.submission] ?? ID.submission,
        submission.error ?? `the paid request returned HTTP ${String(submission.status)} instead of 2xx`,
        "critical",
        { status: submission.status },
      ),
    );
    skipAfter(results, ID.submission, "the paid request did not succeed; no settlement receipt is expected");
    return withSecrecy(results, input.secrecy.leakedFields);
  }
  results.push(
    pass(
      ID.submission,
      TITLES[ID.submission] ?? ID.submission,
      `paid request returned HTTP ${submission.status}`,
      "critical",
      { status: submission.status },
    ),
  );

  // ----------------------------------------------------------------- receipt
  const response = input.paymentResponse;
  const receiptProblem = !response.present
    ? "the 2xx response carried no PAYMENT-RESPONSE header"
    : !response.decoded
      ? (response.error ?? "PAYMENT-RESPONSE did not decode to a usable JSON document")
      : !response.success
        ? (response.error ?? "PAYMENT-RESPONSE reported success=false")
        : response.txHash === null || !/^0x[0-9a-fA-F]{64}$/.test(response.txHash)
          ? `PAYMENT-RESPONSE carried no valid 0x-prefixed 32-byte transaction hash (got ${JSON.stringify(response.txHash)})`
          : undefined;
  if (receiptProblem !== undefined) {
    results.push(
      fail(ID.receipt, TITLES[ID.receipt] ?? ID.receipt, receiptProblem, "critical", {
        present: response.present,
        decoded: response.decoded,
        success: response.success,
        txHash: response.txHash,
      }),
    );
    skipAfter(results, ID.receipt, "no trustworthy transaction hash to verify on chain");
    return withSecrecy(results, input.secrecy.leakedFields);
  }
  results.push(
    pass(
      ID.receipt,
      TITLES[ID.receipt] ?? ID.receipt,
      `settlement reported success with transaction ${response.txHash}`,
      "critical",
      { txHash: response.txHash },
    ),
  );

  // ------------------------------------------------------------------- chain
  const chain = input.chain;
  if (chain.kind === "checked") {
    results.push(
      chain.ok
        ? pass(ID.chain, TITLES[ID.chain] ?? ID.chain, chain.detail, "critical")
        : fail(ID.chain, TITLES[ID.chain] ?? ID.chain, chain.detail, "critical"),
    );
  } else {
    results.push(skip(ID.chain, TITLES[ID.chain] ?? ID.chain, `on-chain verification unavailable: ${chain.detail}`, "critical"));
  }
  if (chain.kind !== "checked" || !chain.ok) {
    skipAfter(results, ID.chain, "no verified chain receipt; no authorization-state check is meaningful");
    return withSecrecy(results, input.secrecy.leakedFields);
  }

  // ------------------------------------------------------------------- nonce
  const authorizationState = input.authorizationState;
  if (authorizationState.kind === "checked") {
    results.push(
      authorizationState.ok
        ? pass(ID.nonce, TITLES[ID.nonce] ?? ID.nonce, authorizationState.detail, "critical")
        : fail(ID.nonce, TITLES[ID.nonce] ?? ID.nonce, authorizationState.detail, "critical"),
    );
  } else {
    results.push(
      skip(
        ID.nonce,
        TITLES[ID.nonce] ?? ID.nonce,
        `on-chain authorization-state verification unavailable: ${authorizationState.detail}`,
        "critical",
      ),
    );
  }

  // ----------------------------------------------------------------- secrecy
  return withSecrecy(results, input.secrecy.leakedFields);
}

export const C7_ASSERTION_IDS: readonly string[] = ORDER;
