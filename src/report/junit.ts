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

const HIGH_SURROGATE = 0xd800;
const LOW_SURROGATE = 0xdc00;
const SURROGATE_END = 0xdfff;
const NONCHARACTER_START = 0xfffe;

/**
 * A UTF-16 string can hold surrogates that do not form a valid pair. Such a
 * code unit has no Unicode scalar value and cannot be written to a UTF-8 XML
 * document: a strict parser rejects the entire report. Replace lone
 * surrogates and the two BMP noncharacters (U+FFFE/U+FFFF) with U+FFFD while
 * passing valid surrogate pairs through untouched — an astral character such
 * as an emoji is legal XML 1.0 content and must survive.
 *
 * Iterating by code unit (rather than a regex) keeps the pairing decision
 * explicit and avoids a partially-paired sequence being sanitised twice.
 */
function sanitizeXmlCharacters(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)!;
    if (code >= HIGH_SURROGATE && code <= LOW_SURROGATE - 1) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1)! : 0;
      if (next >= LOW_SURROGATE && next <= SURROGATE_END) {
        out += value[i]! + value[i + 1]!;
        i++; // consume the low surrogate as part of the pair
      } else {
        out += "\uFFFD"; // high surrogate with no following low surrogate
      }
    } else if (code >= LOW_SURROGATE && code <= SURROGATE_END) {
      out += "\uFFFD"; // low surrogate with no preceding high surrogate
    } else if (code >= NONCHARACTER_START && code <= 0xffff) {
      out += "\uFFFD";
    } else {
      out += value[i]!;
    }
  }
  return out;
}

export function xmlEscape(value: string): string {
  return sanitizeXmlCharacters(value)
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
