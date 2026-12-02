import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import type { CheckResult } from "../src/checks/types.js";
import { runFacilitatorErrorProbes } from "../src/probes/facilitator-errors.js";
import { C6_DEFECTS, isC6Defect, type C6Defect } from "../src/sandbox/error-seller.js";

// Several CLI subprocesses run inside one case; under a full parallel vitest
// run tsx startup can push three sequential spawns past 20s. Give each spawn
// and the case enough headroom so a slow machine is not reported as a defect.
const TIMEOUT = 30_000;
const TEST_TIMEOUT = 35_000;
const execFileAsync = promisify(execFile);

async function invokeCli(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", ...args],
      { cwd: process.cwd(), timeout: TIMEOUT },
    );
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failure.code ?? -1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

function failedIds(results: readonly CheckResult[]): string[] {
  return results.filter((result) => result.status === "fail").map((result) => result.id);
}

describe("C6 sandbox runner", () => {
  it("honest seller: four real HTTP probes produce 13 passes under the 402 policy", async () => {
    const run = await runFacilitatorErrorProbes({ policy: "402", timeoutMs: 120 });
    expect(run.results).toHaveLength(13);
    expect(run.results.every((result) => result.status === "pass")).toBe(true);
    expect(run.observations.map((entry) => entry.scenario)).toEqual([
      "verify-unreachable",
      "verify-timeout",
      "settle-unreachable",
      "settle-timeout",
    ]);
  }, TEST_TIMEOUT);

  it("5xx policy: an honest seller answers 5xx on every injected failure", async () => {
    const run = await runFacilitatorErrorProbes({ policy: "5xx", timeoutMs: 120 });
    expect(run.results.every((result) => result.status === "pass")).toBe(true);
    expect(run.observations.every((entry) => entry.responseStatus >= 500 && entry.responseStatus <= 599)).toBe(true);
  }, TEST_TIMEOUT);

  it("observations come from mock logs, not from the seller response", async () => {
    const run = await runFacilitatorErrorProbes({ timeoutMs: 120 });
    for (const scenario of run.observations.map((entry) => entry.scenario)) {
      const capture = run.captures[scenario];
      expect(capture.upstream.length + capture.facilitator.length).toBeGreaterThan(0);
    }
    expect(run.observations.every((entry) => entry.upstreamCalled === false)).toBe(true);
    expect(run.observations.every((entry) => entry.settled === false)).toBe(true);
  }, TEST_TIMEOUT);

  it("forward-on-verify-error: free content is detected on both verify faults", async () => {
    const run = await runFacilitatorErrorProbes({ defect: "forward-on-verify-error", timeoutMs: 120 });
    expect(failedIds(run.results)).toEqual([
      "c6.verify-unreachable.no-forward",
      "c6.verify-timeout.no-forward",
    ]);
    expect(run.observations[0]?.upstreamCalled).toBe(true);
    expect(run.captures["verify-unreachable"].upstream[0]?.path).toBe("/v1/echo");
  }, TEST_TIMEOUT);

  it("settle-on-error: a forced charge is visible in the facilitator log", async () => {
    const run = await runFacilitatorErrorProbes({ defect: "settle-on-error", timeoutMs: 120 });
    expect(failedIds(run.results)).toHaveLength(4);
    expect(failedIds(run.results).every((id) => id.endsWith(".no-settle"))).toBe(true);
    expect(run.observations.every((entry) => entry.settled)).toBe(true);
    expect(run.captures["verify-unreachable"].facilitator.some((call) => call.path === "/settle-ok")).toBe(true);
  }, TEST_TIMEOUT);

  it("wrong-status: both error policies catch a seller that answers success", async () => {
    const four = await runFacilitatorErrorProbes({ defect: "wrong-status", timeoutMs: 120 });
    expect(failedIds(four.results)).toHaveLength(4);
    const five = await runFacilitatorErrorProbes({ policy: "5xx", defect: "wrong-status", timeoutMs: 120 });
    expect(failedIds(five.results).length).toBeGreaterThan(0);
  }, TEST_TIMEOUT);

  it("rejects unknown policy, defect, non-positive and overflow timeouts", async () => {
    await expect(runFacilitatorErrorProbes({ policy: "200" as never })).rejects.toThrow(/unknown error policy/);
    await expect(runFacilitatorErrorProbes({ defect: "bogus" as C6Defect })).rejects.toThrow(/unknown C6 defect/);
    await expect(runFacilitatorErrorProbes({ timeoutMs: 0 })).rejects.toThrow(/positive integer/);
    await expect(runFacilitatorErrorProbes({ timeoutMs: 2 ** 31 })).rejects.toThrow(/timer range/);
  });

  it("every exported defect is reachable", () => {
    expect(C6_DEFECTS).toHaveLength(4);
    for (const defect of C6_DEFECTS) expect(isC6Defect(defect)).toBe(true);
    expect(isC6Defect("toString")).toBe(false);
    expect(isC6Defect(undefined)).toBe(false);
  });
});

describe("verify-errors CLI contract", () => {
  it("honest sandbox exits 0 with 13 passes and the policy in JSON", async () => {
    const result = await invokeCli(["verify-errors", "--timeout", "120", "--json"]);
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout) as {
      command: string;
      errors: { policy: string };
      summary: { pass: number; fail: number };
    };
    expect(report.command).toBe("verify-errors");
    expect(report.errors.policy).toBe("402");
    expect(report.summary).toMatchObject({ pass: 13, fail: 0 });
  }, TEST_TIMEOUT);

  it("a defect exits 1 with the exact failing assertions", async () => {
    const result = await invokeCli([
      "verify-errors",
      "--defect",
      "forward-on-verify-error",
      "--timeout",
      "120",
      "--json",
    ]);
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout) as { results: readonly CheckResult[] };
    expect(failedIds(report.results)).toEqual([
      "c6.verify-unreachable.no-forward",
      "c6.verify-timeout.no-forward",
    ]);
  }, TEST_TIMEOUT);

  it("rejects a bad policy, a bad defect and positional arguments with exit 3", async () => {
    const policy = await invokeCli(["verify-errors", "--policy", "200", "--timeout", "120"]);
    expect(policy.code).toBe(3);
    expect(policy.stderr).toContain("--policy");
    const defect = await invokeCli(["verify-errors", "--defect", "bogus", "--timeout", "120"]);
    expect(defect.code).toBe(3);
    expect(defect.stderr).toContain("--defect");
    const positional = await invokeCli(["verify-errors", "none"]);
    expect(positional.code).toBe(3);
    expect(positional.stderr).toContain("no positional arguments");
  }, TEST_TIMEOUT);

  it("emits parseable JUnit with 13 cases and the same exit code", async () => {
    const result = await invokeCli(["verify-errors", "--reporter", "junit", "--timeout", "120"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('<testsuites name="x402conf" tests="13" failures="0"');
    expect(result.stdout.match(/<testcase /g)).toHaveLength(13);
  }, TEST_TIMEOUT);
});
