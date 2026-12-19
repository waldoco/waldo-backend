// A model of Anthropic's prompt cache over real wire bodies, to measure what a sequence of requests reads and writes. Rules
// from the prompt caching guide (read 7 Dec): the prefix is tools, then system, then messages; at most four breakpoints;
// hour entries before five-minute ones (else the API refuses); each breakpoint looks back at most 20 blocks for a written
// prefix; a write lands at each breakpoint past the longest hit, at that breakpoint's lifetime; a hit refreshes its entry.
// Tokens are estimated at 4 bytes each. Every tool, system block and message content block is one block.

const BYTES_PER_TOKEN = 4;
const LOOKBACK = 20;
const LIFETIME_MS = { '5m': 5 * 60_000, '1h': 60 * 60_000 } as const;
type Lifetime = keyof typeof LIFETIME_MS;

export type CacheUse = Readonly<{ read: number; write5m: number; write1h: number; uncached: number }>;

type Block = Readonly<{ key: string; tokens: number; lifetime?: Lifetime }>;

// Two FNV-1a lanes run over every block in order, so a block's key names the whole prefix up to and including it.
const step = (state: readonly [number, number], text: string): [number, number] => {
  let [a, b] = state;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x01000193 ^ 0x5bd1e995) >>> 0;
  }
  return [a, b];
};

const blocksOf = (body: Record<string, unknown>): Block[] => {
  const raw: unknown[] = [];
  for (const tool of (body.tools as unknown[] | undefined) ?? []) raw.push(tool);
  const system = body.system as string | unknown[] | undefined;
  if (typeof system === 'string') raw.push({ type: 'text', text: system });
  else for (const block of system ?? []) raw.push(block);
  const firstMessage = raw.length;
  for (const message of (body.messages as Array<{ role: string; content: string | unknown[]; output_config?: unknown }> | undefined) ?? []) {
    // An effort-only system message is part of the prefix it sits in, though it holds no block.
    if (message.output_config !== undefined) raw.push({ role: message.role, output_config: message.output_config });
    if (typeof message.content === 'string') raw.push({ role: message.role, type: 'text', text: message.content });
    else for (const block of message.content) raw.push({ role: message.role, ...(block as object) });
  }
  // Caches are per model, and a top-level effort or thinking change loses the messages tier (the caching guide's invalidation
  // hierarchy), so both are part of every message block's key.
  let state: [number, number] = step([0x811c9dc5, 0x2c9277b5], String(body.model ?? ''));
  const settings = JSON.stringify({ effort: (body.output_config as { effort?: unknown } | undefined)?.effort ?? null, thinking: body.thinking ?? null });
  return raw.map((block, index) => {
    if (index === firstMessage) state = step(state, settings);
    const { cache_control: control, ...bare } = block as { cache_control?: { ttl?: string } };
    const text = JSON.stringify(bare);
    state = step(state, text);
    return { key: `${index}:${state[0].toString(16)}${state[1].toString(16)}`, tokens: Math.ceil(text.length / BYTES_PER_TOKEN), ...(control ? { lifetime: control.ttl === '1h' ? '1h' as const : '5m' as const } : {}) };
  });
};

export const promptCache = () => {
  const entries = new Map<string, Readonly<{ lifetime: Lifetime; expires: number }>>();
  const live = (key: string, at: number) => { const entry = entries.get(key); return entry !== undefined && entry.expires > at; };
  return {
    send(body: Record<string, unknown>, at: number): CacheUse {
      const blocks = blocksOf(body);
      const marks = blocks.flatMap((block, index) => block.lifetime ? [index] : []);
      if (marks.length > 4) throw new Error(`${marks.length} cache breakpoints; the API allows 4`);
      const firstMinutes = marks.findIndex((index) => blocks[index]!.lifetime === '5m');
      if (firstMinutes >= 0 && marks.slice(firstMinutes).some((index) => blocks[index]!.lifetime === '1h')) throw new Error('an hour breakpoint after a five-minute one');
      let hit = -1;
      for (const mark of marks) for (let index = mark; index >= Math.max(0, mark - LOOKBACK + 1); index -= 1) {
        if (live(blocks[index]!.key, at)) { hit = Math.max(hit, index); break; }
      }
      const sum = (from: number, to: number) => blocks.slice(from, to + 1).reduce((total, block) => total + block.tokens, 0);
      let write5m = 0, write1h = 0, boundary = hit;
      for (const mark of marks) {
        if (mark <= boundary) continue;
        const tokens = sum(boundary + 1, mark);
        if (blocks[mark]!.lifetime === '1h') write1h += tokens; else write5m += tokens;
        boundary = mark;
      }
      const last = marks.at(-1) ?? -1;
      for (const mark of marks) { const lifetime = blocks[mark]!.lifetime!; entries.set(blocks[mark]!.key, { lifetime, expires: at + LIFETIME_MS[lifetime] }); }
      if (hit >= 0) { const entry = entries.get(blocks[hit]!.key)!; entries.set(blocks[hit]!.key, { ...entry, expires: at + LIFETIME_MS[entry.lifetime] }); }
      return { read: sum(0, hit), write5m, write1h, uncached: sum(Math.max(last, hit) + 1, blocks.length - 1) };
    },
  };
};
