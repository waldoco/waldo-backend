// Deletion across every store an owner's data reaches (rulings: DO SQLite, R2, Supabase, dead-letter queues, Workflow
// state). Each store is tried and reported on its own, so one failure never hides another; the caller retries what failed.
// Queue messages already in flight cannot be deleted: they are dropped on arrival because the owner object is gone.
export type EraseStore = 'inbox' | 'event_log' | 'r2_ingress' | 'r2_deadletter' | 'supabase' | 'workflows';
export type EraseDeps = Readonly<{
  doName: string;
  inbox: Readonly<{ erase(): void }>;
  events: Readonly<{ erase(): void }>;
  r2: Readonly<{ list(prefix: string, cursor?: string): Promise<Readonly<{ keys: readonly string[]; cursor?: string }>>; delete(keys: readonly string[]): Promise<void> }>;
  supabase(): Promise<void>;
  // Backfill instance ids for this owner (backfillInstanceId per account and kind); each is terminated if still running.
  workflows: Readonly<{ ids(): Promise<readonly string[]>; terminate(id: string): Promise<void> }>;
}>;
export type EraseOutcome = Readonly<Record<EraseStore, 'done' | 'failed'>>;

const prefixDelete = async (deps: EraseDeps, prefix: string): Promise<void> => {
  let cursor: string | undefined;
  do {
    const page = await deps.r2.list(prefix, cursor);
    if (page.keys.length) await deps.r2.delete(page.keys);
    cursor = page.cursor;
  } while (cursor);
};

export const eraseOwnerEverywhere = async (deps: EraseDeps): Promise<EraseOutcome> => {
  const owner = encodeURIComponent(deps.doName);
  const attempt = async (run: () => unknown): Promise<'done' | 'failed'> => { try { await run(); return 'done'; } catch { return 'failed'; } };
  return {
    inbox: await attempt(() => deps.inbox.erase()),
    event_log: await attempt(() => deps.events.erase()),
    r2_ingress: await attempt(() => prefixDelete(deps, `ingress/${owner}/`)),
    r2_deadletter: await attempt(() => prefixDelete(deps, `deadletter/${owner}/`)),
    supabase: await attempt(() => deps.supabase()),
    workflows: await attempt(async () => { for (const id of await deps.workflows.ids()) await deps.workflows.terminate(id).catch((error: unknown) => { if (!/not_found/i.test(String(error))) throw error; }); }),
  };
};
