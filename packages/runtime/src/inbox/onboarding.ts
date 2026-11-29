import { inboxDedupeKey, ONBOARDING_SOURCES, type InboxFactInput } from '@waldo/contracts';
import type { InboxPort } from './store';

// Every onboarding input is an inbox event (owner ruling 29 Nov): setup answers, health history chunks, backfill pages,
// look-up findings, contacts, imported memory, and a 'finished' per source. step names the input uniquely within its
// source (a chunk number, a page number, an answer id), so a retried upload is a duplicate. A source read per account (mail,
// calendar) finishes per account: its step is the account, and the source shows done once any account finished.
export type OnboardingSource = (typeof ONBOARDING_SOURCES)[number];
export const onboardingFact = (source: OnboardingSource, step: string, at: number, event: Readonly<{ event: 'answer' | 'chunk' | 'page' | 'finding'; count?: number; note?: string }> | Readonly<{ event: 'finished'; outcome: 'done' | 'skipped'; count?: number }>, traceId?: string): InboxFactInput => ({
  dedupe_key: inboxDedupeKey.onboarding(source, event.event === 'finished' ? `finished:${step}` : step),
  occurred_at: at,
  ...(traceId ? { trace_id: traceId } : {}),
  body: { kind: 'onboarding', source, ...event },
});

// Progress per source for the app's onboarding view (lane C's contract): state and counts only, never content.
export type SourceProgress = Readonly<{ source: OnboardingSource; state: 'pending' | 'reading' | 'done' | 'skipped'; events: number; items: number }>;
export const onboardingProgress = (inbox: InboxPort): readonly SourceProgress[] => {
  const by = new Map<OnboardingSource, { state: SourceProgress['state']; events: number; items: number }>(ONBOARDING_SOURCES.map(source => [source, { state: 'pending', events: 0, items: 0 }]));
  for (let at = 0; ;) {
    const page = inbox.listSince(at, 200);
    for (const fact of page.facts) {
      if (fact.body?.kind !== 'onboarding') continue;
      const entry = by.get(fact.body.source)!;
      if (fact.body.event === 'finished') entry.state = fact.body.outcome ?? 'done';
      else { entry.events += 1; entry.items += fact.body.count ?? 1; if (entry.state === 'pending') entry.state = 'reading'; }
    }
    if (page.next === null) break;
    at = page.next;
  }
  return ONBOARDING_SOURCES.map(source => ({ source, ...by.get(source)! }));
};
