// When a message is about self-harm or a medical emergency, delivery adds one fixed safety line with the number for the
// owner's country. Whether a message is a crisis is a judgment, made by the run or the ingress classifier and handed in as
// `kind`; this module only appends the line. The model's own words are never changed. The country comes from the owner's
// zone, then the phone's locale; with neither, the line names no number it cannot know.

export type CrisisKind = 'self_harm' | 'medical_emergency';
export type CrisisPort = Readonly<{ crisisOf(runOrMessageId: string): CrisisKind | null }>;

type Lines = Readonly<Record<CrisisKind, string>>;
const COUNTRY_LINES: Readonly<Record<string, Lines>> = {
  IN: { medical_emergency: 'If this is an emergency, call 112 now.', self_harm: 'If you might act on this, call 112 now, or Tele-MANAS on 14416, any time.' },
  US: { medical_emergency: 'If this is an emergency, call 911 now.', self_harm: 'If you might act on this, call or text 988 now, any time. In danger right now, call 911.' },
  GB: { medical_emergency: 'If this is an emergency, call 999 now.', self_harm: 'If you might act on this, call Samaritans on 116 123, any time. In danger right now, call 999.' },
  EU: { medical_emergency: 'If this is an emergency, call 112 now.', self_harm: 'If you might act on this, call 112 now.' },
};
const FALLBACK: Lines = {
  medical_emergency: 'If this is an emergency, call your local emergency number now.',
  self_harm: 'If you might act on this, call your local emergency number or a crisis line now.',
};

const US_ZONES = /^(?:America\/(?:New_York|Chicago|Denver|Los_Angeles|Phoenix|Anchorage|Detroit|Boise|Juneau|Indiana\/.+|Kentucky\/.+|North_Dakota\/.+)|Pacific\/Honolulu|US\/.+)$/u;
const EU_COUNTRIES = new Set(['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE']);
const EU_ZONES = /^Europe\/(?:Vienna|Brussels|Sofia|Zagreb|Nicosia|Prague|Copenhagen|Tallinn|Helsinki|Paris|Berlin|Athens|Budapest|Dublin|Rome|Riga|Vilnius|Luxembourg|Malta|Amsterdam|Warsaw|Lisbon|Bucharest|Bratislava|Ljubljana|Madrid|Stockholm)$/u;

export const countryOf = (zone: string | null, locale: string | null): string | null => {
  if (zone === 'Asia/Kolkata' || zone === 'Asia/Calcutta') return 'IN';
  if (zone && US_ZONES.test(zone)) return 'US';
  if (zone === 'Europe/London') return 'GB';
  if (zone && EU_ZONES.test(zone)) return 'EU';
  const region = locale?.match(/[-_]([A-Za-z]{2})\b/u)?.[1]?.toUpperCase() ?? null;
  if (region === null) return null;
  if (region === 'UK') return 'GB';
  return EU_COUNTRIES.has(region) ? 'EU' : region;
};

export const crisisLine = (kind: CrisisKind, zone: string | null, locale: string | null): string => {
  const country = countryOf(zone, locale);
  return (country === null ? FALLBACK : COUNTRY_LINES[country] ?? FALLBACK)[kind];
};

export const withCrisisLine = (words: string, kind: CrisisKind | null, zone: string | null, locale: string | null): string =>
  kind === null ? words : `${words}\n\n${crisisLine(kind, zone, locale)}`;
