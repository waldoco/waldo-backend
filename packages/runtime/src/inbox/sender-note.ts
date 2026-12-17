import { fromAddress } from '../memory/people';

type Sql = Pick<SqlStorage, 'exec'>;
const LIVE = "('active', 'promoted')";
const tableExists = (sql: Sql, name: string) => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?", name).one().n > 0;

// What Waldo already holds about a mail's sender and thread, as a few words beside the mail in the run: the person in the People
// map the From address belongs to (name, ring, how Waldo's notes name them) and any open loop that came from this thread. It
// adds no filter and no score: the run still sees every mail and judges it; this only saves a look-up to connect the dots.
export const senderNote = (sql: Sql) => (from: string, threadId: string): string | null => {
  const notes: string[] = [];
  const address = fromAddress(from);
  if (address && tableExists(sql, 'entities') && tableExists(sql, 'claims')) {
    const person = sql.exec<{ id: number; name: string; ring: string | null }>(`SELECT DISTINCT entities.id, entities.name, entities.ring FROM entities, json_each(entities.addresses)
      WHERE entities.kind = 'person' AND entities.addresses IS NOT NULL AND lower(json_each.value) = ?
        AND EXISTS (SELECT 1 FROM claim_links JOIN claims ON claims.id = claim_links.claim_id WHERE claim_links.entity_id = entities.id AND claims.status IN ${LIVE})
      ORDER BY entities.id LIMIT 1`, address).toArray()[0];
    if (person) {
      const relations = [...new Set(sql.exec<{ relation: string }>(`SELECT claim_links.relation AS relation FROM claim_links JOIN claims ON claims.id = claim_links.claim_id
        WHERE claim_links.entity_id = ? AND claim_links.relation IS NOT NULL AND claims.status IN ${LIVE} ORDER BY claims.last_seen_at DESC, claims.id DESC`, person.id).toArray().map(row => row.relation))].slice(0, 3);
      const about = [...(person.ring ? [person.ring] : []), ...relations];
      notes.push(`in People as ${person.name}${about.length ? ` (${about.join(', ')})` : ''}`);
    }
  }
  if (threadId && tableExists(sql, 'loops') && tableExists(sql, 'loop_mail_sources') && tableExists(sql, 'observed_mail')) {
    const loops = sql.exec<{ title: string }>(`SELECT l.title FROM loops l JOIN loop_mail_sources s ON s.loop_id = l.id JOIN observed_mail m ON m.source_ref = s.source_ref
      WHERE m.thread_id = ? AND l.status = 'open' GROUP BY l.title ORDER BY MIN(l.created_at) LIMIT 2`, threadId).toArray();
    if (loops.length) notes.push(`open loop on this thread: ${loops.map(loop => JSON.stringify(loop.title)).join(', ')}`);
  }
  return notes.length ? notes.join('; ') : null;
};
