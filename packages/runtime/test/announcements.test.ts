import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  announcementBook, announcementsSpoken, whatsNewSection, WHATS_NEW_WINDOW_MS, runAnnouncementPass, switchOn,
  type Announcement, type AnnouncementOutcome, type AnnouncementPassCode, type AnnouncementPrerequisite,
} from '../src/channels/announcements';
import { CONTEXT_BUDGET } from '../src/conversation/context-budget';
import { inboxStore } from '../src/inbox/store';

// What's new: code holds the capability truth check, the opt-out and once-only; each new announcement live for the owner
// becomes one fact for the loop, which judges whether, how and when to tell them. These check what was offered, recorded and
// reported, never wording.
const NOW = Date.parse('2026-11-08T10:00:00Z');
const FAMILY: Announcement = { id: 'family', title: 'Family coordination', shipped: 'Waldo can coordinate with your family\'s Waldo.', why: 'Plans with family take less back and forth.',
  capability: 'TRUSTED_COORDINATION', requires: [], live: true };
const IMAGES: Announcement = { id: 'images', title: 'Images', shipped: 'Waldo can make images.', why: 'A quick visual when words are not enough.', capability: 'IMAGE_GENERATION', requires: [], live: true };

type Setup = Readonly<{
  feed?: readonly Announcement[]; switches?: Readonly<Record<string, string>>; has?: readonly AnnouncementPrerequisite[]; optedOut?: boolean;
  fetchFails?: boolean; checked?: string; release?: string;
}>;
type Pass = Readonly<{ code: AnnouncementPassCode; offered: string[]; reports: [string, AnnouncementOutcome][]; states: Record<string, string>; checked: string | undefined }>;

let seq = 0;
const pass = (setup: Setup, again?: Setup) => runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`announcements-${seq += 1}`)), async (_instance, state) => {
  const book = announcementBook(state.storage.sql);
  let checked: string | undefined;
  const run = async (s: Setup): Promise<Pass> => {
    if (s.checked !== undefined) checked = s.checked;
    const out = { offered: [] as string[], reports: [] as [string, AnnouncementOutcome][] };
    const code = await runAnnouncementPass({
      pass: s.release ?? 'r2', checkedPass: () => checked, markChecked: pass => { checked = pass; },
      fetch: async () => { if (s.fetchFails) throw new Error('directory down'); return s.feed ?? [FAMILY]; },
      book, optedOut: () => s.optedOut ?? false,
      switchOn: capability => switchOn((s.switches ?? { TRUSTED_COORDINATION: '1', IMAGE_GENERATION: 'on' })[capability]),
      has: async prerequisite => (s.has ?? ['app']).includes(prerequisite),
      offer: announcement => { out.offered.push(announcement.id); },
      transaction: work => state.storage.transactionSync(work),
      report: (id, outcome) => { out.reports.push([id, outcome]); },
      now: () => NOW, chose: () => undefined,
    });
    const states = Object.fromEntries(state.storage.sql.exec<{ id: string; state: string }>('SELECT id, state FROM announcements').toArray().map(row => [row.id, row.state]));
    return { code, ...out, states, checked };
  };
  const first = await run(setup);
  return [first, again ? await run(again) : first] as const;
});

const CAP = CONTEXT_BUDGET.whatsNewChars;

describe('what\'s new: each new capability live for the owner reaches the loop once, as a fact', () => {
  it('golden: with the switch on the announcement is offered once and recorded; a second release does not offer it again', async () => {
    const [first, second] = await pass({}, { release: 'r3' });
    expect([first.code, first.offered, first.states, first.reports, first.checked]).toEqual(['offered', ['family'], { family: 'card' }, [['family', 'eligible']], 'r2']);
    expect([second.code, second.offered, second.reports]).toEqual(['nothing_new', [], []]);
  });

  it('with the switch off nothing is offered or recorded, and it is checked again on a later release', async () => {
    const [off, on] = await pass({ switches: { TRUSTED_COORDINATION: '0' } }, { release: 'r3' });
    expect([off.code, off.offered, off.states, off.reports]).toEqual(['dry_run', [], {}, [['family', 'not_live']]]);
    expect([on.code, on.offered, on.states]).toEqual(['offered', ['family'], { family: 'card' }]);
  });

  it('a per-owner prerequisite that does not hold keeps it out', async () => {
    const [out] = await pass({ feed: [{ ...FAMILY, requires: ['google'] }], has: ['app'] });
    expect([out.offered, out.states, out.reports]).toEqual([[], {}, [['family', 'not_live']]]);
  });

  it('an owner who turned feature news off is offered nothing; nothing is kept, so turning it back on lets them hear it', async () => {
    const [out, later] = await pass({ optedOut: true }, { release: 'r3' });
    expect([out.offered, out.states, out.reports]).toEqual([[], {}, [['family', 'opted_out']]]);
    expect([later.offered, later.states]).toEqual([['family'], { family: 'card' }]);
  });

  it('dry run: an environment not yet live only reports eligibility, offers nothing, and stays open for the go', async () => {
    const [dry, live] = await pass({ feed: [{ ...FAMILY, live: false }] }, { release: 'r3', feed: [FAMILY] });
    expect([dry.code, dry.offered, dry.states, dry.reports]).toEqual(['dry_run', [], {}, [['family', 'eligible']]]);
    expect([live.offered, live.states]).toEqual([['family'], { family: 'card' }]);
  });

  it('two announcements in one release are two facts, each offered once', async () => {
    const [out] = await pass({ feed: [FAMILY, IMAGES] });
    expect([out.offered, out.states]).toEqual([['family', 'images'], { family: 'card', images: 'card' }]);
  });

  it('a directory that cannot answer leaves the release unchecked, so the next wake tries again', async () => {
    const [out, retry] = await pass({ fetchFails: true }, { release: 'r2' });
    expect([out.code, out.checked, out.offered]).toEqual(['fetch_failed', undefined, []]);
    expect([retry.code, retry.states]).toEqual(['offered', { family: 'card' }]);
  });
});

