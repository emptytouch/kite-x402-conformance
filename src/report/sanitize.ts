/**
 * Shared text sanitizer for machine-readable reports.
 *
 * JSON, XML and SARIF all reject or misrepresent lone UTF-16 surrogates, BMP
 * noncharacters and most C0 controls. A single implementation keeps the JUnit
 * and SARIF reporters from drifting on service-controlled `detail` text. Valid
 * astral characters (e.g. emoji) survive untouched; tab, LF and CR are kept
 * because XML 1.0 and SARIF both allow them.
 */

export const HIGH_SURROGATE = 0xd800;
export const LOW_SURROGATE = 0xdc00;
export const SURROGATE_END = 0xdfff;
export const NONCHARACTER_START = 0xfffe;
export const ILLEGAL_C0_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;

export function sanitizeReportText(value: string): string {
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
  return out.replace(ILLEGAL_C0_CONTROL, "\uFFFD");
}
