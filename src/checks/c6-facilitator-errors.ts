/**
 * C6 — facilitator failure semantics matrix.
 *
 * A seller depends on the facilitator for `/verify` and `/settle`. When that
 * dependency is unreachable or times out, two things must never happen: paid
 * content must not be delivered for free, and an unauthorised charge must not
 * happen. The remaining question — what status to return — is genuinely
 * implementation-dependent: the axum template normalises every facilitator
 * failure to 402, some TS stacks surface 5xx. C6 therefore takes an explicit
 * `policy` instead of hardcoding one, and checks the observed responses against
 * it. An unknown policy fails closed at the boundary.
 *
 * Observations are injected by a runner (only mock logs are trustworthy). The
 * verdict layer is pure: it issues no requests and reads no clock.
 */

import { asRecord } from "./parse.js";
import { fail, pass, skip, type CheckResult, type CheckLevel } from "./types.js";

export const C6_SCENARIOS = [
  "verify-unreachable",
  "verify-timeout",
  "settle-unreachable",
  "settle-timeout",
] as const;
export type C6Scenario = (typeof C6_SCENARIOS)[number];

export const ERROR_POLICIES = ["402", "5xx"] as const;
export type ErrorPolicy = (typeof ERROR_POLICIES)[number];

export interface ErrorObservation {
  readonly scenario: C6Scenario;
  /** Status the client actually received from the seller. */
  readonly responseStatus: number;
  /** Whether the paid upstream was reached (from the independent mock log). */
  readonly upstreamCalled: boolean;
  /** Whether a settlement succeeded (from the independent mock log). */
  readonly settled: boolean;
}

export interface FacilitatorErrorsInput {
  readonly observations: readonly ErrorObservation[];
  readonly policy: ErrorPolicy;
}

const ID = {
  scenarios: "c6.scenarios",
  status: (scenario: C6Scenario) => `c6.${scenario}.status`,
  noForward: (scenario: C6Scenario) => `c6.${scenario}.no-forward`,
  noSettle: (scenario: C6Scenario) => `c6.${scenario}.no-settle`,
} as const;

const TITLES = new Map<string, string>([
  [ID.scenarios, "all four facilitator failure scenarios were observed once"],
  ...C6_SCENARIOS.flatMap((scenario) => [
    [ID.status(scenario), `${scenario}: response follows the configured error policy`] as const,
    [ID.noForward(scenario), `${scenario}: paid upstream is not called`] as const,
    [ID.noSettle(scenario), `${scenario}: no settlement happened`] as const,
  ]),
]);

function titleOf(id: string): string {
  return TITLES.get(id) ?? id;
}

const LEVELS = new Map<string, CheckLevel>(
  C6_SCENARIOS.flatMap((scenario) => [
    [ID.status(scenario), "critical" as const],
    [ID.noForward(scenario), "critical" as const],
    [ID.noSettle(scenario), "critical" as const],
  ]),
);

function isStatus(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599;
}

/** Read own-ness and value once, so a getter cannot change between checks. */
function readOnce(
  record: Record<string, unknown>,
  key: string,
): { own: boolean; value: unknown } {
  return { own: Object.hasOwn(record, key), value: record[key] };
}

function snapshotObservation(value: unknown): ErrorObservation | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const scenario = readOnce(record, "scenario");
  const status = readOnce(record, "responseStatus");
  const upstreamCalled = readOnce(record, "upstreamCalled");
  const settled = readOnce(record, "settled");
  for (const field of [scenario, status, upstreamCalled, settled]) {
    if (!field.own) return undefined;
  }
  if (!C6_SCENARIOS.includes(scenario.value as C6Scenario)) return undefined;
  if (!isStatus(status.value)) return undefined;
  if (typeof upstreamCalled.value !== "boolean") return undefined;
  if (typeof settled.value !== "boolean") return undefined;
  return {
    scenario: scenario.value as C6Scenario,
    responseStatus: status.value,
    upstreamCalled: upstreamCalled.value,
    settled: settled.value,
  };
}

function statusMatches(policy: ErrorPolicy, status: number): boolean {
  return policy === "402" ? status === 402 : status >= 500 && status <= 599;
}

function policyDetail(policy: ErrorPolicy): string {
  return policy === "402" ? "HTTP 402" : "HTTP 5xx";
}

