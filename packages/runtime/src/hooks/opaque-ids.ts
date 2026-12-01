// A tool argument whose schema is a strict pattern of id characters (a 64-hex idempotency key, a job id, a Drive file id) is
// an opaque identifier, not text. The argument sanitiser still checks it with the rest of the call, so a canary, an injection
// or a health reading in it still halts; but a redaction is never written back into it, as with executable arguments. A
// 64-hex key can hold a digit run the card fence reads as a card number, and redacting it broke the key's own pattern, so the
// dispatcher refused a valid send. The card fence stays on every free-text field.

type Def = Readonly<{ type: string; innerType?: unknown; in?: unknown; shape?: Readonly<Record<string, unknown>>; element?: unknown; options?: readonly unknown[];
  checks?: readonly Readonly<{ _zod: Readonly<{ def: Readonly<{ format?: string; pattern?: RegExp }> }> }>[] }>;
type Schema = Readonly<{ _zod: Readonly<{ def: Def }>; safeParse: (value: unknown) => Readonly<{ success: boolean }> }>;
const defOf = (schema: unknown): Def | undefined => (schema as Schema | undefined)?._zod?.def;
const accepts = (schema: unknown, value: unknown): boolean => (schema as Schema).safeParse(value).success;

// Anchored at both ends and built only from positive classes of id characters: no whitespace, no negated class, no class
// escape that admits spaces or any letter of any script, no unescaped dot. Such a pattern cannot hold a sentence.
export const opaqueIdPattern = (pattern: RegExp): boolean => {
  const source = pattern.source;
  if (!source.startsWith('^') || !source.endsWith('$') || source.endsWith('\\$')) return false;
  let inClass = false;
  for (let at = 1; at < source.length - 1; at += 1) {
    const char = source[at]!;
    if (char === '\\') {
      if ('sSpPWDbB'.includes(source[at + 1] ?? '')) return false;
      at += 1;
    } else if (char === ' ') return false;
    else if (char === '[') { if (inClass) continue; if (source[at + 1] === '^') return false; inClass = true; }
    else if (char === ']') inClass = false;
    else if (char === '.' && !inClass) return false;
  }
  return true;
};

const opaqueString = (def: Def | undefined): boolean => def?.type === 'string'
  && (def.checks ?? []).some(check => check._zod.def.format === 'regex' && check._zod.def.pattern instanceof RegExp && opaqueIdPattern(check._zod.def.pattern));

const WRAPPERS = new Set(['optional', 'nullable', 'default', 'prefault', 'readonly', 'catch', 'nonoptional']);
const plain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// The sanitised arguments with each opaque id put back as the model wrote it, where the original still matches its own schema.
export const keepOpaqueIds = (schema: unknown, original: unknown, sanitised: unknown): unknown => {
  const def = defOf(schema);
  if (def === undefined) return sanitised;
  if (WRAPPERS.has(def.type)) return keepOpaqueIds(def.innerType, original, sanitised);
  if (def.type === 'pipe') return keepOpaqueIds(def.in, original, sanitised);
  if (def.type === 'string') return typeof original === 'string' && opaqueString(def) && accepts(schema, original) ? original : sanitised;
  if (def.type === 'object' && plain(original) && plain(sanitised)) {
    const shape = def.shape ?? {};
    return Object.fromEntries(Object.entries(sanitised).map(([key, value]) => [key, key in shape ? keepOpaqueIds(shape[key], original[key], value) : value]));
  }
  if (def.type === 'array' && Array.isArray(original) && Array.isArray(sanitised) && original.length === sanitised.length) {
    return sanitised.map((value, index) => keepOpaqueIds(def.element, original[index], value));
  }
  if (def.type === 'union') {
    const option = (def.options ?? []).find(candidate => accepts(candidate, original));
    return option === undefined ? sanitised : keepOpaqueIds(option, original, sanitised);
  }
  return sanitised;
};

// Every opaque-id field a schema holds, as a dotted path ([] for an array's items), for the test that pins the set.
export const opaqueIdFields = (schema: unknown, path = ''): string[] => {
  const def = defOf(schema);
  if (def === undefined) return [];
  if (WRAPPERS.has(def.type)) return opaqueIdFields(def.innerType, path);
  if (def.type === 'pipe') return opaqueIdFields(def.in, path);
  if (def.type === 'string') return opaqueString(def) ? [path] : [];
  if (def.type === 'object') return Object.entries(def.shape ?? {}).flatMap(([key, value]) => opaqueIdFields(value, path ? `${path}.${key}` : key));
  if (def.type === 'array') return opaqueIdFields(def.element, `${path}[]`);
  if (def.type === 'union') return [...new Set((def.options ?? []).flatMap(option => opaqueIdFields(option, path)))];
  return [];
};
