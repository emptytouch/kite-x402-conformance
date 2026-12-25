import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { fail, pass, skip, type CheckResult } from "../src/checks/types.js";
import { formatSarifReport, sanitizeSarifText } from "../src/report/sarif.js";

const TIMEOUT = 20_000;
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

interface SarifDoc {
  readonly $schema: string;
  readonly version: string;
  readonly runs: {
    readonly tool: {
      readonly driver: {
        readonly name: string;
        readonly version: string;
        readonly informationUri: string;
        readonly rules: readonly { readonly id: string; readonly name: string; readonly shortDescription: { readonly text: string } }[];
      };
    };
    readonly results: readonly { readonly ruleId: string; readonly level: string; readonly message: { readonly text: string } }[];
    readonly properties: {
      readonly command: string;
      readonly target: string;
      readonly network: string;
      readonly summary: { readonly total: number; readonly passed: number; readonly failed: number; readonly skipped: number };
      readonly skippedChecks: readonly { readonly id: string; readonly reason: string }[];
      readonly notes?: readonly string[];
      readonly durationMs?: number;
    };
  }[];
}

function parseReport(results: readonly CheckResult[], extra: Record<string, unknown> = {}): SarifDoc {
  const text = formatSarifReport({
    tool: "x402conf",
    version: "0.2.0",
    command: "verify",
    target: "sandbox:none",
    network: "eip155:2368",
    results,
    ...extra,
  });
  expect(text.endsWith("\n")).toBe(true);
  return JSON.parse(text) as SarifDoc;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)!;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("SARIF 2.1.0 serialisation", () => {
  it("emits a valid SARIF 2.1.0 document with rules and a summary", () => {
    const doc = parseReport([
      pass("c1.ok", "first check", "good"),
      pass("c1.ok", "duplicate rule", "also good"),
      fail("c2.status", "status must match", "got 500", "critical"),
      fail("c2.warn", "soft warning", "minor", "warning"),
      skip("c7.chain", "chain check", "no rpc", "critical"),
    ], { notes: ["sandbox only"], durationMs: 1234 });

    expect(doc.version).toBe("2.1.0");
    expect(doc.$schema).toContain("sarif-2.1.0");
    expect(doc.runs).toHaveLength(1);
    const run = doc.runs[0]!;
    expect(run.tool.driver.name).toBe("x402conf");
    expect(run.tool.driver.version).toBe("0.2.0");
    expect(run.tool.driver.informationUri).toMatch(/^https:\/\//);
    expect(run.tool.driver.rules.map((rule) => rule.id)).toEqual(["c1.ok", "c2.status", "c2.warn", "c7.chain"]);
    expect(run.tool.driver.rules[1]?.name).toBe("c2_status");
    expect(run.tool.driver.rules[1]?.shortDescription.text).toBe("status must match");
    expect(run.results).toEqual([
      { ruleId: "c2.status", level: "error", message: { text: "got 500" } },
      { ruleId: "c2.warn", level: "warning", message: { text: "minor" } },
    ]);
    expect(run.properties.summary).toEqual({ total: 5, passed: 2, failed: 2, skipped: 1 });
    expect(run.properties.skippedChecks).toEqual([{ id: "c7.chain", reason: "no rpc" }]);
    expect(run.properties.notes).toEqual(["sandbox only"]);
    expect(run.properties.durationMs).toBe(1234);
  });

  it("never turns a pass or skip into a finding", () => {
    const doc = parseReport([
      pass("c2.ok", "ok", "fine"),
      skip("c7.chain", "unavailable", "caller disabled chain verification", "critical"),
    ]);
    expect(doc.runs[0]!.results).toEqual([]);
    expect(doc.runs[0]!.properties.summary).toEqual({ total: 2, passed: 1, failed: 0, skipped: 1 });
    expect(doc.runs[0]!.properties.skippedChecks).toHaveLength(1);
    expect(doc.runs[0]!.tool.driver.rules).toHaveLength(2);
  });

  it("normalises rule names and never derives rule metadata from service text", () => {
    const doc = parseReport([
      fail("c2/a:b", "checked title", '{"ruleId":"c9.fake","level":"none"}', "critical"),
    ]);
    expect(doc.runs[0]!.tool.driver.rules[0]?.name).toBe("c2_a_b");
    expect(doc.runs[0]!.results[0]?.ruleId).toBe("c2/a:b");
    expect(doc.runs[0]!.results[0]?.level).toBe("error");
    expect(doc.runs[0]!.results[0]?.message.text).toContain("c9.fake");
  });

  it("omits invalid duration instead of emitting NaN or Infinity", () => {
    for (const durationMs of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      const doc = parseReport([pass("c2.ok", "ok", "fine")], { durationMs });
      expect(doc.runs[0]!.properties.durationMs).toBeUndefined();
    }
  });
});

describe("SARIF text sanitisation", () => {
  it("replaces lone surrogates, U+FFFE/U+FFFF and C0 controls", () => {
    const dirty = "a\u0000b\u0008c\u000Bd\u001Fe\uD800f\uDC00g\uD83D\uDE00h\ufffei\uffffj\t\r\n";
    const clean = sanitizeSarifText(dirty);
    expect(hasLoneSurrogate(clean)).toBe(false);
    expect(clean).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\ufffe\uffff]/);
    expect(clean).toContain("\uFFFD");
    expect(clean).toContain("😀"); // valid astral pair survives
    expect(clean).toContain("\t\r\n"); // legal whitespace survives
  });

  it("sanitises all service-controlled strings before serialisation", () => {
    const doc = parseReport([
      fail("c2.bad", "bad \uD800title", "detail \u0000\uD800\ufffe", "critical"),
      skip("c7.chain", "skip \uD800", "reason \u001F\uffff", "critical"),
    ], { target: "http://evil.example/\u0000", notes: ["note \uD800"] });
    const serialised = JSON.stringify(doc);
    expect(hasLoneSurrogate(serialised)).toBe(false);
    expect(serialised).not.toContain("\ufffe");
    expect(serialised).not.toContain("\uffff");
    expect(doc.runs[0]!.properties.target).not.toContain("\u0000");
  });
});

