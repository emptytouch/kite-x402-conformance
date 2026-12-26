import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { fail, pass, skip, type CheckResult } from "../src/checks/types.js";
import { formatJUnitReport, xmlEscape } from "../src/report/junit.js";
import { formatSarifReport, sanitizeSarifText } from "../src/report/sarif.js";
import { sanitizeReportText } from "../src/report/sanitize.js";

const execFileAsync = promisify(execFile);
const TEST_TIMEOUT = 30_000;

const BASE_INPUT = {
  tool: "x402conf",
  version: "0.2.0",
  command: "verify",
  target: "http://seller.example/v1/echo",
  network: "eip155:2368",
  notes: ["sandbox only; no live settlement"],
};

/** The exact set of code units forbidden in XML 1.0 and strict SARIF consumers. */
function illegalCodeUnits(text: string): number[] {
  const bad: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)!;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1)! : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      bad.push(code);
    } else if (
      (code >= 0xdc00 && code <= 0xdfff) ||
      code === 0xfffe ||
      code === 0xffff ||
      (code < 32 && code !== 9 && code !== 10 && code !== 13)
    ) {
      bad.push(code);
    }
  }
  return bad;
}

function hostileResults(): CheckResult[] {
  return [
    pass(`c1\u0000nul`, "title with \u0000 and \uD800", "detail \u0001 \uFFFE \uFFFF", "critical"),
    fail(`c2\uD800lone`, "critical \uDC00", "attack <&> \u000B \uD83D\uDE00", "critical"),
    fail(`c3\uFFFFnonchar`, "warning \uFFFE", "bad \u007f \uD800", "warning"),
    fail("c6.bad\u0000id", "sanitised collision A", "detail A", "critical"),
    fail("c6.bad\u0001id", "sanitised collision B", "detail B", "critical"),
    skip(`c4\u0008control`, "skipped", "not evaluated \u000C", "warning"),
    pass("c5.valid", "emoji \uD83D\uDE00", "tab\tand\nnewline preserved", "critical"),
  ];
}

function sarifOf(results: readonly CheckResult[], notes?: readonly string[]) {
  const text = formatSarifReport({ ...BASE_INPUT, results, ...(notes === undefined ? {} : { notes }) });
  return { text, doc: JSON.parse(text) as any };
}

function junitOf(results: readonly CheckResult[], notes?: readonly string[]) {
  return formatJUnitReport({ ...BASE_INPUT, results, ...(notes === undefined ? {} : { notes }) });
}

describe("reporter text sanitization contract", () => {
  it("shares one sanitizer across SARIF, JUnit and the package root export", () => {
    const hostile = "nul\u0000tab\ttab\nlf\u000Bhigh\uD800low\uDC00pair\uD83D\uDE00fffe\uFFFEffff\uFFFF";
    expect(sanitizeReportText(hostile)).toBe(sanitizeSarifText(hostile));
    expect(xmlEscape(hostile)).toBe(
      sanitizeReportText(hostile)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;"),
    );
    expect(sanitizeReportText(hostile)).toContain("tab\ttab\nlf");
    expect(sanitizeReportText(hostile)).toContain("\uD83D\uDE00");
    expect(illegalCodeUnits(sanitizeReportText(hostile))).toEqual([]);
  });

  it("emits no illegal Unicode scalar values or XML 1.0 characters in either report", () => {
    const notes = ["caveat \u0000 \uD800 \uFFFE \uD83D\uDE00"];
    const sarif = sarifOf(hostileResults(), notes);
    const junit = junitOf(hostileResults(), notes);
    expect(illegalCodeUnits(sarif.text)).toEqual([]);
    expect(illegalCodeUnits(junit)).toEqual([]);
    expect(sarif.text).toContain("\uD83D\uDE00");
    expect(junit).toContain("\uD83D\uDE00");
    expect(sarif.text).toContain("attack <&>");
    expect(junit).toContain("&amp;");
  });

  it("keeps every SARIF ruleId and skippedChecks id resolvable in driver.rules", () => {
    const { doc } = sarifOf(hostileResults());
    const rules = doc.runs[0].tool.driver.rules as { id: string; name: string }[];
    const ruleIds = rules.map((rule) => rule.id);
    expect(new Set(ruleIds).size).toBe(ruleIds.length);
    const findings = doc.runs[0].results as { ruleId: string; level: string }[];
    const skipped = doc.runs[0].properties.skippedChecks as { id: string; reason: string }[];
    for (const finding of findings) expect(ruleIds).toContain(finding.ruleId);
    for (const entry of skipped) expect(ruleIds).toContain(entry.id);
    expect(rules.every((rule) => /^[A-Za-z0-9_-]+$/.test(rule.name))).toBe(true);
  });
});

