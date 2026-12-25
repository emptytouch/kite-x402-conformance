/**
 * SARIF 2.1.0 reporter for CI/static-analysis consumers.
 *
 * The verdict model is shared with the terminal, JSON and JUnit reporters;
 * this module only serialises it. Unlike JUnit's one-testcase-per-result model,
 * SARIF is a *finding* format: only `fail` results become findings (`error` for
 * critical, `warning` for warning). `pass` results are omitted as findings and
 * `skip` results are recorded explicitly in `run.properties.skippedChecks`, so
 * an unevaluated assertion can never look like a clean pass.
 *
 * All dynamic text comes through `sanitizeSarifText`, and rule metadata is
 * derived exclusively from our own `CheckResult` fields — never from the
 * service-controlled `detail` string.
 */

import type { CheckResult } from "../checks/types.js";

export interface SarifReportInput {
  readonly tool: string;
  readonly version: string;
  readonly command: string;
  readonly target: string;
  readonly network: string;
  readonly results: readonly CheckResult[];
  /** Human-readable caveats (sandbox-only, no live settlement, ...). */
  readonly notes?: readonly string[];
  /** Wall-clock duration of the check; omitted when not measured or invalid. */
  readonly durationMs?: number;
}

const SARIF_SCHEMA = "https://json.schemastore.org/sarif-2.1.0.json";
const SARIF_VERSION = "2.1.0";
const INFORMATION_URI = "https://github.com/emptytouch/kite-x402-conformance";

const HIGH_SURROGATE = 0xd800;
const LOW_SURROGATE = 0xdc00;
const SURROGATE_END = 0xdfff;
const NONCHARACTER_START = 0xfffe;
const C0_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;

/**
 * Replace lone surrogates, BMP noncharacters and C0 controls (other than
 * tab / LF / CR) with U+FFFD. Valid astral characters (e.g. emoji) survive
 * untouched. `JSON.stringify` alone would emit lone surrogates as `\ud800`
 * escapes, which are valid JSON but not valid Unicode scalar values for strict
 * SARIF consumers.
 */
export function sanitizeSarifText(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)!;
    if (code >= HIGH_SURROGATE && code <= LOW_SURROGATE - 1) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1)! : 0;
      if (next >= LOW_SURROGATE && next <= SURROGATE_END) {
        out += value[i]! + value[i + 1]!;
        i++;
      } else {
        out += "\uFFFD";
      }
    } else if (code >= LOW_SURROGATE && code <= SURROGATE_END) {
      out += "\uFFFD";
    } else if (code >= NONCHARACTER_START && code <= 0xffff) {
      out += "\uFFFD";
    } else {
      out += value[i]!;
    }
  }
  return out.replace(C0_CONTROL, "\uFFFD");
}

function ruleName(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned : "unnamed_check";
}

/** Serialise a conformance verdict as a SARIF 2.1.0 log. */
export function formatSarifReport(input: SarifReportInput): string {
  const rules = new Map<
    string,
    { readonly id: string; readonly name: string; readonly shortDescription: { readonly text: string } }
  >();
  const findings: {
    readonly ruleId: string;
    readonly level: "error" | "warning";
    readonly message: { readonly text: string };
  }[] = [];
  const skippedChecks: { readonly id: string; readonly reason: string }[] = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  for (const result of input.results) {
    if (!rules.has(result.id)) {
      rules.set(result.id, {
        id: sanitizeSarifText(result.id),
        name: ruleName(result.id),
        shortDescription: { text: sanitizeSarifText(result.title) },
      });
    }
    if (result.status === "pass") {
      passed++;
      continue;
    }
    if (result.status === "skip") {
      skipped++;
      skippedChecks.push({ id: sanitizeSarifText(result.id), reason: sanitizeSarifText(result.detail) });
      continue;
    }
    failed++;
    findings.push({
      ruleId: sanitizeSarifText(result.id),
      level: result.level === "critical" ? "error" : "warning",
      message: { text: sanitizeSarifText(result.detail) },
    });
  }

  const properties: Record<string, unknown> = {
    command: sanitizeSarifText(input.command),
    target: sanitizeSarifText(input.target),
    network: sanitizeSarifText(input.network),
    summary: { total: input.results.length, passed, failed, skipped },
    skippedChecks,
  };
  if (input.notes !== undefined && input.notes.length > 0) {
    properties["notes"] = input.notes.map((note) => sanitizeSarifText(note));
  }
  if (input.durationMs !== undefined && Number.isFinite(input.durationMs) && input.durationMs >= 0) {
    properties["durationMs"] = input.durationMs;
  }

  const document = {
    $schema: SARIF_SCHEMA,
    version: SARIF_VERSION,
    runs: [
      {
        tool: {
          driver: {
            name: sanitizeSarifText(input.tool),
            version: sanitizeSarifText(input.version),
            informationUri: INFORMATION_URI,
            rules: [...rules.values()],
          },
        },
        results: findings,
        properties,
      },
    ],
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}