describe("SARIF CLI contract", () => {
  it("a healthy sandbox verify exits 0 with parseable SARIF and no findings", async () => {
    const result = await invokeCli(["verify", "--reporter", "sarif"]);
    expect(result.code).toBe(0);
    const doc = JSON.parse(result.stdout) as SarifDoc;
    expect(doc.version).toBe("2.1.0");
    expect(doc.runs[0]!.results).toEqual([]);
    expect(doc.runs[0]!.properties.summary.failed).toBe(0);
    expect(doc.runs[0]!.properties.notes?.join(" ")).toContain("sandbox");
  }, TIMEOUT);

  it("a real defect exits 1 with an error finding, and the reporter does not change the verdict", async () => {
    const sarif = await invokeCli(["verify", "--defect", "free-access", "--reporter", "sarif"]);
    const terminal = await invokeCli(["verify", "--defect", "free-access"]);
    expect(sarif.code).toBe(1);
    expect(terminal.code).toBe(1);
    const doc = JSON.parse(sarif.stdout) as SarifDoc;
    expect(doc.runs[0]!.results.some((finding) => finding.level === "error")).toBe(true);
    expect(doc.runs[0]!.properties.summary.failed).toBeGreaterThan(0);
  }, TIMEOUT);

  it("shares --reporter sarif across the sandbox verdict commands", async () => {
    for (const args of [
      ["verify", "--reporter", "sarif"],
      ["verify-replay", "--reporter", "sarif"],
      ["verify-errors", "--reporter", "sarif"],
    ]) {
      const result = await invokeCli(args);
      expect(result.code).toBe(0);
      const doc = JSON.parse(result.stdout) as SarifDoc;
      expect(doc.version).toBe("2.1.0");
      expect(doc.runs[0]!.properties.command).toBe(args[0]);
    }
  }, TIMEOUT);

  it.each([
    ["check", "http://127.0.0.1:1/v1/echo"],
    ["authorize"],
    ["verify-manifest", "--manifest", "test/fixtures/nonexistent.json", "--base-url", "http://127.0.0.1:1"],
  ])("%s accepts --reporter sarif without a reporter usage error", async (...args) => {
    const result = await invokeCli([...args, "--reporter", "sarif"]);
    expect(result.stderr).not.toContain("--reporter must be one of");
  }, TIMEOUT);

  it("rejects an unknown reporter and conflicting --json with exit 3", async () => {
    const unknown = await invokeCli(["verify", "--reporter", "sarif-x"]);
    expect(unknown.code).toBe(3);
    expect(unknown.stderr).toContain("--reporter must be one of");

    const conflict = await invokeCli(["verify", "--json", "--reporter", "sarif"]);
    expect(conflict.code).toBe(3);
    expect(conflict.stdout).not.toContain("sarif-2.1.0");
  }, TIMEOUT);
});
