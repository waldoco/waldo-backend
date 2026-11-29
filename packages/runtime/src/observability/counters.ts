// Workers Analytics Engine counters with closed, low-cardinality labels: never an owner, trace, account, address or health
// value. A label outside its list is refused at compile time and dropped at run time.
export const COUNTER_EVENTS = ['ingress_queued', 'ingress_delivered', 'ingress_retry', 'ingress_dead_letter', 'ingress_malformed', 'ingress_dlq', 'ingress_backlog', 'watch_renew_failed', 'watch_expiring', 'backfill_page', 'fact_appended', 'fact_duplicate', 'alarm_poked', 'rate_limited'] as const;
export const COUNTER_SOURCES = ['gmail', 'gcal', 'whatsapp', 'imessage', 'inbound_email', 'app', 'health', 'none'] as const;
export type CounterEvent = (typeof COUNTER_EVENTS)[number];
export type CounterSource = (typeof COUNTER_SOURCES)[number];
type Dataset = Readonly<{ writeDataPoint(point: Readonly<{ blobs?: string[]; doubles?: number[]; indexes?: string[] }>): void }>;

export const counter = (dataset: Dataset | undefined) => (event: CounterEvent, source: CounterSource = 'none', value = 1): void => {
  if (!dataset || !COUNTER_EVENTS.includes(event) || !COUNTER_SOURCES.includes(source) || !Number.isFinite(value)) return;
  try { dataset.writeDataPoint({ blobs: [event, source], doubles: [value], indexes: [event] }); } catch { /* counters never fail the path they count */ }
};
