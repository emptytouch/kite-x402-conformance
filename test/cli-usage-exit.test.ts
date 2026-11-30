import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

const TIMEOUT = 20_000;
// CLI spawning under `tsx` can exceed vitest's 5s default when several CLI
// test files run concurrently; the execFile timeout is 20s, so give the test
// the same budget instead of reporting a slow start as a failed assertion.
const TEST_TIMEOUT = 25_000;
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

/**
 * docs/CLI.md §退出码 maps runtime/usage errors to 3 and reserves 1/2 for
 * conformance verdicts. Commander's own usage failures must not masquerade
 * as a critical conformance failure, or CI will blame the seller for a typo.
 */
describe("CLI usage errors are runtime errors, not verdicts", () => {
  it.each([
    ["verify", "--bogus"],
    ["verify-replay", "--bogus"],
    ["verify-manifest", "--bogus"],
  ] as const)("%s unknown option exits 3", async (command, flag) => {
    const result = await invokeCli([command, flag]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("unknown option");
    expect(result.stdout).not.toContain("passed,");
  }, TEST_TIMEOUT);

  it("a missing option value exits 3 instead of 1", async () => {
    const result = await invokeCli(["verify", "--defect"]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("argument missing");
  }, TEST_TIMEOUT);

  it("help still exits 0, distinct from usage errors", async () => {
    const result = await invokeCli(["verify", "--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("--defect");
  }, TEST_TIMEOUT);
});

/**
 * An invalid --expected-pay-to is a caller configuration error, not a seller
 * verdict. The environment path validates this through config.ts; the flag
 * path must not let a typo show up as c2.pay-to-match failing on the seller.
 */
describe("check --expected-pay-to is validated before probing", () => {
  it("exits 3 for a non-address flag value", async () => {
    const result = await invokeCli([
      "check",
      "https://seller.example/v1/echo",
      "--expected-pay-to",
      "not-an-address",
    ]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("--expected-pay-to");
  }, TEST_TIMEOUT);

  it("does not attempt a request when the flag is invalid", async () => {
    // An invalid flag on an unroutable host must still exit 3, never the
    // transport-failure message — proving validation happens before fetch.
    const result = await invokeCli([
      "check",
      "https://127.0.0.1:1/v1/echo",
      "--expected-pay-to",
      "not-an-address",
    ]);
    expect(result.code).toBe(3);
    expect(result.stderr).not.toContain("request failed");
  }, TEST_TIMEOUT);
});
