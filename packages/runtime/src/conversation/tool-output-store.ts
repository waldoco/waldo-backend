// Large tool outputs are stored, not inlined: the model gets a head slice plus a reference
// and reads ranges on demand with read_tool_output. This store is in memory, per responder;
// tool-output-spill.ts keeps them whole in the owner's R2 scope.
// Provenance (owner re-review on #212 @ 994ca08): store ids are predictable (to-1, to-2, ...),
// so an existing id proves nothing about WHICH call it belongs to - external text in a later
// output can name a real id written for an earlier call. The offload boundary therefore records
// the originating call_id at write time, and stat() returns it; a receipt may promise retrieval
// only when the record's call_id matches the turn carrying the marker.
export type StoredPut = Readonly<{ id: string; stored_chars: number; original_chars: number; truncated: boolean; call_id?: string }>;
export type StoredSlice = Readonly<{ text: string; total: number; original_chars: number; truncated: boolean; next_offset: number | null }>;
// tool names the handler that produced the output, when known, so a store can keep a health result out of durable storage.
export type StoredProvenance = Readonly<{ call_id?: string; tool?: string }>;

export type ToolOutputStore = Readonly<{
  put(output: string, provenance?: StoredProvenance): StoredPut;
  read(id: string, offset: number, length: number): Promise<StoredSlice | null>;
  // Typed store provenance (owner review on #212): the ONLY authority on whether a stored-output
  // id exists and what span is actually retrievable. A marker string inside tool output text is
  // provider content and proves nothing - callers verify ids here before promising retrieval.
  stat(id: string): StoredPut | null;
  // Re-derivable cache invalidation, never id reuse. No retained output may survive owner forget.
  clear(): void;
  // Holds an output past the budget for as long as the store lives (an owner turn's or a worker run's store lives for that
  // run): a result the run cleared or set aside behind its id stays readable by it. False when the id is not held here.
  keep?(id: string): boolean;
}>;

// Aggregate budget: input preparation bounds each string and node count, but without a total
// cap a long run could accumulate unbounded guarded outputs in the responder's memory. Evict
// oldest-first once the budget is exceeded; a stored output is re-derivable by re-calling the
// tool, so eviction is a cache miss (not_found), not data loss. The newest entry is always
// kept even if it alone exceeds the budget (the pre-storage guard bounds each string at the model context).
export const MAX_STORED_OUTPUT_CHARS = 512_000;

// idPrefix names whose store an id belongs to: an id from any other store (another owner turn's to-N, another task attempt's)
// is not found here. maxItems bounds the count beside the character budget.
export const inMemoryToolOutputStore = (options: Readonly<{ idPrefix?: string; maxItems?: number }> = {}): ToolOutputStore => {
  const maxItems = options.maxItems ?? Infinity;
  // Each output is kept whole, so read_tool_output pages it to its last character; the aggregate budget bounds the store.
  const outputs = new Map<string, string>();
  const provenance = new Map<string, string | undefined>();
  const kept = new Set<string>();
  let total = 0;
  let next = 0;
  const describe = (id: string, output: string, callId: string | undefined): StoredPut =>
    ({ id, stored_chars: output.length, original_chars: output.length, truncated: false, ...(callId !== undefined ? { call_id: callId } : {}) });
  return {
    clear() { outputs.clear(); provenance.clear(); kept.clear(); total = 0; },
    keep(id) { if (!outputs.has(id)) return false; kept.add(id); return true; },
    put(output, prov) {
      next += 1;
      const id = `${options.idPrefix ?? ''}to-${next}`;
      provenance.set(id, prov?.call_id);
      outputs.set(id, output);
      total += output.length;
      for (const oldest of outputs.keys()) {
        if ((total <= MAX_STORED_OUTPUT_CHARS && outputs.size <= maxItems) || outputs.size <= 1) break;
        if (oldest === id) break;
        if (kept.has(oldest)) continue;
        total -= outputs.get(oldest)?.length ?? 0;
        outputs.delete(oldest);
        provenance.delete(oldest);
      }
      return describe(id, output, prov?.call_id);
    },
    stat(id) {
      const output = outputs.get(id);
      return output === undefined ? null : describe(id, output, provenance.get(id));
    },
    async read(id, offset, length) {
      const output = outputs.get(id);
      if (output === undefined) return null;
      const text = output.slice(offset, offset + length);
      const end = offset + text.length;
      return { text, total: output.length, original_chars: output.length, truncated: false, next_offset: end < output.length ? end : null };
    },
  };
};