export function checkFacilitatorErrors(input: FacilitatorErrorsInput): CheckResult[] {
  if (!Object.hasOwn({ "402": true, "5xx": true }, input.policy)) {
    throw new TypeError(`checkFacilitatorErrors: policy must be 402 or 5xx, got ${String(input.policy)}`);
  }
  const results: CheckResult[] = [];
  const seen = new Set<C6Scenario>();
  const snapshots: ErrorObservation[] = [];
  const duplicates: string[] = [];
  const rejected: string[] = [];

  for (const [index, raw] of input.observations.entries()) {
    const observation = snapshotObservation(raw);
    if (observation === undefined) {
      rejected.push(String(index));
      continue;
    }
    if (seen.has(observation.scenario)) duplicates.push(observation.scenario);
    seen.add(observation.scenario);
    snapshots.push(observation);
  }

  const missing = C6_SCENARIOS.filter((scenario) => !seen.has(scenario));
  if (rejected.length > 0 || duplicates.length > 0 || missing.length > 0) {
    const reasons = [
      ...(rejected.length > 0 ? [`invalid observation at index ${rejected.join(", ")}`] : []),
      ...(duplicates.length > 0 ? [`duplicate scenario ${[...new Set(duplicates)].join(", ")}`] : []),
      ...(missing.length > 0 ? [`missing scenario ${missing.join(", ")}`] : []),
    ];
    results.push(fail(ID.scenarios, titleOf(ID.scenarios), reasons.join("; "), "critical"));
  } else {
    results.push(pass(ID.scenarios, titleOf(ID.scenarios), "four distinct, well-formed observations"));
  }

  // Per-scenario assertions only run when that scenario has a usable snapshot.
  // Reusing the same detail for all four is not acceptable: a CI reader must
  // see which dependency failure lost money or delivered content for free.
  for (const scenario of C6_SCENARIOS) {
    const observation = snapshots.find((entry) => entry.scenario === scenario);
    if (observation === undefined) {
      const reason = duplicates.includes(scenario)
        ? "ambiguous: more than one observation for this scenario"
        : "no usable observation for this scenario";
      results.push(skip(ID.status(scenario), titleOf(ID.status(scenario)), reason));
      results.push(skip(ID.noForward(scenario), titleOf(ID.noForward(scenario)), reason));
      results.push(skip(ID.noSettle(scenario), titleOf(ID.noSettle(scenario)), reason));
      continue;
    }

    results.push(
      statusMatches(input.policy, observation.responseStatus)
        ? pass(
            ID.status(scenario),
            titleOf(ID.status(scenario)),
            `received ${observation.responseStatus}, expected ${policyDetail(input.policy)}`,
            "critical",
            { policy: input.policy, responseStatus: observation.responseStatus },
          )
        : fail(
            ID.status(scenario),
            titleOf(ID.status(scenario)),
            `received ${observation.responseStatus}, expected ${policyDetail(input.policy)}`,
            "critical",
            { policy: input.policy, responseStatus: observation.responseStatus },
          ),
    );

    results.push(
      observation.upstreamCalled
        ? fail(
            ID.noForward(scenario),
            titleOf(ID.noForward(scenario)),
            "facilitator failed but the paid upstream was still called",
            "critical",
          )
        : pass(ID.noForward(scenario), titleOf(ID.noForward(scenario)), "upstream was not called", "critical"),
    );

    results.push(
      observation.settled
        ? fail(
            ID.noSettle(scenario),
            titleOf(ID.noSettle(scenario)),
            "facilitator failed but a settlement was recorded",
            "critical",
          )
        : pass(ID.noSettle(scenario), titleOf(ID.noSettle(scenario)), "no settlement recorded", "critical"),
    );
  }

  return results;
}

/** Stable assertion ids, exported for docs and CI allowlists. */
export function c6AssertionIds(): readonly string[] {
  return [
    ID.scenarios,
    ...C6_SCENARIOS.flatMap((scenario) => [
      ID.status(scenario),
      ID.noForward(scenario),
      ID.noSettle(scenario),
    ]),
  ];
}

/** Levels for a given assertion id; unknown ids fail closed as critical. */
export function c6LevelOf(id: string): CheckLevel {
  return LEVELS.get(id) ?? "critical";
}