describe("cross-format verdict invariant", () => {
  it("agrees on total, passed, failed and skipped counts across SARIF and JUnit", () => {
    const results: CheckResult[] = [];
    for (let i = 0; i < 37; i++) {
      if (i % 5 === 0) results.push(fail(`c${i}.fail`, `failure ${i}`, `detail ${i}`, i % 2 === 0 ? "critical" : "warning"));
      else if (i % 5 === 1) results.push(skip(`c${i}.skip`, `skip ${i}`, `not checked ${i}`));
      else results.push(pass(`c${i}.pass`, `pass ${i}`, `ok ${i}`));
    }
    const { doc } = sarifOf(results);
    const junit = junitOf(results);
    const expectedPass = results.filter((r) => r.status === "pass").length;
    const expectedFail = results.filter((r) => r.status === "fail").length;
    const expectedSkip = results.filter((r) => r.status === "skip").length;
    expect(doc.runs[0].properties.summary).toEqual({
      total: results.length,
      passed: expectedPass,
      failed: expectedFail,
      skipped: expectedSkip,
    });
    expect(junit).toContain(`tests="${results.length}"`);
    expect(junit).toContain(`failures="${expectedFail}"`);
    expect(junit).toContain(`skipped="${expectedSkip}"`);
    expect((junit.match(/<failure\b/g) ?? []).length).toBe(expectedFail);
    expect((junit.match(/<skipped\b/g) ?? []).length).toBe(expectedSkip);
  });

  it("maps critical and warning failures to SARIF error/warning and JUnit failure types", () => {
    const results = [
      fail("c.critical", "critical failure", "bad", "critical"),
      fail("c.warning", "warning failure", "odd", "warning"),
      skip("c.skipped", "skipped", "unknown", "critical"),
    ];
    const { doc } = sarifOf(results);
    const junit = junitOf(results);
    expect(doc.runs[0].results).toEqual([
      { ruleId: "c.critical", level: "error", message: { text: "bad" } },
      { ruleId: "c.warning", level: "warning", message: { text: "odd" } },
    ]);
    expect(doc.runs[0].properties.skippedChecks).toEqual([{ id: "c.skipped", reason: "unknown" }]);
    expect(junit).toContain('type="critical"');
    expect(junit).toContain('type="warning"');
    expect(junit).toContain('<skipped message="unknown" />');
  });
});

describe("CLI reporter parity", () => {
  const EXPECTED_FAIL_IDS = [
    "c4.unsigned.status",
    "c4.unsigned.no-forward",
    "c4.unsigned.no-settle",
  ];

  it.each(["terminal", "json", "junit", "sarif"] as const)(
    "preserves the same verdict and failing checks with --reporter %s",
    async (reporter) => {
      let stdout = "";
      let stderr = "";
      let code = 0;
      try {
        const run = await execFileAsync(
          process.execPath,
          ["--import", "tsx", "src/cli.ts", "verify", "--defect", "free-access", "--reporter", reporter],
          { cwd: process.cwd(), timeout: TEST_TIMEOUT - 5_000 },
        );
        stdout = run.stdout;
        stderr = run.stderr;
      } catch (error) {
        const failure = error as { code?: number; stdout?: string; stderr?: string };
        code = failure.code ?? -1;
        stdout = failure.stdout ?? "";
        stderr = failure.stderr ?? "";
      }
      expect(code).toBe(1);
      expect(stderr).not.toContain("reporter must be one of");
      if (reporter === "json") {
        const doc = JSON.parse(stdout) as { summary: { fail: number }; results: { id: string; status: string }[] };
        expect(doc.summary.fail).toBe(EXPECTED_FAIL_IDS.length);
        expect(doc.results.filter((r) => r.status === "fail").map((r) => r.id)).toEqual(EXPECTED_FAIL_IDS);
      } else if (reporter === "junit") {
        expect(stdout).toContain(`failures="${EXPECTED_FAIL_IDS.length}"`);
        for (const id of EXPECTED_FAIL_IDS) expect(stdout).toContain(`name="${id}"`);
        expect((stdout.match(/<failure\b/g) ?? []).length).toBe(EXPECTED_FAIL_IDS.length);
        expect(illegalCodeUnits(stdout)).toEqual([]);
      } else if (reporter === "sarif") {
        const doc = JSON.parse(stdout) as any;
        expect(doc.runs[0].properties.summary.failed).toBe(EXPECTED_FAIL_IDS.length);
        expect(doc.runs[0].results.map((r: any) => r.ruleId)).toEqual(EXPECTED_FAIL_IDS);
        expect(doc.runs[0].results.every((r: any) => r.level === "error")).toBe(true);
        expect(illegalCodeUnits(stdout)).toEqual([]);
      } else {
        expect(stdout).toContain("FAIL");
        for (const id of EXPECTED_FAIL_IDS) expect(stdout).toContain(id);
      }
    },
    TEST_TIMEOUT,
  );
});
