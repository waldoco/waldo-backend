// The owner's time zone as written: whether Intl takes it, and its IANA name.
export const validZone = (zone: string): boolean => {
  try {
    return zone.length > 0 && Boolean(new Intl.DateTimeFormat('en', { timeZone: zone }));
  } catch {
    return false;
  }
};
// The owner's zone as an IANA name (Area/Location, or UTC), or null. Intl also takes offsets (+05:30) and abbreviations
// (EST, IST), which carry no daylight-saving rules or are ambiguous, and resolves both to some zone, so the name as written is
// what is checked. Its case is taken from Intl's own list where the list has it; the list holds the legacy spelling of some
// zones (Asia/Calcutta), so a name it lacks is kept as written rather than renamed.
export const ianaZone = (zone: string): string | null => {
  if (zone.toUpperCase() === 'UTC') return 'UTC';
  if (!/^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+$/.test(zone) || !validZone(zone)) return null;
  return Intl.supportedValuesOf('timeZone').find((known) => known.toLowerCase() === zone.toLowerCase()) ?? zone;
};