describe('the book and what\'s new', () => {
  it('what\'s new reads every capability decided in its window, so its count of the rest is the true one', async () => {
    const rows = await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('announcements-recent-all')), async (_i, state) => {
      const book = announcementBook(state.storage.sql);
      for (let i = 0; i < 8; i += 1) book.record({ ...IMAGES, id: `many${i}`, title: `Many ${i}` }, 'skipped', NOW - i);
      return book.recent(NOW - WHATS_NEW_WINDOW_MS);
    });
    expect(rows.map(row => row.id)).toEqual(Array.from({ length: 8 }, (_, i) => `many${i}`));
  });

  it('what\'s new names only recently decided capabilities, and nothing when there are none', async () => {
    const [section, empty] = await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('announcements-recent')), async (_i, state) => {
      const book = announcementBook(state.storage.sql);
      book.record(FAMILY, 'folded', NOW - WHATS_NEW_WINDOW_MS - 1);
      book.record(IMAGES, 'skipped', NOW);
      return [whatsNewSection(book.recent(NOW - WHATS_NEW_WINDOW_MS), CAP), whatsNewSection(book.recent(NOW + 1), CAP)];
    });
    expect(section).toContain('Images');
    expect(section).not.toContain('Family coordination');
    expect(section).toContain(JSON.stringify(JSON.stringify([{ id: 'images', title: 'Images', what_shipped: 'Waldo can make images.' }])));
    expect(empty).toBe('');
  });

  it('what\'s new stays within its cap however many shipped: what shipped while it fits, then titles, then a count', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ id: `cap${i}`, title: `Capability ${i}`, shipped: 'x'.repeat(1_000) }));
    const section = whatsNewSection(many, CAP);
    const listed = section.match(/cap\d/g) ?? [];
    expect(listed.length).toBeGreaterThan(1);
    expect(listed.length).toBeLessThan(many.length);
    expect(section.split('x'.repeat(1_000)).length - 1).toBe(1);
    // The rest are counted, past any page the book once held back.
    expect(section).toContain(`\n${many.length - listed.length} more shipped`);
    const short = whatsNewSection([{ id: 'one', title: 'One', shipped: 'y' }], 10 * CAP);
    expect(section.length - short.length).toBeLessThanOrEqual(CAP);
  });

  it('the cap holds on the copy as quoted into the prompt, where escaping grows it', () => {
    // Fits as raw JSON, overflows once quoted: only the quoted measure leaves it out.
    const shipped = '"'.repeat(Math.floor(CAP * 0.4));
    expect(JSON.stringify([{ id: 'q0', title: 'Quoted', what_shipped: shipped }]).length).toBeLessThan(CAP);
    const section = whatsNewSection([{ id: 'q0', title: 'Quoted', shipped }], CAP);
    const copy = section.slice(section.indexOf('\n\n['));
    expect(copy.length).toBeLessThanOrEqual(CAP);
    expect(copy).toContain('q0');
    expect(copy).not.toContain('what_shipped');
  });

  it('a switch is on unless it is unset or off', () => {
    expect(['1', 'on', '2'].map(switchOn)).toEqual([true, true, true]);
    expect([undefined, '', '0', 'off', 'false'].map(switchOn)).toEqual([false, false, false, false, false]);
  });

  it('a run that spoke with an offered announcement\'s fact among what it read marks it told, once; a run that read other facts does not', async () => {
    const [other, spoke, again] = await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('announcements-spoken')), async (_i, state) => {
      const book = announcementBook(state.storage.sql), inbox = inboxStore(state.storage.sql, () => NOW);
      book.record(FAMILY, 'card', NOW);
      const { seq } = inbox.append({ dedupe_key: 'announcement:family', occurred_at: NOW, body: { kind: 'announcement', announcement_id: 'family', title: FAMILY.title, why: FAMILY.why } });
      const factSeq = (key: string) => inbox.lastWithPrefix(key)?.seq ?? null;
      return [announcementsSpoken(book, factSeq, [String(seq + 100)]), announcementsSpoken(book, factSeq, [String(seq)]), announcementsSpoken(book, factSeq, [String(seq)])];
    });
    expect([other, spoke, again]).toEqual([[], ['family'], []]);
  });

  it('the book counts as told only what was offered and not yet spoken about', async () => {
    const told = await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('announcements-book')), async (_i, state) => {
      const book = announcementBook(state.storage.sql);
      book.record(FAMILY, 'card', NOW); book.record(IMAGES, 'skipped', NOW);
      return [book.offered(), book.spoke(['family', 'images']), book.spoke(['family']), book.offered()];
    });
    expect(told).toEqual([['family'], ['family'], [], []]);
  });
});
