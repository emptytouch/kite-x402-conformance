import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { fail, pass, skip, type CheckResult } from "../src/checks/types.js";
import { formatJUnitReport, xmlEscape } from "../src/report/junit.js";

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

function report(results: readonly CheckResult[], extra: Record<string, unknown> = {}): string {
  return formatJUnitReport({
    tool: "x402conf",
    version: "0.2.0",
    command: "verify",
    target: "sandbox:none",
    network: "eip155:2368",
    results,
    ...extra,
  });
}

/** True when the string contains a surrogate that is not part of a valid pair. */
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

/**
 * An XML reporter that emits raw service-controlled text is an injection
 * vector: a challenged service can close our <testcase> and add fake passes.
 */
describe("JUnit XML escaping", () => {
  it("escapes all five XML entities in both text and attributes", () => {
    expect(xmlEscape(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&apos;");
  });

  it("replaces XML 1.0 illegal control characters instead of emitting them", () => {
    const escaped = xmlEscape("a\u0000b\u0008c\u000Bd\u001Fe");
    expect(escaped).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
    expect(escaped).toContain("\uFFFD");
  });

  it("replaces lone surrogates that are invalid XML 1.0 characters", () => {
    // A lone high or low surrogate cannot be encoded in UTF-8 and makes a
    // strict XML parser reject the whole report. Both orientations, and the
    // two-code-unit noncharacter range, must be sanitised.
    const hostile = "a\uD800b\uDC00c\uDFFFd\uFFFFe";
    const escaped = xmlEscape(hostile);
    expect(hasLoneSurrogate(escaped)).toBe(false);
    expect(escaped).not.toContain("\uFFFF");
    expect(escaped).toContain("\uFFFD");
  });

  it("preserves valid surrogate pairs, which are legal XML characters", () => {
    const pair = "\uD83D\uDE00"; // 😀
    expect(hasLoneSurrogate(pair)).toBe(false);
    expect(xmlEscape(pair)).toBe(pair);
    // A valid pair adjacent to hostile surrogates still survives intact.
    expect(xmlEscape(`\uD800${pair}\uDC00`)).toBe(`\uFFFD${pair}\uFFFD`);
  });

  it("a hostile detail with lone surrogates cannot poison the whole report", () => {
    const xml = report([fail("c4.x", "title", "decoded \uD800header\uDC00 value")]);
    expect(hasLoneSurrogate(xml)).toBe(false);
    expect(xml).toContain("decoded \uFFFDheader\uFFFD value");
    // The document is still well-formed enough for the other assertions.
    expect(xml.match(/<testcase /g)).toHaveLength(1);
  });

  it("a hostile detail cannot inject a fake passing testcase", () => {
    const xml = report([fail("c4.x", "title", '</testcase><testcase name="fake" />')]);
    expect(xml).toContain("&lt;/testcase&gt;&lt;testcase name=&quot;fake&quot; /&gt;");
    expect(xml.match(/<testcase /g)).toHaveLength(1);
    expect(xml).not.toContain('name="fake"');
  });

  it("escapes caller-controlled target and notes without breaking the document", () => {
    const xml = report([pass("c4.x", "title", "ok")], {
      target: `http://x/?a="1"&b=<2>`,
      notes: ["sandbox <only>, no funds"],
    });
    expect(xml).toContain('target="http://x/?a=&quot;1&quot;&amp;b=&lt;2&gt;"');
    expect(xml).toContain("sandbox &lt;only&gt;, no funds");
  });
});

describe("JUnit verdict mapping", () => {
  it("maps pass / fail / skip to distinct JUnit elements", () => {
    const xml = report([
      pass("c4.pass", "passed check", "ok"),
      fail("c4.fail", "failed check", "charged", "critical"),
      skip("c4.skip", "skipped check", "not evaluated"),
    ]);
    expect(xml).toContain('<testcase name="c4.pass" classname="x402conf.verify" />');
    expect(xml).toContain('<failure message="failed check" type="critical">charged</failure>');
    expect(xml).toContain('<skipped message="not evaluated" />');
    expect(xml.match(/<failure /g)).toHaveLength(1);
    expect(xml.match(/<skipped /g)).toHaveLength(1);
  });

  it("records warning failures with type=warning, not as skips", () => {
    const xml = report([fail("c2.warn", "warn", "advisory", "warning")]);
    expect(xml).toContain('type="warning"');
    expect(xml).not.toContain("<skipped");
  });

  it("counts tests, failures and skips from the shared verdicts", () => {
    const xml = report([
      pass("a", "a", "ok"),
      pass("b", "b", "ok"),
      fail("c", "c", "bad"),
      skip("d", "d", "unknown"),
    ]);
    expect(xml).toContain('<testsuites name="x402conf" tests="4" failures="1" errors="0" skipped="1"');
  });

  it("keeps zero failures and zero testcases honest when nothing was evaluated", () => {
    const xml = report([skip("a", "a", "unknown")]);
    expect(xml).toContain('tests="1" failures="0" errors="0" skipped="1"');
    expect(xml).toContain("<skipped message=\"unknown\" />");
  });

  it("emits a decimal time attribute only when a duration was measured", () => {
    expect(report([pass("a", "a", "ok")])).not.toContain("time=");
    expect(report([pass("a", "a", "ok")], { durationMs: 1725 })).toContain('time="1.725"');
  });

  it("does not emit an invalid time for negative or non-finite durations", () => {
    expect(report([pass("a", "a", "ok")], { durationMs: -1 })).not.toContain("time=");
    expect(report([pass("a", "a", "ok")], { durationMs: Number.NaN })).not.toContain("time=");
  });
});

describe("verify --reporter junit CLI contract", () => {
  it("honest sandbox exits 0 with a complete XML document", async () => {
    const result = await invokeCli(["verify", "--reporter", "junit"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    expect(result.stdout).toContain('<testsuites name="x402conf" tests="12" failures="0"');
    expect(result.stdout.trimEnd().endsWith("</testsuites>")).toBe(true);
    expect(result.stdout).not.toContain("PASS"); // no terminal reporter mixed in
  }, TIMEOUT);

  it("a real defect reports one failure and still exits 1", async () => {
    const result = await invokeCli(["verify", "--defect", "bad-receipt", "--reporter", "junit"]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('failures="1"');
    expect(result.stdout).toContain('<failure message=');
    expect(result.stdout).toContain("c4.upstream-success.receipt");
  }, TIMEOUT);

  it("rejects an unknown reporter with exit 3 and no verdict", async () => {
    const result = await invokeCli(["verify", "--reporter", "bogus"]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("--reporter");
    expect(result.stdout).not.toContain("<testsuites");
  }, TIMEOUT);

  it("rejects --json combined with a conflicting reporter instead of silently choosing one", async () => {
    const result = await invokeCli(["verify", "--json", "--reporter", "junit"]);
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
  }, TIMEOUT);

  it("keeps --json as a working alias", async () => {
    const result = await invokeCli(["verify", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ tool: "x402conf", summary: { pass: 12, fail: 0 } });
  }, TIMEOUT);

  it("carries notes into system-out so sandbox caveats survive machine parsing", async () => {
    const result = await invokeCli(["verify", "--reporter", "junit"]);
    expect(result.stdout).toContain("<system-out>");
    expect(result.stdout).toContain("sandbox only");
  }, TIMEOUT);

  it.each(["verify-replay", "verify-manifest", "check", "authorize"])(
    "%s rejects an invalid reporter before doing any work",
    async (command) => {
      const args = command === "check" ? [command, "http://127.0.0.1:1/v1/echo"] : [command];
      const result = await invokeCli([...args, "--reporter", "bogus"]);
      expect(result.code).toBe(3);
      expect(result.stderr).toContain("--reporter");
      expect(result.stdout).not.toContain("<testsuites");
    },
    TIMEOUT,
  );
});
