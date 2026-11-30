import type { ToolName } from '@waldo/contracts';
import { asciiDigits } from '../security/decimal-digits';

// The health write fence on Waldo's memory files: a file may not carry a value a health-plane read returned in the same run
// (readings live on the health plane and are read live, never copied into memory). Exact values only: the numbers a read
// returned as numbers, never digits inside its strings, so a read time or a day never counts. A single-digit integer is too
// common to fence ("3 meetings"), and a number the owner stated in their own dated words stays theirs to keep.
export const HEALTH_PLANE_READS: ReadonlySet<ToolName> = new Set(['get_health', 'get_crs', 'get_master_metrics', 'get_health_baselines', 'query_health', 'list_health_logs']);

const numbersIn = (value: unknown, out: Set<string>): void => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    out.add(String(value));
    if (!Number.isInteger(value)) { out.add(value.toFixed(1)); out.add(String(Math.round(value))); }
  } else if (Array.isArray(value)) for (const inner of value) numbersIn(inner, out);
  else if (value !== null && typeof value === 'object') for (const inner of Object.values(value)) numbersIn(inner, out);
};

// The run's set lives on the dispatcher context, which every call of one run shares. Health the host put in the run's own
// context (the derived health block) never passes a tool call, so the host adds its values with noteHealthValues.
export const noteHealthValues = (ctx: { healthReadNumbers?: Set<string> }, data: unknown): void => numbersIn(data, ctx.healthReadNumbers ??= new Set());
export const noteHealthRead = (ctx: { healthReadNumbers?: Set<string> }, tool: string, data: unknown): void => {
  if (HEALTH_PLANE_READS.has(tool as ToolName)) noteHealthValues(ctx, data);
};

const NUMBER = /\d+(?:[.,]\d+)*/g;
const forms = (written: string): string[] => {
  const grouped = /^\d{1,3}(?:,\d{3})+$/.test(written) ? [written.replaceAll(',', '')] : [];
  return [...grouped, written.replace(',', '.')];
};
const singleDigit = (value: string): boolean => /^\d$/.test(value);

// The numbers in `text` a health read returned this run, unless the owner stated that number themselves.
export const healthNumbersRefused = (text: string, read: ReadonlySet<string> | undefined, ownerStated: readonly string[]): string[] => {
  if (!read?.size) return [];
  const said = new Set(ownerStated.flatMap(line => (asciiDigits(line).match(NUMBER) ?? []).flatMap(forms)));
  const hits = (asciiDigits(text).match(NUMBER) ?? []).flatMap(forms).filter(value => !singleDigit(value) && read.has(value) && !said.has(value));
  return [...new Set(hits)];
};

// The 1-based lines of `lines` that carry such a number, so a refusal can point at them without repeating the reading.
export const healthLinesRefused = (lines: readonly string[], read: ReadonlySet<string> | undefined, ownerStated: readonly string[]): number[] =>
  lines.flatMap((line, index) => healthNumbersRefused(line, read, ownerStated).length ? [index + 1] : []);

// A run that carries earlier turns' tool results in its history (an owner turn keeps the last few whole, then trimmed) has
// read those readings too: the host seeds the run's set from them when it starts, through the same health-read check. An
// output that is not the tool's JSON, or a call through use_tool whose inner name is not a health read, adds nothing.
type CarriedTurn = Readonly<{ call: Readonly<{ name: string; arguments: string }>; output: string }>;
const leadingJson = (output: string): unknown => {
  for (const candidate of [output, output.split('\n[')[0]!]) {
    try { return JSON.parse(candidate); } catch { /* not this cut */ }
  }
  return undefined;
};
export const noteCarriedHealthReads = (ctx: { healthReadNumbers?: Set<string> }, turns: readonly CarriedTurn[], toolOf: (call: CarriedTurn['call']) => string): void => {
  for (const turn of turns) {
    const tool = toolOf(turn.call);
    if (!HEALTH_PLANE_READS.has(tool as ToolName)) continue;
    const parsed = leadingJson(turn.output);
    if (parsed !== undefined) noteHealthValues(ctx, parsed);
  }
};
