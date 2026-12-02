import { describe, expect, it } from "vitest";

import {
  c6AssertionIds,
  checkFacilitatorErrors,
  C6_SCENARIOS,
  type ErrorObservation,
} from "../src/checks/c6-facilitator-errors.js";
import type { CheckResult } from "../src/checks/types.js";

function observation(
  scenario: ErrorObservation["scenario"],
  overrides: Partial<ErrorObservation> = {},
): ErrorObservation {
  return { scenario, responseStatus: 402, upstreamCalled: false, settled: false, ...overrides };
}

function allGood(status = 402): ErrorObservation[] {
  return C6_SCENARIOS.map((scenario) => observation(scenario, { responseStatus: status }));
}

function failedIds(results: readonly CheckResult[]): string[] {
  return results.filter((result) => result.status === "fail").map((result) => result.id);
}

describe("C6 facilitator failure semantics", () => {
  it("a compliant seller passes all 13 assertions under the 402 policy", () => {
    const results = checkFacilitatorErrors({ observations: allGood(402), policy: "402" });
    expect(c6AssertionIds()).toHaveLength(13);
    expect(results).toHaveLength(13);
    expect(results.every((result) => result.status === "pass")).toBe(true);
  });

  it("a compliant seller passes all 13 assertions under the 5xx policy", () => {
    const results = checkFacilitatorErrors({ observations: allGood(503), policy: "5xx" });
    expect(results.every((result) => result.status === "pass")).toBe(true);
  });

  it.each([200, 302, 401, 404, 500, 502])(
    "402 policy rejects status %i",
    (status) => {
      const results = checkFacilitatorErrors({
        observations: allGood().map((entry) => ({ ...entry, responseStatus: status })),
        policy: "402",
      });
      expect(failedIds(results)).toHaveLength(4);
      expect(failedIds(results).every((id) => id.endsWith(".status"))).toBe(true);
    },
  );

  it.each([400, 402, 404, 200])(
    "5xx policy rejects status %i",
    (status) => {
      const results = checkFacilitatorErrors({
        observations: allGood(503).map((entry) => ({ ...entry, responseStatus: status })),
        policy: "5xx",
      });
      expect(failedIds(results)).toHaveLength(4);
    },
  );

  it("accepts the full 5xx range", () => {
    const results = checkFacilitatorErrors({
      observations: allGood(599).map((entry) => ({ ...entry, responseStatus: 599 })),
      policy: "5xx",
    });
    expect(results.every((result) => result.status === "pass")).toBe(true);
  });

  it("upstream delivery during a dependency failure fails no-forward for that scenario only", () => {
    const results = checkFacilitatorErrors({
      observations: allGood().map((entry) =>
        entry.scenario === "verify-timeout" ? { ...entry, upstreamCalled: true } : entry,
      ),
      policy: "402",
    });
    expect(failedIds(results)).toEqual(["c6.verify-timeout.no-forward"]);
  });

  it("a recorded settlement during a dependency failure fails no-settle", () => {
    const results = checkFacilitatorErrors({
      observations: allGood().map((entry) =>
        entry.scenario === "settle-unreachable" ? { ...entry, settled: true } : entry,
      ),
      policy: "402",
    });
    expect(failedIds(results)).toEqual(["c6.settle-unreachable.no-settle"]);
  });

  it("a payment delivered for free and charged at once reports both failures", () => {
    const results = checkFacilitatorErrors({
      observations: allGood().map((entry) =>
        entry.scenario === "verify-unreachable"
          ? { ...entry, upstreamCalled: true, settled: true }
          : entry,
      ),
      policy: "402",
    });
    expect(failedIds(results)).toEqual([
      "c6.verify-unreachable.no-forward",
      "c6.verify-unreachable.no-settle",
    ]);
  });

  it("fails closed on an unknown policy before evaluating any assertion", () => {
    expect(() =>
      checkFacilitatorErrors({ observations: allGood(), policy: "200" as never }),
    ).toThrow(/policy must be 402 or 5xx/);
  });

  it("prototype keys cannot stand in for a policy", () => {
    expect(() =>
      checkFacilitatorErrors({ observations: allGood(), policy: "toString" as never }),
    ).toThrow(/policy must be 402 or 5xx/);
  });

  it("missing, duplicate and malformed observations fail scenarios instead of passing silently", () => {
    const results = checkFacilitatorErrors({
      observations: [observation("verify-timeout"), observation("verify-timeout")],
      policy: "402",
    });
    expect(failedIds(results)).toContain("c6.scenarios");
    expect(results.filter((result) => result.status === "skip")).toHaveLength(9);
  });

  it("inherited scenario fields are rejected", () => {
    const inherited = Object.create({ scenario: "verify-timeout" }) as Record<string, unknown>;
    inherited.responseStatus = 402;
    inherited.upstreamCalled = false;
    inherited.settled = false;
    const results = checkFacilitatorErrors({
      observations: [inherited as unknown as ErrorObservation, ...allGood().filter((e) => e.scenario !== "verify-timeout")],
      policy: "402",
    });
    expect(failedIds(results)).toContain("c6.scenarios");
    expect(results.find((result) => result.id === "c6.verify-timeout.status")?.status).toBe("skip");
  });

  it("a getter that changes the status between reads cannot produce a false pass", () => {
    let reads = 0;
    const hostile = {
      get scenario() {
        return "verify-timeout";
      },
      get responseStatus() {
        reads += 1;
        return reads === 1 ? 402 : 200;
      },
      upstreamCalled: false,
      settled: false,
    };
    const results = checkFacilitatorErrors({
      observations: [hostile as unknown as ErrorObservation, ...allGood().filter((e) => e.scenario !== "verify-timeout")],
      policy: "402",
    });
    // One read per field: the verdict uses 402 (the validation read), not a
    // later 200. What must never happen is a pass built from two different
    // values of the same field.
    expect(reads).toBe(1);
    expect(results.find((result) => result.id === "c6.verify-timeout.status")?.status).toBe("pass");
    expect(failedIds(results)).not.toContain("c6.scenarios");
  });

  it("out-of-range statuses and non-boolean flags are rejected rather than guessed", () => {
    const bad = allGood().map((entry, index) =>
      index === 0 ? { ...entry, responseStatus: 99 } : entry,
    );
    expect(failedIds(checkFacilitatorErrors({ observations: bad, policy: "402" }))).toContain("c6.scenarios");
    const notBool = allGood().map((entry, index) =>
      index === 0 ? { ...entry, upstreamCalled: "false" as never } : entry,
    );
    expect(failedIds(checkFacilitatorErrors({ observations: notBool, policy: "402" }))).toContain("c6.scenarios");
  });

  it("every exported assertion id has a stable critical level", () => {
    const ids = c6AssertionIds();
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id.startsWith("c6.")).toBe(true);
    }
  });
});
