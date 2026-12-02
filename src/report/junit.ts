/**
 * JUnit XML reporter for CI consumers.
 *
 * The verdict model is shared with the terminal and JSON reporters; this
 * module only serialises it. Every result becomes one `<testcase>`:
 * `pass` → empty, `fail` → `<failure>`, `skip` → `<skipped>`. Skips stay
 * explicit rather than being counted as passes, so a CI job cannot read an
 * unevaluated assertion as success.
 *
 * XML is hostile to untrusted text: `detail` can contain a decoded header
 * from the service under test. All dynamic text goes through `xmlEscape`,
 * including the XML 1.0 illegal control range. Names, levels and counts are
 * derived from our own enums, never from the service.
 */

import type { CheckResult } from "../checks/types.js";

export interface JUnitReportInput {
  readonly tool: string;
  readonly version: string;
  readonly command: string;
  readonly target: string;
  readonly network: string;
  readonly results: readonly CheckResult[];
  /** Human-readable caveats (sandbox-only, no live settlement, ...). */
  readonly notes?: readonly string[];
  /** Wall-clock duration of the check; omitted from XML when not measured. */
  readonly durationMs?: number;
}

/**
 * XML 1.0 allows tab / LF / CR but forbids the rest of C0. Replacing them
 * keeps otherwise legal reports parseable; dropping them would silently
 * merge two distinct diagnostics.
 */
const ILLEGAL_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;

export function xmlEscape(value: string): string {
  return value
    .replace(ILLEGAL_XML_CHARS, "\uFFFD")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function attribute(name: string, value: string): string {
  return ` ${name}="${xmlEscape(value)}"`;
}

function seconds(durationMs: number | undefined): string | undefined {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return undefined;
  return (durationMs / 1000).toFixed(3);
}

/** Serialise a conformance verdict as a JUnit XML `testsuites` document. */
export function formatJUnitReport(input: JUnitReportInput): string {
  const total = input.results.length;
  const failures = input.results.filter((result) => result.status === "fail");
  const skipped = input.results.filter((result) => result.status === "skip");
  const elapsed = seconds(input.durationMs);
  const counts = [
    attribute("tests", String(total)),
    attribute("failures", String(failures.length)),
    attribute("errors", "0"),
    attribute("skipped", String(skipped.length)),
    ...(elapsed === undefined ? [] : [attribute("time", elapsed)]),
  ].join("");

  const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>'];
  lines.push(`<testsuites name="${xmlEscape(input.tool)}"${counts}>`);
  lines.push(
    [
      "  <testsuite",
      attribute("name", input.command),
      attribute("target", input.target),
      attribute("network", input.network),
      attribute("version", input.version),
      `${counts}>`,
    ].join(""),
  );

  for (const result of input.results) {
    const head = [
      "    <testcase",
      attribute("name", result.id),
      attribute("classname", `x402conf.${input.command}`),
    ].join("");
    if (result.status === "pass") {
      lines.push(`${head} />`);
      continue;
    }
    lines.push(`${head}>`);
    if (result.status === "fail") {
      lines.push(
        [
          "      <failure",
          attribute("message", result.title),
          attribute("type", result.level),
          `>${xmlEscape(result.detail)}</failure>`,
        ].join(""),
      );
    } else {
      lines.push(`      <skipped message="${xmlEscape(result.detail)}" />`);
    }
    lines.push("    </testcase>");
  }

  if (input.notes !== undefined && input.notes.length > 0) {
    lines.push(`    <system-out>${xmlEscape(input.notes.join("\n"))}</system-out>`);
  }
  lines.push("  </testsuite>");
  lines.push("</testsuites>");
  return `${lines.join("\n")}\n`;
}
