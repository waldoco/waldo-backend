import { validId } from '@waldo/workspace';
import { asciiDigits } from '../security/decimal-digits';
import {
  DERIVED_SCORE_PATTERNS,
  HEALTH_DESTINATION_RULES,
  MODEL_CONTEXT_MAX_CHARS,
  PLAIN_WORD_DERIVED_SCORES,
  derivedHealthDestinationViewSchema,
  PHONE_OUTSIDE_US,
  PII_PATTERNS,
  RAW_SENSOR_PATTERNS,
  ROLE_TAG_PATTERN,
  SANITISE_DESTINATION_POLICIES,
  TRUNCATION_MARKER,
  sanitiseInputSchema,
  type Redaction,
  type RedactionKind,
  type SanitiseCheck,
  type SanitiseDecodeFailure,
  type SanitiseDenialDiagnostic,
  type SanitiseDestination,
  type SanitiseDestinationPolicy,
  type SanitiseFailureReason,
  type SanitiseInput,
  type SourceTaint,
  type SanitiseResult,
} from '@waldo/contracts';

type JsonValue = SanitiseInput['payload'];

interface PreparedInput extends Omit<SanitiseInput, 'payload'> {
  payload: JsonValue;
}

// An invalid bundle says why decoding stopped short.
type DecodeBundle = { views: string[] } & (
  | { invalid: false }
  | { invalid: true; failure: SanitiseDecodeFailure }
);

interface EncodedSpan {
  key: string;
  start: number;
  end: number;
  decoded: string;
}

interface DecodeNode {
  text: string;
  spans: EncodedSpan[];
}

interface TransformResult {
  invalid: boolean;
  payload: JsonValue;
}

const MAX_PREFLIGHT_DEPTH = 128;
const MAX_PREFLIGHT_NODES = 20_000;
// One string may be as long as the model's own context allows; the destination policy then enforces its own cap.
const MAX_PREFLIGHT_STRING_CHARS = MODEL_CONTEXT_MAX_CHARS;
const MAX_DECODE_PASSES = 2;
// The most views decodedViews can generate. Each frontier node yields at most DECODE_VIEW_KINDS new views per pass
// (all spans, JSON escapes, percent, base64), and each of those may join the next frontier, so pass p yields at most
// DECODE_VIEW_KINDS^p views and all passes together sum(DECODE_VIEW_KINDS^p, p = 1..MAX_DECODE_PASSES) = 4 + 16 = 20.
// Every decoder only shortens text (a JSON escape is 6 characters to 1, a percent byte 3 to at most 1, base64 4 to 3),
// so no view is longer than the text, and the decoded total is at most MAX_DECODE_VIEWS times the text length. A
// decoder that ever lengthened text, or a wider fan-out, would trip this cap and fail closed as decode:budget.
const DECODE_VIEW_KINDS = 4;
const MAX_DECODE_VIEWS = Array.from({ length: MAX_DECODE_PASSES }, (_, pass) => DECODE_VIEW_KINDS ** (pass + 1)).reduce((sum, views) => sum + views, 0);
const REDACTION_ORDER: readonly RedactionKind[] = [
  'email',
  'phone',
  'attendee_name',
  'address',
  'credit_card',
  'instruction_pattern',
];

const HEALTH_KEY = /(?:^|[^a-z0-9])(?:hrv|heart[\s_-]*rate(?:[\s_-]*variability)?|resting[\s_-]*heart[\s_-]*rate|pulse|spo2|oxygen[\s_-]*saturation|blood[\s_-]*oxygen|systolic|diastolic|blood[\s_-]*pressure|bp|body[\s_-]*(?:weight|mass|temperature)|weight|respiratory[\s_-]*rate|breathing[\s_-]*rate|blood[\s_-]*glucose|glucose|steps|step[\s_-]*count|motion|circadian|calorie[\s_-]*burn|calories[\s_-]*burned|active[\s_-]*energy|sleep(?:[\s_-]*(?:hours?|duration|minutes?|mins?|efficiency|stages?))?|rem[\s_-]*sleep|deep[\s_-]*sleep|provider[\s_-]*payload|health[\s_-]*payload|raw[\s_-]*payload|crs|form(?:[\s_-]*score)?|recovery(?:[\s_-]*score)?|load(?:[\s_-]*score)?)(?:[^a-z0-9]|$)/i;
const HEALTH_KEY_COMPACT = /^(?:hrv(?:ms)?|heartratevariability(?:ms)?|restingheartrate(?:bpm)?|heartrate(?:bpm)?|pulse(?:bpm)?|spo2|oxygensaturation(?:percent|pct)?|bloodoxygen(?:percent|pct)?|systolic(?:mmhg)?|diastolic(?:mmhg)?|bloodpressure|bp|bodyweight(?:kg|lb|lbs)?|bodymass(?:kg|lb|lbs)?|weight(?:kg|lb|lbs)?|bodytemperature|respiratoryrate|breathingrate|bloodglucose|glucose|steps|stepcount|motion|circadian|calorieburn(?:kcal)?|caloriesburned(?:kcal)?|activeenergy(?:kcal)?|sleep(?:hours|duration|minutes|mins|efficiency|stages?)?|remsleep(?:minutes|mins)?|deepsleep(?:minutes|mins)?|providerpayload|healthpayload|rawpayload|crs|form(?:score)?|recovery(?:score)?|load(?:score)?)$/i;
const HEALTH_INDICATOR_VALUE = /^(?:hrv|heart rate(?: variability)?|resting heart rate|pulse|spo2|oxygen saturation|blood oxygen|systolic|diastolic|blood pressure|bp|body weight|body mass|weight|body temperature|respiratory rate|breathing rate|blood glucose|glucose|steps|step count|motion|circadian|sleep|sleep efficiency|sleep stage|sleep stages|rem sleep|deep sleep|active energy|calorie burn|provider payload|health payload|raw payload|crs|form|recovery|load)$/i;
const NUMERIC_VALUE = /^\s*["']?[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(?:\s*\/\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)?["']?\s*$/;
const HEALTH_DISCRIMINATOR_KEY = /^(?:metric|measure|measurement|indicator|signal|type|kind|name)$/i;
const FORBIDDEN_HEALTH_PAYLOAD_KEY = /^(?:motion|circadian|provider[\s_-]*payload|health[\s_-]*payload|raw[\s_-]*payload|sleep[\s_-]*stages?)$/i;
const RAW_HEALTH_SERIES_KEY = /^(?:samples?|series)$/i;
const DERIVED_HEALTH_ELIGIBILITIES = new Set([
  'trigger_prompt',
  'volatile_run',
  'runtime_trace',
  'r2_today_summary',
  'r2_baselines_summary',
]);
const HEALTH_UNIT_VALUE = /^(?:ms|bpm|beats|breaths?(?: per minute)?|percent|pct|%|mmhg|kg|kgs|lb|lbs|pounds?|kcal|cal|calories|steps?|hours?|hrs?|minutes?|mins?|celsius|fahrenheit|°c|°f|degrees?\s*[cf]|mg\/dl|mmol\/l)$/i;
// Health phrases with a number: the free-text floor for destinations the structured checks do not cover.
export const HEALTH_FREE_TEXT_NUMERIC: readonly RegExp[] = [
  /\b(?:hrv|heart[\s_-]*rate(?:[\s_-]*variability)?|resting[\s_-]*heart[\s_-]*rate|pulse|spo2|oxygen[\s_-]*saturation|blood[\s_-]*oxygen|systolic|diastolic|blood[\s_-]*pressure|bp|body[\s_-]*(?:weight|mass)|weight|calorie[\s_-]*burn|calories[\s_-]*burned|active[\s_-]*energy|sleep(?:[\s_-]*(?:hours?|duration|minutes?|mins?))?|rem[\s_-]*sleep|deep[\s_-]*sleep|crs|form(?:[\s_-]*score)?|recovery(?:[\s_-]*score)?|load(?:[\s_-]*score)?)\b\s*,\s*["']?-?\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?["']?\s*,\s*(?:ms|bpm|beats|percent|pct|%|mmhg|kg|kgs|lb|lbs|pounds?|kcal|cal|calories|hours?|hrs?|minutes?|mins?)(?=$|[^a-z0-9])/i,
  /\b(?:hrv|rmssd|sdnn|heart[\s_-]*rate(?:[\s_-]*variability)?|resting[\s_-]*heart[\s_-]*rate|pulse|spo2|oxygen[\s_-]*saturation|blood[\s_-]*oxygen|systolic|diastolic|body[\s_-]*(?:weight|mass)|calorie[\s_-]*burn|calories[\s_-]*burned|active[\s_-]*energy)\b(?:\s*\(\s*(?:rmssd|sdnn)\s*\))?(?:\s+(?:\w+(?!\w)|\w*[A-Za-z_](?=\d))){0,3}?\s*(?:[:=,]\s*)?["']?\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?\s*(?:ms|bpm|beats|percent|pct|%|mmhg|kg|kgs|lb|lbs|pounds?|kcal|cal|calories)?(?=$|[^a-z0-9])/i,
  /\b(?:blood[\s_-]*pressure|bp)\b(?:\s+(?:\w+(?!\w)|\w*[A-Za-z_](?=\d))){0,2}?\s*(?:[:=,]\s*)?["']?\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?/i,
  /\b(?:blood[\s_-]*pressure|bp)\b(?:\s+(?:\w+(?!\w)|\w*[A-Za-z_](?=\d))){0,2}?\s*(?:[:=,]\s*)?["']?\d+(?:\.\d+)?\s*mmhg\b/i,
  /\b(?:sleep|slept|rem[\s_-]*sleep|deep[\s_-]*sleep|time[\s_-]*asleep)\b(?:\s+(?:\w+(?!\w)|\w*[A-Za-z_](?=\d))){0,3}?\s*(?:[:=,]\s*)?(?:~\s*)?["']?\d+(?:\.\d+)?\s*(?:hours?|hrs?|minutes?|mins?|h(?:\s*\d{1,2}\s*m(?:ins?|inutes?)?)?)\b/i,
  /\b(?:crs|form|recovery|load)(?:[\s_-]*score)?\b(?:\s+(?:\w+(?!\w)|\w*[A-Za-z_](?=\d))){0,2}?\s*(?:[:=,]\s*)?["']?\d{1,3}\b/i,
  /\b(?:steps|step[\s_-]*count|motion|circadian|sleep[\s_-]*efficiency|sleep[\s_-]*stages?|body[\s_-]*temperature|respiratory[\s_-]*rate|breathing[\s_-]*rate|blood[\s_-]*glucose|glucose|provider[\s_-]*payload|health[\s_-]*payload|raw[\s_-]*payload)\b(?:\s+(?:\w+(?!\w)|\w*[A-Za-z_](?=\d))){0,3}?\s*(?:[:=,]\s*)?["']?\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?\s*(?:steps|percent|pct|%|minutes?|mins?|celsius|fahrenheit|breaths?(?:\s+per\s+minute)?|mg\/dl|mmol\/l)?(?=$|[^a-z0-9])/i,
  /\b(?:hrv|heart[\s_-]*rate|spo2|blood[\s_-]*pressure|body[\s_-]*weight|steps|sleep[\s_-]*duration|body[\s_-]*temperature|respiratory[\s_-]*rate|glucose|crs|form|recovery|load)\b(?:\s+(?:\w+(?!\w)|\w*[A-Za-z_](?=\d))){0,3}?\s*(?:[:=,]\s*)?["']?[+-]?(?:\d+(?:\.\d*)?|\.\d+)[eE][+-]?\d+["']?(?=$|[^a-z0-9])/i,
  /\b(?:hrv|heart[\s_-]*rate|spo2|blood[\s_-]*pressure|body[\s_-]*(?:weight|temperature)|steps|sleep[\s_-]*(?:duration|efficiency)|respiratory[\s_-]*rate|glucose|crs|form|recovery|load)\b(?:\s+(?:\w+(?!\w)|\w*[A-Za-z_](?=\d))){0,3}?\s*(?:[:=,]\s*)?["']?-?\d+(?:\.\d+)?["']?(?:\s*(?:,\s*)?)(?:°[cf]|degrees?\s*[cf])(?=$|[^a-z0-9])/i,
  // A wrist temperature is a deviation from the owner's baseline: a signed number, a decimal or a number with a degree sign, after
  // the few words a reading puts between ("wrist temp up 0.4°C"), so "wrist temperature feature in iOS 17" is not one. A whole
  // number with no unit counts only in the range a wrist reads in Celsius or Fahrenheit, and not as a count of days or times.
  /\bwrist[\s_-]*temp(?:erature)?\b(?:\s+(?:deviation|delta|change|is|was|of|at|about|around|up|down|by|rose|fell|dropped|climbed|to|from|reads?|reading)\b)*\s*(?:[:=,]\s*)?["']?(?:[+\-−]\s?\d+(?:\.\d+)?|\d+\.\d+|\d+(?=\s*(?:°|degrees?\b|[cf]\b|celsius|fahrenheit))|(?:3\d|4[0-2]|8[6-9]|9\d|10[0-8])\b(?!\s*(?:hours?|hrs?|minutes?|mins?|seconds?|secs?|days?|nights?|weeks?|months?|times|percent)\b))/i,
  // Hours and minutes glued with no minute unit ("sleep 7h22"), right after the sleep word: with a word between it is as
  // often a clock time ("sleep at 10h30").
  /\b(?:sleep|slept|rem[\s_-]*sleep|deep[\s_-]*sleep|time[\s_-]*asleep)\b\s*(?:[:=,]\s*)?(?:~\s*)?\d{1,2}h[0-5]\d\b/i,
];
// Health phrases without a number (a state named in words). Kept apart so a later qualitative entry can never join the
// numeric floor by accident.
const HEALTH_FREE_TEXT_QUALITATIVE: readonly RegExp[] = [
  /\b(?:motion|circadian(?:\s+rhythm)?|sleep[\s_-]*stage)\b\s*(?::|=|,|\bis\b|\bwas\b)\s*["']?[a-z][a-z\s_-]{0,32}["']?(?=$|[;,.])/i,
];
const HEALTH_FREE_TEXT: readonly RegExp[] = [...HEALTH_FREE_TEXT_NUMERIC, ...HEALTH_FREE_TEXT_QUALITATIVE];

// What may sit between a metric and its number in a reading: a separator or a reading word ("was", "about", "of").
// Anything else ("check meeting at", "week") means the number is not that metric's value. A metric whose value is a bare
// number does not take "at", which before a bare number is mostly a clock time (a meeting with HR at ten).
// A trend ("dropped to", "went from") carries the value too, except after a word ordinary life shares ("HR jumped to 30
// candidates").
const STEADY_WORDS = String.raw`is|was|were|are|of|about|around|roughly|approx(?:imately)?|averag(?:e|es|ed|ing)|avg|only|just|under|over|below|above|nearly|almost|hit|reads?|reading|down\s+to|up\s+to`;
const READING_WORDS = String.raw`${STEADY_WORDS}|now|(?:rose|fell|dropped|dipped|slipped|climbed|jumped|increased|decreased|declined|went\s+(?:up|down|from))(?:\s+(?:to|from|by))?`;
// An arrow ties a metric to its value as a trend word does: "HRV →", "HRV ↓" before the number. Words ordinary life shares
// (an HR arrow before a head count) take no arrow: their gap is the plain one.
const plainGapOf = (words: string): string => String.raw`(?:\s*(?:[:=~]|\b(?:${words})\b))*\s*`;
const gapOf = (words: string): string => String.raw`(?:\s*(?:[:=~→↓↑]|->|\b(?:${words})\b))*\s*`;
const READING_GAP = gapOf(String.raw`${READING_WORDS}|at`);
const BARE_GAP = gapOf(READING_WORDS);
// A gap that also takes some words of its own is one gap with more words, not a gap inside a repeat: a repeat around a gap
// that can match nothing and ends in `\s*` splits a run of blanks between its turns every way there is.
const SLEEP_GAP = gapOf(String.raw`${READING_WORDS}|at|for|a|an|less\s+than|more\s+than`);
const WRIST_GAP = gapOf(String.raw`${READING_WORDS}|at|up|down|rose|fell|dropped|climbed|by`);
const STEADY_GAP = plainGapOf(STEADY_WORDS);
const SEPARATOR_GAP = String.raw`(?:\s*[:=~])*\s*`;
const READING_NUMBER = String.raw`\d+(?:[.,]\d+)?`;
// The owner eating or logging, as a relayed food reading says it. Someone else's meal is not the owner's reading.
const OWNER_ATE = String.raw`\b(?:you|i)(?:'ve|\s+have)?\s+(?:ate|eaten|had|logged|consumed)\b`;
// A bare two- or three-digit value that is not a clock time ("10:30", "7am", "10h30") or the first group of a phone number.
const BARE_VALUE = String.raw`\d{2,3}(?:[.,]\d+)?\b(?!\s*(?::\d|[ap]\.?m\b|o'?clock\b|h\d|\d|[-–]\s*\d))`;
// A weight that follows a bag or a parcel is the luggage's.
const CARRIED = String.raw`(?:bags?|baggage|luggage|suitcases?|parcel|package|box|cargo|carry-on)`;
const NOT_CARRIED = String.raw`(?<!\b${CARRIED}\s+)`;
// A labelled value ends its item: the end of the text or of its line, a separator or closing mark, or a word that says it is
// a reading ("58 bpm resting").
const LABEL_END = String.raw`(?=\s*(?:$|[\n,;.)!?:]|(?:resting|asleep|average|avg)\b))`;
// A day named as a label, the way a reply lists what the owner's apps recorded for it.
const DAY_LABEL = String.raw`\b(?:yesterday|today|tonight|last\s+night|this\s+morning|(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?)\s*:\s*`;
const reading = (source: string): RegExp => new RegExp(source, 'i');
// REM the sleep stage is written in capitals; lowercase "rem" is usually "remaining".
const casedReading = (source: string): RegExp => new RegExp(source);
// HRV with the method get_health labels it by, or the method alone; daytime HRV may be named for the day it spans.
const HRV = String.raw`(?:(?:hrv|heart\s+rate\s+variability)\b(?:\s*(?:\(\s*)?(?:rmssd|sdnn)\b(?:\s*\))?)?(?:\s+(?:through|during|across)\s+the\s+day\b)?|(?:rmssd|sdnn)\b)`;
const DURATION = String.raw`(?:h|hrs?|hours?|m|mins?|minutes?)\b`;
// The minute signals get_health returns beside sleep.
const MINUTE_SIGNAL = String.raw`(?:movement|daylight|workouts?|mindfulness)`;
// Hours and minutes together ("1h 35m"), the way a sleep stage is relayed; ordinary plans rarely take that shape.
const STAGE_HOURS = String.raw`\d{1,2}\s*h(?:rs?|ours?)?\s*`;
const STAGE_MINUTES = String.raw`\d{1,2}\s*m(?:ins?|inutes?)?\b`;
const STAGE_DURATION = `${STAGE_HOURS}${STAGE_MINUTES}`;
const AT_NIGHT = String.raw`(?:overnight|at\s+night|last\s+night|(?:in|during)\s+the\s+night|during\s+sleep)`;
// Lab results as a report or a clinic mail sets them out: the analyte, then its value with a unit, a reference range or a
// high or low flag. A dose is not a result ("Vitamin D 1000 IU", "60k weekly"), nor is a date, a year, a clock time or a count
// after the name.
const LAB_GAP = gapOf(String.raw`${READING_WORDS}|results?|levels?|values?`);
// A gap with a separator or a reading word in it ("TSH: 4", "ferritin is 15"), as against blanks alone ("TSH 14 Nov").
const LAB_SAID = String.raw`(?:\s*(?:[:=~]|\b(?:${READING_WORDS}|results?|levels?|values?)\b))+\s*`;
const MONTH = String.raw`(?:jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*`;
const NOT_A_RESULT = String.raw`(?:iu|i\.u\.|mcg|µg|ug|mg|k|capsules?|tablets?|tabs?|units?|drops?|sachets?|bottles?|minutes?|mins?|hours?|weeks?|days?|daily|weekly|monthly|once|twice|a\s+(?:day|week|month)|${MONTH})\b`;
const LAB_VALUE = String.raw`(?:[<>≤≥]\s*)?(?!(?:19|20)\d\d(?![\d.,]))\d{1,4}(?:[.,]\d+)?(?![\d\/]|[.,]\d|\s*(?::\d|[ap]\.?m\b|o'?clock\b|h\d|${NOT_A_RESULT}))`;
const LAB_DECIMAL = String.raw`(?:[<>≤≥]\s*)?\d{1,4}[.,]\d+(?![\d\/]|[.,]\d|\s*(?::\d|[ap]\.?m\b|o'?clock\b|h\d|${NOT_A_RESULT}))`;
// The units only a lab result uses: thyroid hormone, vitamin D, PSA, ferritin, haemoglobin. mL/min is also a pump or a drip
// rate, so it counts only after an analyte's name.
const LAB_UNIT_ALONE = String.raw`(?:[mµμu]\s*iu\s*\/\s*m?l|ng\s*\/\s*ml|[nµμup]mol\s*\/\s*l|[µμu]g\s*\/\s*l|g\s*\/\s*dl)`;
const LAB_UNIT = String.raw`(?:${LAB_UNIT_ALONE}|ml\s*\/\s*min(?:\s*\/\s*1[.,]73\s*m?(?:2|²)?)?)`;
// A bare H or L is a flag only in brackets or after a decimal value ("Hb 9.8 L"); after a whole number it is as likely litres
// or hours ("Hb 2 L of water"). A flag word never starts a compound ("high-priority").
const LAB_RANGE = String.raw`(?:${LAB_UNIT}|g\s*\/\s*l|\(\s*(?:[<>]\s*)?\d|\(\s*(?:[HL]|high|low)\s*\)|\b(?:high|low)(?![\w-]))`;
const LAB_FLAG = String.raw`\s*\b[HL](?![\w-])`;
// One blank run, then a unit, a reference range or a flag; a second optional blank run beside it scanned blanks quadratically.
const LAB_MARK = String.raw`\s*${LAB_RANGE}`;
// A whole number after blanks alone counts only where a line, a table cell or the text ends, or a mark follows: a sentence
// that ends on one ("Take Vitamin D 3.", "Hgb 3.") is a dose or a list as often as a result.
const LAB_ENDS = String.raw`(?=[^\S\n]*(?:\||\n|$))`;
const QUALIFIER = String.raw`(?:\s*\([\w\s-]{1,24}\)|\s*,\s*(?:serum|plasma|blood|total|free)\b)?`;
const LAB_NAME = String.raw`(?:tsh|thyroid[\s-]+stimulating[\s-]+hormone|25[\s-]*(?:\(\s*oh\s*\)|oh|hydroxy)[\s-]*(?:vitamin|vit\.?)\s*d[23]?|ha?emoglobin|hgb|egfr|(?:serum\s+)?creatinine|ferritin)`;
// Plain vitamin D is bought, taken and dosed far more often than it is measured, and "D 2" or "D 3" is its form: it counts
// only with a lab unit or a reference range ("(30-100)", "(<20)"), or after a lab qualifier ("Vitamin D (25-OH) 18").
const VITAMIN_D = String.raw`(?:vitamin|vit\.?)\s*d(?:\s*[23](?![\d.,]))?`;
const RANGE_SHAPE = String.raw`\(\s*(?:[<>≤≥]\s*\d+(?:[.,]\d+)?|\d+(?:[.,]\d+)?\s*[-–]\s*\d+(?:[.,]\d+)?)\s*\)`;
const D_QUALIFIER = String.raw`\(\s*(?:25[\s-]*(?:\(\s*oh\s*\)|oh|hydroxy)|hydroxy|total|serum)\s*\)`;
// "PSA" is also an announcement and "Hb" a pencil, so these count only with a unit, a range, a flag or a level.
const SHARED_LAB_NAME = String.raw`(?:(?:total\s+|free\s+)?psa|hb)`;
const LAB_READINGS: readonly RegExp[] = [
  reading(String.raw`\b${READING_NUMBER}\s*${LAB_UNIT_ALONE}`),
  reading(String.raw`\b${LAB_NAME}\b${QUALIFIER}${LAB_SAID}${LAB_VALUE}`),
  reading(String.raw`\b${LAB_NAME}\b${QUALIFIER}\s*${LAB_DECIMAL}`),
  reading(String.raw`\b${LAB_NAME}\b${QUALIFIER}\s*${LAB_VALUE}(?:${LAB_MARK}|${LAB_ENDS})`),
  reading(String.raw`\b${VITAMIN_D}\b${LAB_GAP}${LAB_VALUE}\s*(?:${LAB_UNIT}|${RANGE_SHAPE})`),
  reading(String.raw`\b${VITAMIN_D}\s*${D_QUALIFIER}\s*${LAB_VALUE}(?:${LAB_MARK}|${LAB_ENDS})`),
  reading(String.raw`\b${SHARED_LAB_NAME}\b${QUALIFIER}${LAB_GAP}${LAB_VALUE}${LAB_MARK}`),
  casedReading(String.raw`\b(?:(?:[Tt]otal\s+|[Ff]ree\s+)?(?:PSA|psa|Psa)|H[Bb]|hb)\b${QUALIFIER}${LAB_GAP}${LAB_DECIMAL}${LAB_FLAG}`),
  reading(String.raw`\b${SHARED_LAB_NAME}\s+(?:levels?|results?)\b${LAB_GAP}${LAB_VALUE}`),
  // A trend whose last value carries the unit ("Hb 10.9 → 11.4 g/dL") is the reading from its first value.
  reading(String.raw`\b${SHARED_LAB_NAME}\b${QUALIFIER}${LAB_GAP}${LAB_DECIMAL}(?=\s*(?:→|->|=>|\bto\b)\s*\d+(?:[.,]\d+)?\s*${LAB_UNIT_ALONE})`),
];
// Readings in an owner's own words: a metric tied to its number through a reading gap, or a number carrying a unit only a
// health measurement uses. Words a metric shares with ordinary life (form, load, recovery, steps, pulse, hr, temperature)
// count only with a score, a unit or a plausible value, so "Form 16", "Laundry load at 6" or a meeting with HR at a
// clock time are not readings.
const OWNER_HEALTH_READINGS: readonly RegExp[] = [
  reading(String.raw`\b${READING_NUMBER}\s*(?:bpm|beats\s+per\s+minute)\b`),
  reading(String.raw`\b${READING_NUMBER}\s*mm\s*hg\b`),
  reading(String.raw`\b${READING_NUMBER}\s*(?:mg\s*\/\s*dl|mmol\s*\/\s*l)\b`),
  reading(String.raw`\b(?:resting\s+(?:hr|heart\s+rate|pulse)|heart\s+rate|rhr)\b${BARE_GAP}${BARE_VALUE}`),
  reading(String.raw`\b${HRV}${BARE_GAP}${BARE_VALUE}`),
  reading(String.raw`\b${HRV}${READING_GAP}${READING_NUMBER}\s*ms\b`),
  reading(String.raw`\b${READING_NUMBER}\s*ms\s+(?:of\s+)?${HRV}(?![\w-])`),
  // Apple names VO2 max "Cardio Fitness", which is also a class with a length.
  reading(String.raw`\b(?:vo2\s*max|cardio\s+fitness)\b${BARE_GAP}${BARE_VALUE}(?!\s*${DURATION})`),
  reading(String.raw`\b${READING_NUMBER}\s*ml\s*\/\s*kg\s*\/\s*min\b`),
  reading(String.raw`\b(?:spo2|sp\s*o2|o2\s+sat(?:uration)?|oxygen\s+(?:saturation|level|sat)|blood\s+oxygen)\b${BARE_GAP}${BARE_VALUE}`),
  // A systolic of 60 to 249 over a diastolic of 30 to 149, so a date ("12/10") or "24/7" is not a pressure.
  reading(String.raw`\b(?:bp|blood\s+pressure)\b${READING_GAP}(?:[6-9]\d|1\d\d|2[0-4]\d)\s*(?:\/|over)\s*(?:[3-9]\d|1[0-4]\d)\b`),
  reading(String.raw`\b(?:blood\s+pressure|systolic|diastolic)\b${BARE_GAP}${BARE_VALUE}`),
  // A body weight has two or three digits, so a laptop's 1.4 kg is not one.
  reading(String.raw`${NOT_CARRIED}\b(?:weigh(?:s|ed|ing)?|weight|body\s+weight)\b${READING_GAP}\d{2,3}(?:[.,]\d+)?\s*(?:kg|kgs|kilos?|kilograms?|lbs?|pounds?|st|stone)\b(?!\s+${CARRIED}\b)`),
  reading(String.raw`${NOT_CARRIED}\b(?:body\s+)?weight\s*[:=]\s*${BARE_VALUE}`),
  // Body composition as get_health gives it: body mass and lean mass in kilograms, body fat as a percentage.
  reading(String.raw`\b(?:body|lean(?:\s+body)?)\s+mass\b${READING_GAP}\d{2,3}(?:[.,]\d+)?\b(?!\s*(?::\d|[ap]\.?m\b))`),
  reading(String.raw`\bbody\s+fat(?:\s+(?:percentage|percent))?\b${READING_GAP}\d{1,2}(?:[.,]\d+)?(?:\s*(?:%|percent\b))?|\b\d{1,2}(?:[.,]\d+)?\s*(?:%|percent)\s+body\s+fat\b`),
  // Stand hours count only as the Watch's measure, never a stretch of standing ("stood in line for 2 hours").
  reading(String.raw`\bstand\s+hours?\b${BARE_GAP}\d{1,2}\b|\b\d{1,2}\s+stand\s+hours?\b|\bstood\s+in\s+\d{1,2}\s+of\s+(?:the\s+)?\d{1,2}\s+hours\b`),
  // Minutes in a heart-rate zone, as a workout session lists them; a zone that is a room or an area carries no duration.
  reading(String.raw`\b${READING_NUMBER}\s*${DURATION}\s+in\s+(?:(?:hr|heart[\s-]+rate)\s+)?zone\s*[1-5]\b|\b(?:(?:hr|heart[\s-]+rate)\s+)?zone\s*[1-5]\s*[:=]\s*${READING_NUMBER}\s*${DURATION}`),
  reading(String.raw`\b(?:slept|sleeps?|sleeping|asleep|(?:deep|rem|light|core)\s+sleep|sleep\s+duration)\b${SLEEP_GAP}(?:${STAGE_DURATION}|${READING_NUMBER}\s*${DURATION})`),
  reading(String.raw`\b(?:slept|sleeps?|sleeping|asleep|(?:deep|rem|light|core)\s+sleep|sleep\s+duration)\b${SEPARATOR_GAP}\d{1,2}h[0-5]\d\b`),
  reading(String.raw`\b${READING_NUMBER}\s*${DURATION}\s+(?:of\s+)?(?:(?:deep|rem|light|core)\s+)?(?:sleep|asleep)\b`),
  // A bare stage word is ordinary ("rem: 5 min left", "Deep: 2h 30m focus block"), so deep, core and light count only beside
  // a sleep word, and REM only in capitals.
  casedReading(String.raw`\bREM\b(?:\s*[:=]\s*|\s+(?:was|were|is|of|averaged|about|around)\s+|\s+)(?:${STAGE_DURATION}|${READING_NUMBER}\s*${DURATION})`),
  casedReading(String.raw`\b(?:${STAGE_DURATION}|${READING_NUMBER}\s*${DURATION})\s+(?:of\s+)?REM\b`),
  casedReading(String.raw`\bREM\b${BARE_GAP}\d{1,2}(?:[.,]\d+)?\s*%`),
  reading(String.raw`\b(?:deep|core|light)\s+sleep\b${BARE_GAP}\d{1,2}(?:[.,]\d+)?\s*%`),
  reading(String.raw`\b(?:sleep|slept|asleep)\b[^.;\n]{0,60}?\b(?:deep|core|light)\b${READING_GAP}${STAGE_DURATION}`),
  reading(String.raw`\b(?:deep|core|light)\b${READING_GAP}${STAGE_DURATION}(?=[^.;\n]{0,60}\b(?:sleep|slept|asleep)\b)`),
  // Time awake counts only as part of the night, so "awake 20 minutes before the call" or "50% awake" is not a reading.
  reading(String.raw`\b(?:time\s+awake|awake\s+time)\b${READING_GAP}${READING_NUMBER}\s*${DURATION}(?!\s+(?:before|after|until|till|to|for)\b)`),
  reading(String.raw`\bawake\b(?:\s+for)?${READING_GAP}${READING_NUMBER}\s*${DURATION}\s+${AT_NIGHT}|\b${READING_NUMBER}\s*${DURATION}\s+awake\s+${AT_NIGHT}`),
  reading(String.raw`\b\d{1,2}(?:[.,]\d+)?\s*%\s+(?:awake\s+time|time\s+awake|awake\s+${AT_NIGHT})\b`),
  // get_health gives sleep efficiency as a ratio; it is relayed as that or as a percentage.
  reading(String.raw`\bsleep\s+efficiency\b${BARE_GAP}(?:0?[.,]\d+|\d{2,3}(?:[.,]\d+)?\s*(?:%|percent\b)|${BARE_VALUE})|\b\d{2,3}(?:[.,]\d+)?\s*(?:%|percent)\s+sleep\s+efficiency\b`),
  reading(String.raw`\bslept\b${READING_GAP}\d{2,3}(?:[.,]\d+)?\s*(?:%|percent)\s+efficiency\b`),
  // get_health gives the midpoint as a minute of the day; it is relayed as that or as a clock time.
  reading(String.raw`\bsleep\s+mid-?point\b${READING_GAP}(?:\d{1,2}[:.]\d{2}|\d{1,4})\b`),
  // Needs a unit or a minutes metric, and "of" before the signal, so a booked "45 minute workout" is a plan, not a reading.
  reading(String.raw`\b${MINUTE_SIGNAL}(?:\s+(?:time|duration))?\b${READING_GAP}${READING_NUMBER}\s*${DURATION}`),
  reading(String.raw`\b${READING_NUMBER}\s*${DURATION}\s+of\s+${MINUTE_SIGNAL}\b`),
  reading(String.raw`\b${READING_NUMBER}\s*${DURATION}\s+mindfulness\b(?!\s+(?:breaks?|sessions?|class(?:es)?)\b)`),
  reading(String.raw`\b(?:${READING_NUMBER}\s+(?:movement|daylight|workout|mindful)\s+(?:minutes|mins)\b|(?:movement|daylight|workout|mindful)\s+(?:minutes|mins)\b${BARE_GAP}${READING_NUMBER}\b)`),
  reading(String.raw`\b(?:\d{1,3}(?:,\d{3})+|\d{4,}|${READING_NUMBER}\s*k)\s*steps\b`),
  // A plain "temperature" is as often the weather or an oven, so only a fever or a body temperature, or a value in the
  // range a body has, is a reading.
  reading(String.raw`\b(?:fever|body\s+temp(?:erature)?)\b${READING_GAP}${READING_NUMBER}\s*(?:°\s*[cf]?|degrees?|[cf]\b|celsius|fahrenheit)`),
  reading(String.raw`\b(?:3[5-9]|4[0-2])[.,]\d\s*(?:°\s*)?c\b|\b(?:9[5-9]|10[0-8])[.,]\d\s*(?:°\s*)?f\b`),
  reading(String.raw`\b(?:glucose|blood\s+sugar|fasting\s+sugar|a1c|hba1c|cholesterol|ldl|hdl|triglycerides?)\b${BARE_GAP}\d+(?:[.,]\d+)?\b(?!\s*(?::\d|[ap]\.?m\b))`),
  reading(String.raw`\b(?:respiratory|breathing|resp\.?|respiration)\s+rate\b${BARE_GAP}${BARE_VALUE}`),
  reading(String.raw`\brespiration\b${BARE_GAP}${READING_NUMBER}\s*(?:\/\s*min(?:ute)?\b|breaths?\b)`),
  reading(String.raw`\b${READING_NUMBER}\s*(?:breaths?\s*(?:per|a|\/)\s*min(?:ute)?|brpm)\b`),
  reading(String.raw`\bbreathing\b${BARE_GAP}${READING_NUMBER}\s*(?:per|a|\/)\s*min(?:ute)?\b`),
  // A wrist temperature is read as a value or as its change from the owner's baseline, so a signed small number counts.
  reading(String.raw`\bwrist\s+temp(?:erature)?\b(?:\s+(?:deviation|delta|change))?${WRIST_GAP}[+\-−]?${READING_NUMBER}\b`),
  reading(String.raw`(?<![\w.])[+\-−]?${READING_NUMBER}\s*(?:°(?:\s*[cf]\b)?|degrees?|[cf]\b)\s+(?:(?:above|below)\s+baseline\s+)?(?:on\s+)?wrist\s+temp(?:erature)?\b`),
  // Recovery a minute after exercise can be a single digit, and HRR is its usual short form.
  reading(String.raw`\b(?:hrr|(?:hr|heart[\s-]+rate)\s+recovery)\b${BARE_GAP}\d{1,3}(?:[.,]\d+)?\b(?!\s*(?::\d|[ap]\.?m\b|o'?clock\b|h\d|\d|[-–]\s*\d))`),
  reading(String.raw`\b(?:calories\s+burned|calorie\s+burn|active\s+(?:energy|kcal|cal(?:ories)?))\b${BARE_GAP}\d`),
  reading(String.raw`\b${READING_NUMBER}\s*(?:active\s+(?:kcal|cal(?:ories)?)|(?:kcal|cal(?:ories)?)\s+active)\b`),
  // Apple's Move ring counts active energy.
  reading(String.raw`\bmove\b${BARE_GAP}${READING_NUMBER}\s*(?:kcal|cal(?:ories)?)\b`),
  reading(String.raw`\bburn(?:ed|t)?\b${READING_GAP}${READING_NUMBER}\s*(?:kcal|cal|calories)\b`),
  reading(String.raw`\b${READING_NUMBER}\s*(?:kcal|cal|calories)\s+(?:of\s+active\s+energy\b(?!\s+drinks?\b)|burned\b(?!\s+off\b))`),
  // Food the owner's app logged: energy eaten, and protein, carbs or fat in grams, said of the owner (you, your, intake, logged)
  // or of a day. Grams on a label, in a recipe or in someone else's meal are not a reading.
  reading(String.raw`\b(?:food[\s_]+energy|(?:calorie|energy)\s+intake)\b${BARE_GAP}(?:\d{1,2},\d{3}|\d{2,5})\b(?!\s*(?::\d|[ap]\.?m\b|o'?clock\b))`),
  reading(String.raw`(?:\b(?:food[\s_]+energy|(?:calorie|energy)\s+intake|intake)\b|${OWNER_ATE}|\byour\s+(?:breakfast|lunch|dinner|snacks?|meals?)\b|\bfood\s+(?:app|log|diary)\s+(?:had|has|logged|shows?|says?)\b)${READING_GAP}${READING_NUMBER}\s*(?:kcal|cal(?:ories)?)\b`),
  reading(String.raw`\b${READING_NUMBER}\s*(?:kcal|cal(?:ories)?)\s+(?:eaten|consumed|logged|of\s+food)\b`),
  reading(String.raw`(?:\b(?:protein|carbs?|carbohydrates?|fat)\s+intake\b|\byour\s+(?:protein|carbs?|carbohydrates?|fat)\b)${READING_GAP}${READING_NUMBER}\s*(?:g|grams?)\b`),
  reading(String.raw`${OWNER_ATE}${READING_GAP}${READING_NUMBER}\s*(?:g|grams?)\s+(?:of\s+)?(?:protein|carbs?|carbohydrates?|fat)\b`),
  reading(String.raw`\b(?:protein|carbs?|carbohydrates?|fat)\b${READING_GAP}${READING_NUMBER}\s*(?:g|grams?)\s+(?:today|yesterday|so\s+far|logged|eaten)\b|\b${READING_NUMBER}\s*(?:g|grams?)\s+(?:of\s+)?(?:protein|carbs?|carbohydrates?|fat)\s+(?:today|yesterday|so\s+far|logged|eaten|a\s+day|per\s+day|daily)\b`),
  // A reply's label shapes: a day with a colon ("Yesterday: 72 kg", "Mon: 1,022 kcal, 61 g protein"), or a macro's own label
  // ("Protein: 61 g"). The value must end the item, so a label that measures something else ("5 kg laundry", "500 ms latency",
  // "100 kcal per bar", "10 g butter") is not the owner's reading.
  reading(String.raw`${DAY_LABEL}${READING_NUMBER}\s*(?:kcal|cal(?:ories)?|kgs?|lbs?|bpm|ms)\b${LABEL_END}`),
  reading(String.raw`${DAY_LABEL}(?:[^\n:]{0,40}?,\s*)?${READING_NUMBER}\s*(?:g|grams?)\s+(?:of\s+)?(?:protein|carbs?|carbohydrates?|fat)\b${LABEL_END}`),
  reading(String.raw`${DAY_LABEL}${READING_NUMBER}\s*%\s*(?:spo2|sp\s*o2|oxygen|blood\s+oxygen)\b`),
  reading(String.raw`\b(?:protein|carbs?|carbohydrates?|fat)\s*:\s*${READING_NUMBER}\s*(?:g|grams?)\b${LABEL_END}`),
  reading(String.raw`\bcrs\b${BARE_GAP}\d`),
  reading(String.raw`\b(?:form|recovery|load|strain|readiness|sleep|hrv)\s+score\b${BARE_GAP}\d`),
  ...LAB_READINGS,
];
// Matched with only emphasis blanked. A word ordinary life shares (hr, pulse, steps, recovery), with no unit, names a
// reading only when tied to its number as plain text would tie it: bold around "Steps:" keeps the tie, a table cell border
// or a dash between word and number breaks it. A table row is read by its cells: the name's own cell, then its value with a
// unit a cell or three along.
const PLAIN_READINGS: readonly RegExp[] = [
  // "1 hr 30" is an hour, and "HR of 12 people" a team.
  reading(String.raw`(?<!\d\s?)\b(?:hr|pulse)\b${STEADY_GAP}${BARE_VALUE}(?!\s*(?:people|staff|employees|members|%))`),
  reading(String.raw`\bsteps\b${READING_GAP}(?:\d{1,3}(?:,\d{3})+|\d{4,})\b`),
  reading(String.raw`\b(?:recovery|readiness|strain)\b${READING_GAP}${READING_NUMBER}\s*%`),
  new RegExp(String.raw`^[ \t]*\|\s*(?:${HRV}|resting\s+(?:hr|heart\s+rate)|(?:walking\s+)?heart\s+rate|sp\s*o[2₂]|blood\s+oxygen|respiratory\s+rate|vo[2₂]\s*max)\s*\|(?:[^|\n]{0,24}\|){1,3}\s*${READING_NUMBER}\s*(?:ms\b|bpm\b|%|breaths?\b)`, 'im'),
];

// The contracts' sensor shapes take a key and a number on any separator, which in prose catches "Next steps: 1" or
// "Motion 2". Here a match counts only as a serialized field: a quoted key, an `=`, or a snake or camel key
// (a quoted `"steps"`, `heartRate=`, `hrv_ms:`); prose readings are OWNER_HEALTH_READINGS' job.
const SERIALIZED_FIELD = /["'=_]|[a-z][A-Z]/;
const everyMatch = (pattern: RegExp, text: string): string[] => [...text.matchAll(new RegExp(pattern.source, `${pattern.flags.replaceAll('g', '')}g`))].map(([match]) => match);
// A reply or a summary sets a reading out as "**HRV:** 42", "| HRV | 42 | 45 |", "`HRV` - 42" or "SpO₂ 96%". The prose
// readings are matched with that markup replaced one character for one (a cell border by a colon, a subscript two by a
// two), so a match's offsets still index the original text.
const EMPHASIS = String.raw`[*\x60]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])`;
const MARKUP = new RegExp(String.raw`${EMPHASIS}|[|\u2013\u2014\u2082]|(?<= )-(?= )`, 'gu');
const unmarked = (text: string): string => text.replace(MARKUP, (mark) => (mark === '|' ? ':' : mark === '\u2082' ? '2' : ' '));
const unemphasised = (text: string): string => text.replace(new RegExp(EMPHASIS, 'gu'), ' ');
// A trend's second value ("from 48 to 35", "48 → 35") belongs to the reading.
// Every further value is the reading's too, each with its unit: a trend's next step after an arrow or "down to", a value
// restated after ", now", the next in a list, or the next cells of a table row, whose borders the prose view reads as colons.
// A clock time ("10:30") is never one. After a bare comma a value is the reading's only with a unit, or as one of a list that
// goes on or ends there ("HRV 42, 45, 48"): "HR 61, 2 meetings moved" counts the meetings.
const TREND_UNIT = String.raw`\s*(?:ms|bpm|%|kg|lbs?|hrs?|hours?|h|mins?|minutes?|m)\b`;
const TREND_VALUE = String.raw`[+\-−]?\d+(?:[.,]\d+)?(?![\d:])`;
const TREND_STEP = String.raw`\s*(?:(?:down\s+|up\s+)?to|→|->|=>|↓|↑|⬇|⬆|↘|↗|,\s*now|:)\s*${TREND_VALUE}(?:${TREND_UNIT})?`;
const LIST_STEP = String.raw`\s*,\s*${TREND_VALUE}(?:${TREND_UNIT}|(?=[^\S\n]*(?:,|\band\b|[.;!?)]|\n|$)))`;
const TREND_TAIL = String.raw`(?:${TREND_STEP}|${LIST_STEP})+`;
type Found = Readonly<{ index: number; text: string }>;
const found = (pattern: RegExp, source: string): Found[] => {
  const tail = new RegExp(TREND_TAIL, 'iy');
  return [...source.matchAll(new RegExp(pattern.source, `${pattern.flags.replaceAll('g', '')}g`))].map((match) => {
    tail.lastIndex = match.index + match[0].length;
    return { index: match.index, text: match[0] + (tail.exec(source)?.[0] ?? '') };
  });
};
const proseReadings = (text: string): Found[] => {
  const view = unmarked(text);
  const plain = unemphasised(text);
  return [...OWNER_HEALTH_READINGS.flatMap((pattern) => found(pattern, view)), ...PLAIN_READINGS.flatMap((pattern) => found(pattern, plain))];
};
// Waldo's own scores with their number ("Recovery at 42", "your Form is 61"): derived health values, which a stored record never
// keeps. Only this persistence floor holds them; a reply to the owner may say them. The name opens a sentence or follows an
// owner's possessive, a word or separator ties it to the number (a bare "Form 16" is a class), and the number ends the reading,
// so "the form at 3pm" and "load 3 boxes" pass.
const SCORE_READINGS: readonly RegExp[] = [
  new RegExp(String.raw`(?:^|[\n.;!?]\s*|\b(?:your|my|his|her|their|the\s+owner'?s|waldo'?s|read)\s+)(?:form|recovery|load)\b(?:\s+score)?(?:\s*(?:[:=~→↓↑]|->|\b(?:${READING_WORDS}|at)\b))+\s*\d{1,3}(?![\d:.])(?=\s*(?:$|[,;.!?)]|[-–—]|\b(?:today|tonight|now|this|yesterday|so|and|but|after|before|since|which|on|out\s+of)\b|\/))`, 'i'),
];
// Each reading in text, as the words the floor matched, in ASCII digits whatever digits the text was written in.
const numericHealthReadings = (written: string): string[] => {
  const text = asciiDigits(written);
  return [
    ...proseReadings(text).map((reading) => reading.text),
    ...SCORE_READINGS.flatMap((pattern) => everyMatch(pattern, text)),
    ...RAW_SENSOR_PATTERNS.flatMap((pattern) => everyMatch(pattern, text)).filter((field) => SERIALIZED_FIELD.test(field)),
  ];
};

// The one numeric health floor for memory written from outside content and for stored summaries, where a match drops the
// write. What the owner says goes into memory without it. Precision wins over recall here: a false match loses an ordinary
// fact, so it is narrower than the egress scans, which may over-redact. It decides only whether text carries a reading,
// never whether text is about health; that is the model's judgment. Fresh regexes per call, so a shared `g` pattern never
// carries lastIndex from one call into the next.
export const numericHealthIn = (text: string): boolean => numericHealthReadings(text).length > 0;

// The same floor over a stored value. Its JSON alone is not enough: inside JSON a quote or a tab before a reading is an
// escape (\" or \t) the floor does not see past, so every string the value holds is also read as it was written.
const stringsIn = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(stringsIn)
    : value !== null && typeof value === 'object' ? Object.entries(value).flatMap(([key, inner]) => [key, ...stringsIn(inner)]) : [];
export const numericHealthInValue = (value: unknown): boolean => numericHealthIn(JSON.stringify(value) ?? '') || stringsIn(value).some(numericHealthIn);
// The same for JSON text (a tool call's arguments, a tool's output): parsed, its strings are read as written; text that is
// not JSON is read as it is.
export const numericHealthInJsonText = (text: string): boolean => {
  if (numericHealthIn(text)) return true;
  try { return stringsIn(JSON.parse(text)).some(numericHealthIn); } catch { return false; }
};

// Whether text carries a reading with a number not in `owner`, the owner's words that vouch for it: a reading that came
// from shared content, Waldo's reply or a device. It keys on where a reading's numbers came from, never on its wording; a
// date beside a reading is not part of it. With no owner words, every reading is one. The caller keeps `owner` narrow (a
// claim's own quote, or the owner's own readings), since a number the owner typed about anything else vouches for nothing.
const NUMBER = /\d+(?:[.,]\d+)*/g;
export const readingBeyondOwner = (text: string, owner: string | undefined): boolean => {
  const said = new Set(owner === undefined ? [] : asciiDigits(owner).match(NUMBER) ?? []);
  return numericHealthReadings(text).some((reading) => (reading.match(NUMBER) ?? []).some((number) => !said.has(number)));
};

// fence: health readings kept out of long-term memory. Text with every reading the owner's words do not vouch for withheld
// as `marker`, the owner's own readings kept; null when the floor still finds one after that, so the caller keeps nothing.
export const withoutReadingsBeyondOwner = (text: string, owner: string | undefined, marker: string): string | null => {
  if (!readingBeyondOwner(text, owner)) return text;
  const said = new Set(owner === undefined ? [] : asciiDigits(owner).match(NUMBER) ?? []);
  const vouched = (reading: string) => (reading.match(NUMBER) ?? []).every((number) => said.has(number));
  const kept = redactNumericHealth(text, marker, vouched, true);
  return readingBeyondOwner(kept, owner) ? null : kept;
};

// The readings in the owner's words, as text: what vouches for a summary, which quotes no evidence of its own.
export const ownerReadings = (owner: string | undefined): string | undefined => owner === undefined ? undefined : numericHealthReadings(owner).join('\n');

// The same floor as a redaction, for text that leaves for a trace store: each reading becomes `marker`. A duration the floor
// matches by one half takes the other half too, so neither "slept 7h 22m" nor "7h 22m of sleep" leaves a half behind.
const ENDS_IN_HOURS = new RegExp(String.raw`\d\s*h(?:rs?|ours?)?$`, 'i');
const STARTS_IN_MINUTES = new RegExp(String.raw`^${STAGE_MINUTES}`, 'i');
const HOURS_BEFORE = new RegExp(String.raw`${STAGE_HOURS}$`, 'i');
// Text with a reading is returned in ASCII digits; text with none is returned as it was. `keep`, when given, leaves a reading
// it returns true for in place; `scores` also replaces the score readings the floor matches.
export const redactNumericHealth = (written: string, marker: string, keep?: (reading: string) => boolean, scores = false): string => {
  const text = asciiDigits(written);
  const spans: Array<[number, number]> = [];
  const minutesAfter = new RegExp(String.raw`\s*${STAGE_MINUTES}`, 'iy');
  const tail = (end: number): number => { minutesAfter.lastIndex = end; return minutesAfter.exec(text)?.[0].length ?? 0; };
  const head = (start: number): number => HOURS_BEFORE.exec(text.slice(Math.max(0, start - 16), start))?.[0].length ?? 0;
  const span = ({ index, text: matched }: Found) => {
    if (keep?.(matched)) return;
    const end = index + matched.length;
    spans.push([index - (STARTS_IN_MINUTES.test(matched) ? head(index) : 0), end + (ENDS_IN_HOURS.test(matched) ? tail(end) : 0)]);
  };
  proseReadings(text).forEach(span);
  for (const pattern of RAW_SENSOR_PATTERNS) found(pattern, text).filter((field) => SERIALIZED_FIELD.test(field.text)).forEach(span);
  if (scores) for (const pattern of SCORE_READINGS) found(pattern, text).forEach(span);
  if (spans.length === 0) return written;
  spans.sort((a, b) => a[0] - b[0]);
  let out = '', at = 0;
  for (const [start, end] of spans) {
    if (end <= at) continue;
    out += start >= at ? `${text.slice(at, start)}${marker}` : '';
    at = end;
  }
  return out + text.slice(at);
};

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+\/-]{16,}\b/i,
  // Starts at the beginning of a run of token characters and checks the rest of the token (two more segments) in one look
  // ahead, so a long run of "eyJ-eyJ-" is read once, not once for every "eyJ" in it.
  /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{8,}\b)[A-Za-z0-9_-]*?eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{8,}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bsb_secret_[A-Za-z0-9_-]{16,}\b/,
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret|password)\s*[:=]\s*["']?[A-Za-z0-9._~+\/-]{12,}["']?/i,
];
const SECRET_FIELD_KEY = /^(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|sb[_-]?secret|secret|password)$/i;

const ADDRESS_PATTERN = /\b\d{1,6}\s+[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,5}\s+(?:street|st|road|rd|avenue|ave|boulevard|blvd|lane|ln|drive|dr|court|ct|way)\b/gi;
const ATTENDEE_KEY = /^(?:attendee|attendees|attendee_name|participant|participants|participant_name|contact_name)$/i;
const ADDRESS_KEY = /^(?:address|street_address|mailing_address|home_address|ip|ip_address)$/i;
const PERSON_NAME = /^[\p{L}][\p{L}'-]+(?:\s+[\p{L}][\p{L}'-]+){1,3}$/u;
const BASE64_TOKEN = /(?<![A-Za-z0-9+\/_-])(?:(?:[A-Za-z0-9+\/_-]{4})*(?:[A-Za-z0-9+\/_-]{2}==|[A-Za-z0-9+\/_-]{3}=)|(?:[A-Za-z0-9+\/_-]{4})+(?:[A-Za-z0-9+\/_-]{2,3})?)(?![A-Za-z0-9+\/_=-])/g;
const PHONE_PATTERN = new RegExp(`${PHONE_OUTSIDE_US.source}|\\+?\\b(?:1?[\\s.-]?)?\\(?\\d{3}\\)?[\\s.-]?\\d{3}[\\s.-]?\\d{4}\\b`, 'g');
const JSON_ESCAPE = /\\u[0-9a-fA-F]{4}/;
const JSON_ESCAPES = /\\u[0-9a-fA-F]{4}/g;
const PERCENT_ESCAPE = /%[0-9a-fA-F]{2}/;
const PERCENT_RUNS = /(?:%[0-9a-fA-F]{2})+/g;

function deny(check: SanitiseCheck, reason: SanitiseFailureReason): SanitiseResult {
  return { ok: false, check, reason };
}

// 'decode:nesting:percent:3' or 'health': the diagnostic's enums and integer joined, nothing from the payload.
export const sanitiseDenialLabel = ({ stage, decode }: SanitiseDenialDiagnostic): string =>
  decode === undefined ? stage : `${stage}:${decode.cause}:${decode.kind}:${decode.depth}`;

// Every structural denial names the stage that produced it, so a trace says which check fired without any content.
function denyInvalid(diagnostic: SanitiseDenialDiagnostic): SanitiseResult {
  return { ok: false, check: 'size_cap', reason: 'invalid_payload', diagnostic };
}

function cloneRegex(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.replaceAll('g', ''));
}

// A card candidate is not a card when it sits inside an identifier: a uuid (8-4-4-4-12 hex), whose groups hold sixteen digits
// across its first three, or a long hex id (a run of 20 or more hex characters holding a letter, with or not with a 0x: a
// 24-character object id, a 32-character id, a 40-character SHA, a 0x hash). The identifiers are masked before the
// scan, so a real card next to one is still found, and the masked text keeps every index. A fifteen-digit candidate is an
// Amex only when its check digit holds, and a candidate whose groups are written two ways ("20261106-1234-5678", a build
// number) is a card only when its check digit holds, since a card is typed with one separator or none. Anything else
// card-shaped is a card, whatever surrounds it.
const UUID_SHAPE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const HEX_ID = /(?<![0-9a-z])(?:0x)?(?=[0-9a-f]*[a-f])[0-9a-f]{20,}(?![0-9a-z])/gi;

function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let at = 0; at < digits.length; at += 1) {
    let digit = Number(digits[digits.length - 1 - at]);
    if (at % 2 === 1) { digit *= 2; if (digit > 9) digit -= 9; }
    sum += digit;
  }
  return sum % 10 === 0;
}

// A hex run that holds a card number is not an id to leave unread: "deadbeef4111111111111111" redacts the card.
const holdsCardNumber = (hex: string): boolean => (hex.match(/\d{13,19}/g) ?? []).some(luhnValid);

// A card has one separator between its groups, or none; groups written two ways are not a card unless the check digit holds.
const separatedAlike = (candidate: string): boolean => {
  const separators = candidate.replace(/\d/g, '');
  return separators.length === 0 || (separators.length === 3 && new Set(separators).size === 1);
};

function cardMatches(text: string): RegExpMatchArray[] {
  const masked = text.replace(UUID_SHAPE, id => '#'.repeat(id.length))
    .replace(HEX_ID, id => (holdsCardNumber(id) ? id : '#'.repeat(id.length)));
  return [...masked.matchAll(new RegExp(PII_PATTERNS.cc.source, PII_PATTERNS.cc.flags))].filter(match => {
    const digits = match[0].replace(/\D/g, '');
    return luhnValid(digits) || (digits.length === 16 && separatedAlike(match[0]));
  });
}

// A card written in other digits (fullwidth on a Japanese receipt, Arabic-Indic) is found in its ASCII reading. Text with
// a card is returned in that reading; text with none is returned as it was.
function redactCards(text: string, counts: Map<RedactionKind, number>): string {
  const read = asciiDigits(text);
  const found = cardMatches(read);
  if (found.length === 0) return text;
  let output = '';
  let last = 0;
  for (const match of found) {
    const at = match.index!;
    output += read.slice(last, at) + '[REDACTED_CREDIT_CARD]';
    last = at + match[0].length;
  }
  increment(counts, 'credit_card', found.length);
  return output + read.slice(last);
}

// A phone-shaped number the words before it or the numbers beside it say is something else:
//  - a run of digits after a word that names a reference ("order", "PNR", "invoice #") is that reference;
//  - a run of ten digits that starts with 0 or 1 is neither a US number (no area code starts so) nor an Indian mobile, and is
//    most often a timestamp in seconds;
//  - two groups of five after a currency or an amount word ("₹75000 80000", "salary 75000 80000") are a range, and next to
//    a third group of five they are a list.
// Only the twenty-four characters before a match and the seven after it are read, so the check costs the same for any text.
const REFERENCE_BEFORE = /\b(?:order|ref|reference|id|invoice|inv|txn|transaction|pnr|booking|ticket|awb|tracking|utr|receipt|bill)\b\.?\s*(?:no\.?|number|#|:)?\s*#?\s*$/i;
const AMOUNT_BEFORE = /(?:[₹$€£]|\b(?:rs|inr|usd|salary|price|budget|cost|amount|rent|fees?|ctc|between|from)\b\.?:?)\s*$/i;
const FIVE_GROUP_BEFORE = /(?<!\d)\d{5}\s$/;
const FIVE_GROUP_AFTER = /^\s\d{5}(?!\d)/;
const CONTEXT_BEFORE = 24;
const notAPhone = (number: string, before: string, after: string): boolean => {
  const digits = number.replace(/^[\s.-]/, '');
  if (/^\d+$/.test(digits) && (REFERENCE_BEFORE.test(before) || (digits.length === 10 && /^[01]/.test(digits)))) return true;
  return /^0?[6-9]\d{4}\s\d{5}$/.test(digits) && (AMOUNT_BEFORE.test(before) || FIVE_GROUP_BEFORE.test(before) || FIVE_GROUP_AFTER.test(after));
};

function phoneMatches(text: string): RegExpMatchArray[] {
  return [...text.matchAll(new RegExp(PHONE_PATTERN.source, PHONE_PATTERN.flags))].filter((match) => {
    const end = match.index! + match[0].length;
    return !notAPhone(match[0], text.slice(Math.max(0, match.index! - CONTEXT_BEFORE), match.index), text.slice(end, end + 7));
  });
}

// A number written in other digits (fullwidth, Devanagari) is found in its ASCII reading. Text with a number is returned in that
// reading; text with none is returned as it was.
function redactPhones(text: string, counts: Map<RedactionKind, number>): string {
  const read = asciiDigits(text);
  const found = phoneMatches(read);
  if (found.length === 0) return text;
  let output = '';
  let last = 0;
  for (const match of found) {
    output += read.slice(last, match.index) + '[REDACTED_PHONE]';
    last = match.index! + match[0].length;
  }
  increment(counts, 'phone', found.length);
  return output + read.slice(last);
}

function matches(pattern: RegExp, text: string): boolean {
  return cloneRegex(pattern).test(text);
}

function compactKey(key: string): string {
  return key.replace(/[^a-z0-9]/gi, '').toLowerCase();
}

// Core build plan H-3, by the contracts health rule `reject_scored_on_external_read`: where external content is read
// into the owner's turn, form/recovery/load with a bare number ("Form 16", "load 3 trucks", "recovery 2 days") is
// ordinary text. A "score", a %, a health unit or a ratio after it makes it a reading again, and crs, the sensor
// families and structured readings are never spared. Persistence and egress destinations keep the whole floor.
const PLAIN_WORDS = PLAIN_WORD_DERIVED_SCORES.join('|');
const PLAIN_WORD_SPAN = new RegExp(String.raw`^["'\s]*(?:${PLAIN_WORDS})\b(?![\s_-]*score)(?:\s+[a-z]+){0,3}?[\s:=,"']*[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?["']?$`, 'i');
const READING_TAIL = /^["']?\s*(?:%|\/\s*\d|(?:percent|pct|ms|bpm|mmhg|kg|kgs|lbs?|kcal|cal|calories|score)\b)/i;
const PLAIN_WORD_KEY = new RegExp(String.raw`(^|[^a-z0-9])(?:${PLAIN_WORDS})(?![\s_-]*score)(?=[^a-z0-9]|$)`, 'gi');
const PLAIN_WORD_COMPACT = new RegExp(String.raw`^(?:${PLAIN_WORDS})$`, 'i');

function sparesPlainWords(input: Readonly<{ destination: SanitiseDestination; source_taint: SourceTaint }>): boolean {
  return input.source_taint === 'external' && HEALTH_DESTINATION_RULES[input.destination].derived_score === 'reject_scored_on_external_read';
}

function plainWordSpan(match: string, rest: string): boolean {
  return PLAIN_WORD_SPAN.test(match) && !READING_TAIL.test(rest);
}

// Whether text holds a match of pattern that is health in this scope: with plain words spared, a match that is only a
// plain word and a bare number does not count, and the scan moves on to the next match.
function healthMatchIn(pattern: RegExp, text: string, plainWords: boolean): boolean {
  if (!plainWords) return matches(pattern, text);
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  for (const match of text.matchAll(global)) {
    if (!plainWordSpan(match[0], text.slice(match.index + match[0].length))) return true;
  }
  return false;
}

function healthKeyIn(key: string, plainWords: boolean): boolean {
  return HEALTH_KEY.test(plainWords ? key.replace(PLAIN_WORD_KEY, '$1') : key);
}

function isNumeric(value: unknown): boolean {
  return (
    (typeof value === 'number' && Number.isFinite(value)) ||
    (typeof value === 'string' && NUMERIC_VALUE.test(asciiDigits(value)))
  );
}

type PreparationFailure = { reason: 'oversize' };

function prepareInput(raw: SanitiseInput): PreparedInput | PreparationFailure | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;

  const payload = (raw as { payload?: unknown }).payload;
  const seen = new WeakSet<object>();
  const pending: Array<{ value: unknown; depth: number }> = [{ value: payload, depth: 0 }];
  let nodes = 0;

  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || current.depth > MAX_PREFLIGHT_DEPTH) return undefined;
    nodes += 1;
    if (nodes > MAX_PREFLIGHT_NODES) return undefined;

    const value = current.value;
    if (value === null || typeof value === 'boolean') continue;
    if (typeof value === 'string') {
      if (value.length > MAX_PREFLIGHT_STRING_CHARS) return { reason: 'oversize' };
      continue;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return undefined;
      continue;
    }
    if (typeof value !== 'object' || seen.has(value)) return undefined;
    seen.add(value);

    if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index -= 1) {
        pending.push({ value: value[index], depth: current.depth + 1 });
      }
      continue;
    }
    if (Object.getPrototypeOf(value) !== Object.prototype) return undefined;
    if (Object.getOwnPropertySymbols(value).length > 0) return undefined;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (descriptor.get !== undefined || descriptor.set !== undefined) return undefined;
      if (key.length > MAX_PREFLIGHT_STRING_CHARS) return { reason: 'oversize' };
      pending.push({ value: descriptor.value, depth: current.depth + 1 });
    }
  }

  try {
    const parsed = sanitiseInputSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function decodeJsonEscapes(text: string): string | undefined {
  if (!JSON_ESCAPE.test(text)) return undefined;
  return text.replace(/\\u([0-9a-fA-F]{4})/g, (_match, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

// decodeURIComponent throws a URIError for bytes that are not UTF-8: that is its answer, "not a character".
function utf8FromEscapes(escapes: string): string | undefined {
  try {
    return decodeURIComponent(escapes);
  } catch {
    return undefined;
  }
}

// A run of %XX escapes decodes on its own. An escape that does not start a valid UTF-8 sequence of one to four bytes
// stays literal, so a cut-off or stray byte does not hide the characters encoded after it.
function decodePercentRun(run: string): string {
  const whole = utf8FromEscapes(run);
  if (whole !== undefined) return whole;
  let output = '';
  let at = 0;
  while (at < run.length) {
    let taken = 3;
    let character = run.slice(at, at + 3);
    for (let bytes = 1; bytes <= 4 && at + bytes * 3 <= run.length; bytes += 1) {
      const decoded = utf8FromEscapes(run.slice(at, at + bytes * 3));
      if (decoded !== undefined) {
        taken = bytes * 3;
        character = decoded;
        break;
      }
    }
    output += character;
    at += taken;
  }
  return output;
}

// Every escape run decodes where it sits. A "%" that is not an escape ("50% off"), or an escape that is not UTF-8
// ("20%DEALS"), is plain text: it neither turns decoding off for the rest of the string nor makes the string a pending
// decode layer (#152). Undefined when nothing decodes.
function decodePercent(text: string): string | undefined {
  if (!PERCENT_ESCAPE.test(text)) return undefined;
  let changed = false;
  const decoded = text.replace(PERCENT_RUNS, (run) => {
    const value = decodePercentRun(run);
    if (value !== run) changed = true;
    return value;
  });
  return changed ? decoded : undefined;
}

function printableUtf8FromBase64(token: string): string | undefined {
  if (
    !token.includes('=') &&
    (!/[A-Z]/.test(token) || !/[a-z]/.test(token))
  ) {
    return undefined;
  }
  const normalized = token.replaceAll('-', '+').replaceAll('_', '/');
  if (normalized.length % 4 === 1) return undefined;
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
  try {
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    if (decoded.length === 0 || /[^\x09\x0A\x0D\x20-\x7E\u00B0]/.test(decoded)) return undefined;
    return decoded;
  } catch {
    return undefined;
  }
}

function decodeBase64Tokens(text: string): string | undefined {
  let changed = false;
  const decoded = text.replace(BASE64_TOKEN, (token) => {
    const value = printableUtf8FromBase64(token);
    if (value === undefined) return token;
    changed = true;
    return value;
  });
  return changed ? decoded : undefined;
}

function canDecodeAgain(text: string): boolean {
  if (JSON_ESCAPE.test(text) || decodePercent(text) !== undefined) return true;
  BASE64_TOKEN.lastIndex = 0;
  for (const match of text.matchAll(BASE64_TOKEN)) {
    if (printableUtf8FromBase64(match[0]) !== undefined) return true;
  }
  return false;
}

function encodedSpans(text: string): EncodedSpan[] {
  const spans: EncodedSpan[] = [];
  for (const match of text.matchAll(JSON_ESCAPES)) {
    const decoded = String.fromCharCode(Number.parseInt(match[0].slice(2), 16));
    spans.push({ key: `json:${match[0]}`, start: match.index, end: match.index + match[0].length, decoded });
  }
  for (const match of text.matchAll(PERCENT_RUNS)) {
    const decoded = decodePercentRun(match[0]);
    if (decoded === match[0]) continue;
    spans.push({ key: `percent:${match[0]}`, start: match.index, end: match.index + match[0].length, decoded });
  }
  for (const match of text.matchAll(BASE64_TOKEN)) {
    const decoded = printableUtf8FromBase64(match[0]);
    if (decoded === undefined) continue;
    spans.push({ key: `base64:${match[0]}`, start: match.index, end: match.index + match[0].length, decoded });
  }
  return spans.sort((left, right) => left.start - right.start);
}

// Decodes every span the text carries at once: independent encodings side by side are one layer.
// Where two kinds claim overlapping characters the earlier span wins; the single-kind views keep
// the other reading.
function decodeLayer(node: DecodeNode): string {
  let output = '';
  let cursor = 0;
  for (const span of node.spans) {
    if (span.start < cursor) continue;
    output += node.text.slice(cursor, span.start) + span.decoded;
    cursor = span.end;
  }
  return output + node.text.slice(cursor);
}

function exposesNewSpan(child: EncodedSpan[], parent: EncodedSpan[]): boolean {
  const remaining = new Map<string, number>();
  for (const span of parent) remaining.set(span.key, (remaining.get(span.key) ?? 0) + 1);
  for (const span of child) {
    const count = remaining.get(span.key) ?? 0;
    if (count === 0) return true;
    remaining.set(span.key, count - 1);
  }
  return false;
}

function decodedViews(text: string): DecodeBundle {
  const views = [text];
  const known = new Set(views);
  // The budget bounds work; it is not the security boundary (MAX_DECODE_PASSES + canDecodeAgain is). It is the
  // algorithm's own maximum, so ordinary sibling encodings cannot use it up and deny a legitimate token beside them:
  // a fixed 4x of the text did exactly that to every day card (decode:budget:mixed:2). See MAX_DECODE_VIEWS.
  const maxDecodedChars = Math.max(text.length, 1) * MAX_DECODE_VIEWS;
  let frontier: DecodeNode[] = [{ text, spans: encodedSpans(text) }];
  let decodedChars = 0;

  // Depth is counted per lineage: a view sits one layer below the view it was decoded from.
  // The all-spans view goes deeper while anything stays decodable. A single-kind view goes
  // deeper only when its decode exposed a span its parent did not carry (a nested encoding,
  // or characters that joined a neighbour into a new token); its parent's sibling spans are
  // already decoded together in the all-spans view, so they are not counted as nesting.
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
    const next: DecodeNode[] = [];
    for (const node of frontier) {
      const generated = [
        { value: decodeLayer(node), allSpans: true, kind: 'mixed' },
        { value: decodeJsonEscapes(node.text), allSpans: false, kind: 'json' },
        { value: decodePercent(node.text), allSpans: false, kind: 'percent' },
        { value: decodeBase64Tokens(node.text), allSpans: false, kind: 'base64' },
      ] as const;
      for (const { value, allSpans, kind } of generated) {
        if (typeof value !== 'string' || value === node.text || known.has(value)) continue;
        decodedChars += value.length;
        if (value.length > maxDecodedChars || decodedChars > maxDecodedChars) {
          return { invalid: true, views, failure: { cause: 'budget', kind, depth: pass + 1 } };
        }
        known.add(value);
        views.push(value);
        const spans = encodedSpans(value);
        if (allSpans ? spans.length > 0 : exposesNewSpan(spans, node.spans)) next.push({ text: value, spans });
      }
    }
    frontier = next;
    if (frontier.length === 0) break;
  }

  const pending = frontier.find((node) => canDecodeAgain(node.text));
  if (pending !== undefined) {
    return { invalid: true, views, failure: { cause: 'nesting', kind: pendingKind(pending.text), depth: MAX_DECODE_PASSES + 1 } };
  }
  return { invalid: false, views };
}

// The encoding still decodable after the last pass, named in canDecodeAgain's order.
function pendingKind(text: string): SanitiseDecodeFailure['kind'] {
  if (JSON_ESCAPE.test(text)) return 'json';
  if (decodePercent(text) !== undefined) return 'percent';
  return 'base64';
}

function hasDecodedHealthIndicator(
  text: string,
  destination: SanitiseDestination,
  plainWords = false,
): boolean {
  const decoded = decodedViews(text);
  return decoded.views.some((view) => isHealthIndicatorText(view, plainWords));
}

function visitStrings(
  payload: JsonValue,
  destination: SanitiseDestination,
  visitor: (text: string, key: boolean) => boolean,
  skipEligibleHealthViews = false,
): { invalid?: SanitiseDenialDiagnostic; matched: boolean } {
  const pending: Array<{ value: JsonValue; key: boolean }> = [{ value: payload, key: false }];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) continue;
    const { value } = current;
    if (typeof value === 'string') {
      const decoded = decodedViews(value);
      if (decoded.invalid) return { invalid: { stage: 'decode', decode: decoded.failure }, matched: false };
      if (decoded.views.some((view) => visitor(view, current.key))) {
        return { matched: true };
      }
      continue;
    }
    if (typeof value !== 'object' || value === null) continue;
    if (
      skipEligibleHealthViews &&
      !Array.isArray(value) &&
      isEligibleHealthView(value, destination)
    ) {
      continue;
    }
    if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index -= 1) {
        pending.push({ value: value[index] as JsonValue, key: false });
      }
      continue;
    }
    for (const [key, item] of Object.entries(value)) {
      pending.push({ value: key, key: true });
      pending.push({ value: item, key: false });
    }
  }
  return { matched: false };
}

// What the canary and secret check finds in one string view: this session's canary first, then a secret pattern.
const canaryOrSecretIn = (text: string, canaries: readonly string[]): 'canary' | 'secret' | null => {
  if (canaries.some((token) => text.toLowerCase().includes(token))) return 'canary';
  return SECRET_PATTERNS.some((pattern) => matches(pattern, text)) ? 'secret' : null;
};

// Whether the scribe would refuse this text for a canary or a secret, in any decoded view. A caller that builds a payload
// from material it does not control uses it to leave that piece out, so one hidden token cannot make the scribe refuse the
// whole result. Text the decoder cannot read counts as refused, because the scribe refuses it too.
export const carriesSecretOrCanary = (text: string, canaries: readonly string[] = []): boolean => {
  const tokens = canaries.map((token) => token.toLowerCase());
  let found = false;
  const result = visitStrings(text, 'internal_context', (view) => { found = canaryOrSecretIn(view, tokens) !== null; return found; });
  return found || result.invalid !== undefined;
};

// Lowercase words with no '=', so no decoder reads it as an encoding.
export const DEEP_ENCODING_MARKER = '[withheld: content encoded too deeply to check]';
// Every character a base64, base64url, percent or JSON escape can be made of.
const ENCODING_CHARACTER = /[A-Za-z0-9+/=_%\\-]/;

// External content read into the model or the offload store: a value still decodable after MAX_DECODE_PASSES is
// withheld in place, so one such value no longer refuses the whole read. The offending token goes first, then the whole
// value if it still nests. A JSON document inside a string is walked, never withheld whole, and keys are never
// rewritten, so a nested key still refuses through the scans after this. What the partial decode already shows is scanned first: a canary or a secret there refuses the read, as it would
// in plain sight. A value inside an embedded document is also checked as it sits serialized, where an escape such as
// \n runs into the next token, because the whole-text scans read it that way and the model may read it either way.
function withholdDeepEncoding(input: PreparedInput): SanitiseResult | { payload: JsonValue; redactions: Redaction[] } {
  if (input.source_taint !== 'external' || input.destination !== 'internal_context') return { payload: input.payload, redactions: [] };
  const canaries = input.canary_tokens.map((token) => token.toLowerCase());
  let tripwire: 'canary' | 'secret' | null = null;
  let count = 0;
  const failing = (text: string, serialized: boolean): boolean => {
    let failed = false;
    for (const form of new Set(serialized ? [text, JSON.stringify(text).slice(1, -1)] : [text])) {
      const bundle = decodedViews(form);
      failed ||= bundle.invalid;
      if (!bundle.invalid && !serialized) continue;
      for (const view of bundle.views) {
        const hit = canaryOrSecretIn(view, canaries);
        if (hit === 'canary' || (hit === 'secret' && tripwire === null)) tripwire = hit;
      }
    }
    return failed;
  };
  const embedded = (text: string): JsonValue | undefined => {
    const trimmed = text.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[') && !trimmed.startsWith('"')) return undefined;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { return undefined; }
    if (typeof parsed !== 'string' && (typeof parsed !== 'object' || parsed === null)) return undefined;
    const prepared = prepareInput({ ...input, payload: parsed } as SanitiseInput);
    return prepared === undefined || 'reason' in prepared ? undefined : prepared.payload;
  };
  const withholdText = (text: string, nest: number): string => {
    // Embedded documents are walked as deep as the health scan parses them.
    const document = nest < MAX_DECODE_PASSES ? embedded(text) : undefined;
    if (document !== undefined) {
      const walked = walk(document, nest + 1);
      return walked === document ? text : JSON.stringify(walked);
    }
    const serialized = nest > 0;
    if (!failing(text, serialized)) return text;
    // A failing span is widened to the run of encoding characters around it: when the decoder wraps only part of a
    // token, the rest of that token is still most of the encoded content, shifted out of alignment.
    const runs: Array<{ start: number; end: number }> = [];
    for (const span of encodedSpans(text)) {
      if (!failing(text.slice(span.start, span.end), serialized)) continue;
      let { start, end } = span;
      while (start > 0 && ENCODING_CHARACTER.test(text[start - 1]!)) start -= 1;
      while (end < text.length && ENCODING_CHARACTER.test(text[end]!)) end += 1;
      const last = runs.at(-1);
      if (last !== undefined && start <= last.end) last.end = Math.max(last.end, end);
      else runs.push({ start, end });
    }
    let narrowed = text;
    for (const { start, end } of [...runs].reverse()) narrowed = `${narrowed.slice(0, start)}${DEEP_ENCODING_MARKER}${narrowed.slice(end)}`;
    const kept = runs.length > 0 && !failing(narrowed, serialized);
    count += kept ? runs.length : 1;
    return kept ? narrowed : DEEP_ENCODING_MARKER;
  };
  const walk = (value: JsonValue, nest: number): JsonValue => {
    if (typeof value === 'string') return withholdText(value, nest);
    if (typeof value !== 'object' || value === null) return value;
    if (Array.isArray(value)) {
      const items = value.map((item) => walk(item, nest));
      return items.every((item, index) => item === value[index]) ? value : items;
    }
    const entries = Object.entries(value).map(([key, item]) => [key, walk(item, nest)] as const);
    return entries.every(([key, item]) => item === value[key]) ? value : Object.fromEntries(entries);
  };
  const payload = walk(input.payload, 0);
  if (tripwire === 'canary') return deny('canary_token', 'canary_leak');
  if (tripwire === 'secret') return deny('canary_token', 'secret_leak');
  return { payload, redactions: count === 0 ? [] : [{ kind: 'deep_encoding', count }] };
}

// The scans run as they always have; only a decode refusal of external content read into the model is run again, once,
// with its deep values withheld, so an ordinary read pays nothing for this.
function withDeepEncodingWithheld(input: PreparedInput, checks: (input: PreparedInput, withheld: Redaction[]) => SanitiseResult): SanitiseResult {
  const result = checks(input, []);
  if (result.ok || result.diagnostic?.stage !== 'decode') return result;
  const deep = withholdDeepEncoding(input);
  if ('ok' in deep) return deep;
  return deep.redactions.length === 0 ? result : checks({ ...input, payload: deep.payload }, deep.redactions);
}

function containsCanaryOrSecret(
  payload: JsonValue,
  input: PreparedInput,
): SanitiseResult | undefined {
  // Only this session's three canaries are tripwires. A regex for any 16-hex run
  // rejected ordinary provider IDs and tracking codes in mail/card context.
  // visitStrings also checks decoded views and object keys at every taint and destination.
  const canaries = input.canary_tokens.map((token) => token.toLowerCase());
  let canaryFound = false;
  let secretFound = containsStructuredSecret(payload, input.destination);
  const result = visitStrings(payload, input.destination, (text) => {
    const hit = canaryOrSecretIn(text, canaries);
    if (hit === 'canary') canaryFound = true;
    else if (hit === 'secret') secretFound = true;
    return false;
  });
  if (result.invalid !== undefined) return denyInvalid(result.invalid);
  if (canaryFound) return deny('canary_token', 'canary_leak');
  return secretFound ? deny('canary_token', 'secret_leak') : undefined;
}

function containsStructuredSecret(
  payload: JsonValue,
  destination: SanitiseDestination,
): boolean {
  const pending = [payload];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== 'object' || value === null) continue;
    if (Array.isArray(value)) {
      pending.push(...value);
      continue;
    }
    for (const [key, item] of Object.entries(value)) {
      const keyViews = decodedViews(key);
      if (
        typeof item === 'string' &&
        item.trim().length >= 12 &&
        keyViews.views.some((view) => SECRET_FIELD_KEY.test(view.trim()))
      ) {
        return true;
      }
      pending.push(item);
    }
  }
  return false;
}

function destinationEligibility(destination: SanitiseDestination): readonly string[] {
  switch (destination) {
    case 'system_prompt':
      return ['trigger_prompt'];
    case 'internal_context':
      return ['volatile_run'];
    case 'audit_log':
      return ['runtime_trace'];
    case 'r2_summary':
      return ['r2_today_summary', 'r2_baselines_summary'];
    default:
      return [];
  }
}

function isEligibleHealthView(value: object, destination: SanitiseDestination): boolean {
  const parsed = derivedHealthDestinationViewSchema.safeParse(value);
  if (!parsed.success) return false;
  const allowed = destinationEligibility(destination);
  return parsed.data.destination_eligibility.some((eligibility) => allowed.includes(eligibility));
}

function looksLikeDerivedHealthView(value: Record<string, JsonValue>): boolean {
  if (
    Object.hasOwn(value, 'form_zone') ||
    Object.hasOwn(value, 'recovery_zone') ||
    Object.hasOwn(value, 'missing_components') ||
    Object.hasOwn(value, 'confidence_band') ||
    Object.hasOwn(value, 'provenance_refs')
  ) {
    return true;
  }
  if (
    typeof value.algorithm_version === 'string' &&
    (value.algorithm_version.startsWith('form.') || value.algorithm_version.startsWith('recovery.'))
  ) {
    return true;
  }
  return (
    Array.isArray(value.destination_eligibility) &&
    value.destination_eligibility.some(
      (eligibility) => DERIVED_HEALTH_ELIGIBILITIES.has(eligibility as string),
    )
  );
}

function isHealthIndicatorText(value: string, plainWords = false): boolean {
  if (plainWords && PLAIN_WORD_COMPACT.test(compactKey(value))) return false;
  return (
    HEALTH_INDICATOR_VALUE.test(value.trim()) ||
    HEALTH_KEY_COMPACT.test(compactKey(value))
  );
}

function subtreeHealthFlags(
  value: JsonValue,
  destination: SanitiseDestination,
  plainWords = false,
): {
  indicator: boolean;
  strongIndicator: boolean;
  measurement: boolean;
  numeric: boolean;
  unit: boolean;
} {
  if (typeof value === 'number') {
    return {
      indicator: false,
      strongIndicator: false,
      measurement: false,
      numeric: Number.isFinite(value),
      unit: false,
    };
  }
  if (typeof value === 'string') {
    const indicator = isHealthIndicatorText(value, plainWords);
    return {
      indicator,
      strongIndicator: indicator,
      measurement: false,
      numeric: decodedViews(value).views.some(isNumeric) || numericFromBase64(value) !== undefined,
      unit: decodedViews(value).views.some((view) => HEALTH_UNIT_VALUE.test(view.trim())),
    };
  }
  if (typeof value !== 'object' || value === null) {
    return {
      indicator: false,
      strongIndicator: false,
      measurement: false,
      numeric: false,
      unit: false,
    };
  }
  if (!Array.isArray(value)) {
    const parsedView = derivedHealthDestinationViewSchema.safeParse(value);
    if (parsedView.success) {
      return isEligibleHealthView(value, destination)
        ? {
            indicator: false,
            strongIndicator: false,
            measurement: false,
            numeric: false,
            unit: false,
          }
        : {
            indicator: true,
            strongIndicator: true,
            measurement: true,
            numeric: true,
            unit: false,
          };
    }
    if (looksLikeDerivedHealthView(value)) {
      return {
        indicator: true,
        strongIndicator: true,
        measurement: true,
        numeric: false,
        unit: false,
      };
    }
  }

  let indicator = false;
  let strongIndicator = false;
  let measurement = false;
  let numeric = false;
  let unit = false;
  if (Array.isArray(value)) {
    for (const item of value) {
      const child = subtreeHealthFlags(item, destination, plainWords);
      indicator ||= child.indicator;
      strongIndicator ||= child.strongIndicator;
      measurement ||= child.measurement;
      numeric ||= child.numeric;
      unit ||= child.unit;
    }
    measurement ||= numeric;
  } else {
    for (const [key, item] of Object.entries(value)) {
      const healthKey = healthKeyIn(key, plainWords) || hasDecodedHealthIndicator(key, destination, plainWords);
      const strongHealthKey = isStrongHealthKey(key, plainWords) || hasDecodedHealthIndicator(key, destination, plainWords);
      const encodedHealthIndicator =
        typeof item === 'string' &&
        HEALTH_DISCRIMINATOR_KEY.test(key) &&
        hasDecodedHealthIndicator(item, destination, plainWords);
      const child = subtreeHealthFlags(item, destination, plainWords);
      const rawHealthSeries = RAW_HEALTH_SERIES_KEY.test(key) && child.numeric && child.unit;
      indicator ||= healthKey || rawHealthSeries || encodedHealthIndicator;
      indicator ||= child.indicator;
      strongIndicator ||= strongHealthKey || encodedHealthIndicator || child.strongIndicator;
      measurement ||=
        FORBIDDEN_HEALTH_PAYLOAD_KEY.test(key) ||
        rawHealthSeries ||
        child.measurement;
      numeric ||= child.numeric;
      unit ||= child.unit;
    }
    measurement ||= strongIndicator && numeric;
  }
  return { indicator, strongIndicator, measurement, numeric, unit };
}

function objectHasHealthCorrelation(value: JsonValue, destination: SanitiseDestination, plainWords = false): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const flags = subtreeHealthFlags(value, destination, plainWords);
  return flags.indicator && flags.measurement;
}

function containsForbiddenHealth(
  input: PreparedInput,
  jsonPass = 0,
): { invalid?: SanitiseDenialDiagnostic; matched: boolean } {
  const plainWords = sparesPlainWords(input);
  if (objectHasHealthCorrelation(input.payload, input.destination, plainWords)) {
    return { matched: true };
  }
  // Free-text scan scope (owner decision 2026-09-28, direction A): the scan exists to keep raw
  // PROVIDER payloads out of the model's context. Owner/model conversation is null-taint, and at
  // the two conversation destinations - internal_context persistence and the system_prompt
  // admission/verify passes - it is conversation, not a payload: Waldo's health-awareness promise
  // is that the owner can discuss sleep, form, recovery and weight, and that curated aggregated
  // metrics reach the model (eval case clinical-general-health failed closed before this change:
  // "is it bad that I only sleep 5 hours most nights?" never reached the model). The free-text
  // scan still applies to EVERY external-tainted payload at EVERY destination, and to every taint
  // at every third-party egress/storage destination (send_message, audit_log, r2_summary,
  // memory_block, offload, ...) - nothing about what leaves the system changes. Direction A
  // completion (owner ruling 2026-09-28, relayed via main; merge held for his explicit
  // confirmation): the owner_reply destination -
  // the reply on the owner's OWN channel - is conversation too, so null-taint health values the
  // owner told Waldo may be spoken back to him; otherwise the agent could know his sleep but
  // never answer a question about it (live incident 2026-09-28: reply denied
  // send_message: health_value_leak). Third-party sends keep the send_message destination and
  // stay fully blocked (send_message/draft_email tool args cross their own pre-tool scribe pass).
  // Structured health correlation (indicator + measurement objects, above) and curated-view
  // eligibility are unaffected.
  const freeTextScan = !(
    input.source_taint === null &&
    (input.destination === 'internal_context' ||
      input.destination === 'system_prompt' ||
      input.destination === 'owner_reply')
  );
  let nestedInvalid: SanitiseDenialDiagnostic | undefined;
  const visited = visitStrings(
    input.payload,
    input.destination,
    (text) => {
      const read = freeTextScan ? asciiDigits(text) : text;
      if (
        freeTextScan &&
        (RAW_SENSOR_PATTERNS.some((pattern) => matches(pattern, read)) ||
          DERIVED_SCORE_PATTERNS.some((pattern) => healthMatchIn(pattern, read, plainWords)) ||
          HEALTH_FREE_TEXT.some((pattern) => healthMatchIn(pattern, read, plainWords)))
      ) {
        return true;
      }
      const trimmed = text.trim();
      const looksJson =
        trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"');
      if (!looksJson) {
        return false;
      }
      if (jsonPass >= MAX_DECODE_PASSES) {
        nestedInvalid ??= { stage: 'health' };
        return false;
      }
      try {
        const payload = JSON.parse(trimmed) as unknown;
        if (typeof payload !== 'string' && (typeof payload !== 'object' || payload === null)) {
          return false;
        }
        const prepared = prepareInput({ ...input, payload } as SanitiseInput);
        if (prepared === undefined || 'reason' in prepared) {
          nestedInvalid ??= { stage: 'health' };
          return false;
        }
        const nested = containsForbiddenHealth(prepared, jsonPass + 1);
        nestedInvalid ??= nested.invalid;
        return nested.matched;
      } catch {
        return false;
      }
    },
    true,
  );
  const invalid = visited.invalid ?? nestedInvalid;
  return invalid === undefined ? { matched: visited.matched } : { invalid, matched: visited.matched };
}

export const HEALTH_SPAN_MARKER = '[health value withheld]';

// ADR-0081 free-text scan on external content headed to the model (internal_context): the span
// is withheld and the read continues. Every other destination still denies in containsForbiddenHealth.
function redactExternalHealthSpans(
  payload: JsonValue,
  redactions: Redaction[],
  plainWords = false,
): { invalid: boolean; payload: JsonValue; redactions: Redaction[] } {
  const counts = new Map<RedactionKind, number>();
  const patterns = [...RAW_SENSOR_PATTERNS, ...DERIVED_SCORE_PATTERNS, ...HEALTH_FREE_TEXT];
  // A tool result reaches the model as a JSON-encoded string, so the page text sits inside it. Its string values are
  // redacted in place; keys, numbers and nesting are kept, so structured health still reaches the correlation check below.
  const redact = (text: string): string => {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === 'object' && parsed !== null) {
        const inner = transformJsonStrings(parsed as JsonValue, (value, field) => field === undefined ? value : redact(value));
        return inner.invalid ? text : JSON.stringify(inner.payload);
      }
    } catch { /* Ordinary free text is scanned for spans, in its ASCII reading; text with no span is returned as it was. */ }
    const read = asciiDigits(text);
    const output = patterns.reduce((out, pattern) => replaceAndCount(out, pattern, HEALTH_SPAN_MARKER, 'health_value', counts, plainWords ? plainWordSpan : undefined), read);
    return output === read ? text : output;
  };
  const transformed = transformJsonStrings(payload, (text) => redact(text));
  if (transformed.invalid) return { invalid: true, payload, redactions };
  const count = counts.get('health_value') ?? 0;
  return {
    invalid: false,
    payload: transformed.payload,
    redactions: count === 0 ? redactions : [...redactions, { kind: 'health_value', count }],
  };
}

function increment(counts: Map<RedactionKind, number>, kind: RedactionKind, count = 1): void {
  counts.set(kind, (counts.get(kind) ?? 0) + count);
}

function replacementCount(text: string, pattern: RegExp): number {
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  return Array.from(text.matchAll(global)).length;
}

function replaceAndCount(
  text: string,
  pattern: RegExp,
  replacement: string,
  kind: RedactionKind,
  counts: Map<RedactionKind, number>,
  // A match it returns true for (given the text after it) is left as it is and not counted.
  keep?: (match: string, rest: string) => boolean,
): string {
  if (keep !== undefined) {
    const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
    let output = '';
    let last = 0;
    let replaced = 0;
    for (const match of text.matchAll(global)) {
      const end = match.index + match[0].length;
      if (keep(match[0], text.slice(end))) continue;
      output += text.slice(last, match.index) + replacement;
      last = end;
      replaced += 1;
    }
    if (replaced === 0) return text;
    increment(counts, kind, replaced);
    return output + text.slice(last);
  }
  const count = replacementCount(text, pattern);
  if (count === 0) return text;
  increment(counts, kind, count);
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  return text.replace(global, replacement);
}

function isShortUnpaddedBase64Ipv6(text: string): boolean {
  if (!/^[A-Za-z0-9+\/_-]{3}$/.test(text)) return false;
  const decoded = printableUtf8FromBase64(text);
  if (decoded === undefined) return false;
  return matches(PII_PATTERNS.ipv6, decoded);
}

function encodedPiiKind(text: string, destination: SanitiseDestination): RedactionKind | undefined {
  const decoded = decodedViews(text);
  if (decoded.invalid) return undefined;
  for (const view of decoded.views.slice(1)) {
    if (matches(PII_PATTERNS.email, view)) return 'email';
    if (cardMatches(asciiDigits(view)).length > 0) return 'credit_card';
    if (phoneMatches(asciiDigits(view)).length > 0) return 'phone';
    if (matches(PII_PATTERNS.ipv4, view)) return 'address';
    if (matches(PII_PATTERNS.ipv6, view)) return 'address';
  }
  return isShortUnpaddedBase64Ipv6(text) ? 'address' : undefined;
}

function redactEncodedPii(
  text: string,
  destination: SanitiseDestination,
  taint: SourceTaint,
  counts: Map<RedactionKind, number>,
): string {
  let output = text.replace(BASE64_TOKEN, (token) => {
    const kind = encodedPiiKind(token, destination);
    if (kind === undefined || ownerReadable(destination, taint, kind)) return token;
    increment(counts, kind);
    return `[REDACTED_${kind === 'credit_card' ? 'CREDIT_CARD' : kind.toUpperCase()}]`;
  });
  const candidates = /(?:[A-Za-z0-9._+\/%-]|\\u[0-9a-fA-F]{4}){3,}/g;
  output = output.replace(candidates, (token) => {
    const kind = encodedPiiKind(token, destination);
    if (kind === undefined || ownerReadable(destination, taint, kind)) return token;
    increment(counts, kind);
    return `[REDACTED_${kind === 'credit_card' ? 'CREDIT_CARD' : kind.toUpperCase()}]`;
  });
  return output;
}

// Owner seam split. Two readable cases:
// 1. Owner-authored payload (source_taint null) headed to the model or the owner's own channel
//    (OWNER_READABLE_DESTINATIONS): contact details stay readable; redacting them broke draft_email.
// 2. Any taint (mail, calendar, files, web results) headed to the model or the owner reply
//    (MODEL_AND_OWNER_DESTINATIONS): email/phone/address and attendee names stay readable, because
//    redaction made the agent dumber. Accepted trade-off: internal_context also carries web_search
//    third-party content.
// Persistence and outbound destinations (memory_block, draft_document, skill_body, audit_log,
// r2_summary, outbox, sandbox_stdout, the offload store) keep full redaction. credit_card never skips.
const OWNER_READABLE_DESTINATIONS: ReadonlySet<SanitiseDestination> = new Set([
  'system_prompt',
  'internal_context',
  'draft_email',
  'send_message',
  'owner_reply',
]);
const OWNER_SKIPPABLE_KINDS: ReadonlySet<RedactionKind> = new Set(['email', 'phone', 'address']);

// Owner direction 2026-10-04: the model and the owner's own reply see the owner's connected data
// (mail, calendar, files) unredacted whatever its taint. Why this is safe: these destinations stay
// inside this owner's own context; persistence and outbound destinations keep full redaction.
const MODEL_AND_OWNER_DESTINATIONS: ReadonlySet<SanitiseDestination> = new Set(['system_prompt', 'internal_context', 'owner_reply']);

function ownerReadable(destination: SanitiseDestination, taint: SourceTaint, kind: RedactionKind): boolean {
  if (!OWNER_SKIPPABLE_KINDS.has(kind)) return false;
  if (MODEL_AND_OWNER_DESTINATIONS.has(destination)) return true;
  return taint === null && OWNER_READABLE_DESTINATIONS.has(destination);
}

const WORKSPACE_ID_KEYS: ReadonlySet<string> = new Set(['file_id', 'blob_id', 'operation_id', 'source_file_id']);
const WORKSPACE_URL_KEYS: ReadonlySet<string> = new Set(['url', 'download_url']);

// Exactly what workspace-delivery.ts emits: https origin, the file path, id (uuid) then a numeric revision.
function isWorkspaceFileUrl(text: string): boolean {
  let parsed: URL;
  try { parsed = new URL(text); } catch { return false; }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') return false;
  if (parsed.pathname !== '/console/workspace/file') return false;
  const id = parsed.searchParams.get('id');
  const revision = parsed.searchParams.get('revision');
  if (id === null || revision === null || !validId(id) || !/^[0-9]{1,9}$/.test(revision)) return false;
  return text === `${parsed.origin}/console/workspace/file?id=${id}&revision=${revision}`;
}

// Everything outside the uuid slot gets the same redaction as free text; any change means it carried PII.
function urlOutsideIdIsClean(text: string, destination: SanitiseDestination, taint: SourceTaint): boolean {
  const id = new URL(text).searchParams.get('id') ?? '';
  const template = text.replace(id, 'ID');
  return redactPiiText(template, undefined, destination, taint, new Map()) === template;
}

function redactPiiText(
  text: string,
  key: string | undefined,
  destination: SanitiseDestination,
  taint: SourceTaint,
  counts: Map<RedactionKind, number>,
): string {
  // Model/owner-bound workspace references keep their exact bytes for later calls, only under an
  // allowlisted key and in the exact shape the producer emits; a URL must also be clean outside
  // its uuid slot. Taint is not checked (the provider pass taints a whole batch).
  // Everything else (free text, other keys, other URL shapes) is still redacted below.
  if (key !== undefined && MODEL_AND_OWNER_DESTINATIONS.has(destination)) {
    if (WORKSPACE_ID_KEYS.has(key) && validId(text)) return text;
    if (WORKSPACE_URL_KEYS.has(key) && isWorkspaceFileUrl(text) && urlOutsideIdIsClean(text, destination, taint)) return text;
  }
  let output = redactEncodedPii(text, destination, taint, counts);
  output = redactCards(output, counts);
  if (!ownerReadable(destination, taint, 'email'))
    output = replaceAndCount(output, PII_PATTERNS.email, '[REDACTED_EMAIL]', 'email', counts);
  if (!ownerReadable(destination, taint, 'phone'))
    output = redactPhones(output, counts);
  if (!ownerReadable(destination, taint, 'address')) {
    output = replaceAndCount(output, PII_PATTERNS.ipv4, '[REDACTED_ADDRESS]', 'address', counts);
    output = replaceAndCount(output, PII_PATTERNS.ipv6, '[REDACTED_ADDRESS]', 'address', counts);
    output = replaceAndCount(output, ADDRESS_PATTERN, '[REDACTED_ADDRESS]', 'address', counts);
  }

  if (key !== undefined && !MODEL_AND_OWNER_DESTINATIONS.has(destination) && ATTENDEE_KEY.test(key) && PERSON_NAME.test(output)) {
    increment(counts, 'attendee_name');
    return '[REDACTED_ATTENDEE_NAME]';
  }
  if (key !== undefined && ADDRESS_KEY.test(key) && !ownerReadable(destination, taint, 'address') && output === text && output.trim().length > 0) {
    increment(counts, 'address');
    return '[REDACTED_ADDRESS]';
  }
  return output;
}

function transformJsonStrings(
  payload: JsonValue,
  transform: (text: string, key: string | undefined) => string,
  parentKey?: string,
): TransformResult {
  if (typeof payload === 'string') {
    return { invalid: false, payload: transform(payload, parentKey) };
  }
  if (typeof payload !== 'object' || payload === null) return { invalid: false, payload };
  if (Array.isArray(payload)) {
    const output: JsonValue[] = [];
    for (const item of payload) {
      const transformed = transformJsonStrings(item, transform, parentKey);
      if (transformed.invalid) return transformed;
      output.push(transformed.payload);
    }
    return { invalid: false, payload: output };
  }

  const output: Record<string, JsonValue> = {};
  for (const [key, item] of Object.entries(payload)) {
    const transformedKey = transform(key, undefined);
    if (Object.hasOwn(output, transformedKey)) return { invalid: true, payload: null };
    const transformedValue =
      typeof item === 'string'
        ? { invalid: false, payload: transform(item, key) as JsonValue }
        : transformJsonStrings(item, transform, key);
    if (transformedValue.invalid) return transformedValue;
    output[transformedKey] = transformedValue.payload;
  }
  return { invalid: false, payload: output };
}

function redactPii(
  payload: JsonValue,
  destination: SanitiseDestination,
  taint: SourceTaint,
  canaryTokens: SanitiseInput['canary_tokens'],
): { invalid: boolean; payload: JsonValue; redactions: Redaction[] } {
  const counts = new Map<RedactionKind, number>();
  const transformed = transformJsonStrings(payload, (text, key) => {
    // Provider tool turns encode their structured arguments/results as JSON strings.
    // Preserve the same field semantics there instead of treating the receipt as prose.
    if (MODEL_AND_OWNER_DESTINATIONS.has(destination) && (key === 'output' || key === 'arguments')) {
      let parsed: JsonValue | undefined;
      try { parsed = JSON.parse(text); } catch { /* Plain output keeps free-text redaction. */ }
      if (parsed !== null && typeof parsed === 'object') {
        const prepared = prepareInput({ payload: parsed, destination, source_taint: taint, canary_tokens: canaryTokens });
        if (prepared !== undefined && !('reason' in prepared)) {
          const structured = transformJsonStrings(parsed, (value, field) => redactPiiText(value, field, destination, taint, counts));
          if (!structured.invalid) {
            const rewritten = JSON.stringify(structured.payload);
            return rewritten === JSON.stringify(parsed) ? text : rewritten;
          }
        }
      }
    }
    return redactPiiText(text, key, destination, taint, counts);
  });
  return {
    ...transformed,
    redactions: REDACTION_ORDER.flatMap((kind) => {
      const count = counts.get(kind);
      return count === undefined ? [] : [{ kind, count }];
    }),
  };
}

// Only external-tainted text is inspected. Owner, Waldo and history text (null taint) is never
// scored or rewritten at any destination. External text is never denied for what it says; its
// role tags are escaped so it cannot open a system/user turn. Fence closers are handled by the
// composer's source admission.
const inspectsInstructions = (input: Readonly<{ source_taint: unknown }>): boolean =>
  input.source_taint === 'external';

function inspectInstructions(
  payload: JsonValue,
  redactions: Redaction[],
): SanitiseResult | { payload: JsonValue; redactions: Redaction[] } {
  let tagCount = 0;
  const escapeTags = (text: string): string =>
    text.replace(ROLE_TAG_PATTERN, (tag) => {
      tagCount += 1;
      return tag.replace('<', '&lt;').replace('>', '&gt;');
    });
  const transformed = transformJsonStrings(payload, escapeTags);
  if (transformed.invalid) return denyInvalid({ stage: 'policy' });
  if (tagCount === 0) return { payload, redactions };
  return {
    payload: transformed.payload,
    redactions: [...redactions, { kind: 'instruction_pattern', count: tagCount }],
  };
}

function truncateSandboxStructuredStdout(
  payload: JsonValue,
  maxChars: number,
): JsonValue | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined;

  const root = payload as Record<string, JsonValue>;
  const nestedData = root.data;
  const data =
    typeof nestedData === 'object' && nestedData !== null && !Array.isArray(nestedData)
      ? (nestedData as Record<string, JsonValue>)
      : undefined;
  const stdout = typeof root.stdout === 'string' ? root.stdout : data?.stdout;
  if (typeof stdout !== 'string') return undefined;

  const replaceStdout = (value: string): JsonValue =>
    typeof root.stdout === 'string'
      ? { ...root, stdout: value }
      : { ...root, data: { ...data, stdout: value } };

  let low = 0;
  let high = stdout.length;
  let bounded: JsonValue | undefined;
  while (low <= high) {
    const midpoint = Math.floor((low + high) / 2);
    const candidate = replaceStdout(`${stdout.slice(0, midpoint)}${TRUNCATION_MARKER}`);
    if (JSON.stringify(candidate).length <= maxChars) {
      bounded = candidate;
      low = midpoint + 1;
    } else {
      high = midpoint - 1;
    }
  }
  return bounded;
}

function applyDestinationPolicy(
  input: PreparedInput,
  payload: JsonValue,
  redactions: Redaction[],
): SanitiseResult {
  const policy: SanitiseDestinationPolicy = SANITISE_DESTINATION_POLICIES[input.destination];
  // Dynamic per-model budget (owner-ratified 2026-09-26): an optional caller override shrinks the
  // char budget below the pinned wire ceiling - never above it (min() here IS the tighten-only
  // rule). Only max_chars is overridable; depth/field/item structure limits stay pinned.
  const maxChars = Math.min(policy.max_chars, input.max_chars_override ?? policy.max_chars);
  const isText = typeof payload === 'string';
  const isStructured = typeof payload === 'object' && payload !== null;
  if (
    input.destination === 'system_prompt' &&
    isStructured &&
    !isEligibleHealthView(payload, input.destination)
  ) {
    return denyInvalid({ stage: 'policy' });
  }
  if (
    (policy.payload_kind === 'text' && !isText) ||
    (policy.payload_kind === 'structured' && !isStructured) ||
    (policy.payload_kind === 'text_or_structured' && !isText && !isStructured)
  ) {
    return denyInvalid({ stage: 'policy' });
  }

  const serialized = isText ? payload : JSON.stringify(payload);
  let boundedPayload = payload;
  if (serialized.length > maxChars) {
    if (input.destination !== 'sandbox_stdout') {
      return deny('size_cap', 'oversize');
    }
    if (isText) {
      boundedPayload = `${payload.slice(0, maxChars - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`;
    } else {
      const truncated = truncateSandboxStructuredStdout(payload, maxChars);
      if (truncated === undefined) return deny('size_cap', 'oversize');
      boundedPayload = truncated;
    }
  }
  if (isStructured) {
    const pending: Array<{ value: JsonValue; depth: number }> = [
      { value: boundedPayload, depth: 1 },
    ];
    while (pending.length > 0) {
      const current = pending.pop();
      if (!current) continue;
      if (current.depth > policy.max_depth) return deny('size_cap', 'oversize');
      if (Array.isArray(current.value)) {
        if (current.value.length > policy.max_array_items) return deny('size_cap', 'oversize');
        for (let index = current.value.length - 1; index >= 0; index -= 1) {
          const item = current.value[index];
          if (typeof item === 'object' && item !== null) {
            pending.push({ value: item, depth: current.depth + 1 });
          }
        }
      } else if (typeof current.value === 'object' && current.value !== null) {
        const entries = Object.entries(current.value);
        if (entries.length > policy.max_object_fields) return deny('size_cap', 'oversize');
        for (const [key, item] of entries) {
          if (key.length > policy.max_key_chars) return deny('size_cap', 'oversize');
          if (typeof item === 'object' && item !== null) {
            pending.push({ value: item, depth: current.depth + 1 });
          }
        }
      }
    }
  }

  return {
    ok: true,
    payload: boundedPayload,
    source_taint: input.source_taint,
    redactions,
  };
}

// Offload store guard (release blocker, populated-reads slice): raw external tool output is
// never stored. Storage is not a sanitise destination, so the destination size/structure caps
// do not apply - but every content check does. Only guarded (redacted) text reaches the store,
// so a read-back slice can never expose unguarded content, including a secret that would span
// read chunks.
export function guardForOffload(raw: SanitiseInput): SanitiseResult {
  const input = prepareInput(raw);
  if (!input) return denyInvalid({ stage: 'prepare' });
  if ('reason' in input) return deny('size_cap', input.reason);
  return withDeepEncodingWithheld(input, guardPrepared);
}

function guardPrepared(input: PreparedInput, withheld: Redaction[]): SanitiseResult {
  const secret = containsCanaryOrSecret(input.payload, input);
  if (secret !== undefined) return secret;

  // fence: health readings kept out of stored copies. A reading is withheld in place and the rest is kept; the copy is
  // refused only when the floor still finds one after that (structured readings, or a span the rewrite cannot reach).
  const kept = withoutHealthSpans(input, withheld); // fence: health readings kept out of long-term memory
  if ('ok' in kept) return kept;

  // The offload store persists, so it never gets the model/owner readable seam: redact as memory_block.
  const pii = redactPii(kept.payload, 'memory_block', input.source_taint, input.canary_tokens);
  if (pii.invalid) return denyInvalid({ stage: 'pii' });
  pii.redactions.unshift(...kept.redactions);

  const instructions = inspectsInstructions(input) ? inspectInstructions(pii.payload, pii.redactions) : { payload: pii.payload, redactions: pii.redactions };
  if ('ok' in instructions) return instructions;
  return {
    ok: true,
    payload: instructions.payload,
    source_taint: input.source_taint,
    redactions: instructions.redactions,
  };
}

export const CREDENTIAL_MARKER = '[credential removed]';
const escapedPattern = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Each canary and each written secret replaced by the marker, in every string and key; a value under a secret-named field
// is replaced whole, as the structured check reads it.
function withoutCredentialSpans(payload: JsonValue, canaryTokens: readonly string[]): { invalid: boolean; payload: JsonValue; count: number } {
  let count = 0;
  const patterns = [
    ...canaryTokens.filter((token) => token.length > 0).map((token) => new RegExp(escapedPattern(token), 'gi')),
    ...SECRET_PATTERNS.map((pattern) => new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)),
  ];
  const transformed = transformJsonStrings(payload, (text, key) => {
    if (key !== undefined && text.trim().length >= 12 && SECRET_FIELD_KEY.test(key.trim())) { count += 1; return CREDENTIAL_MARKER; }
    return patterns.reduce((out, pattern) => out.replace(pattern, () => { count += 1; return CREDENTIAL_MARKER; }), text);
  });
  return transformed.invalid ? { invalid: true, payload, count: 0 } : { invalid: false, payload: transformed.payload, count };
}

function withoutHealthSpans(input: PreparedInput, redactions: Redaction[]): SanitiseResult | { payload: JsonValue; redactions: Redaction[] } {
  const health = containsForbiddenHealth(input);
  if (health.invalid !== undefined) return denyInvalid(health.invalid);
  if (!health.matched) return { payload: input.payload, redactions };
  const spans = redactExternalHealthSpans(input.payload, redactions, sparesPlainWords(input));
  if (spans.invalid) return denyInvalid({ stage: 'external_health' });
  const rescanned = containsForbiddenHealth({ ...input, payload: spans.payload });
  if (rescanned.invalid !== undefined) return denyInvalid(rescanned.invalid);
  if (rescanned.matched) return deny('health_value', 'health_value_leak');
  return { payload: spans.payload, redactions: spans.redactions };
}

// Verify-only pass for the final assembled provider prompt (renderProviderPrompt). Every fragment
// was already sanitised at its own source taint during composition, so the final pass must not
// rewrite: a rewrite here fails the byte-identical check and fails the turn closed. Live incident
// 2026-09-27: the owner-readable seam passed an owner email at null taint (per owner direction),
// the final pass re-redacted it at 'external', the assembled prompt no longer matched, and every
// turn failed with sanitisation_failed until the fragment left the window. Deny-level guards stay:
// canary/secret, health leak and destination policy all still fail closed.
// Owner-ruled scope: the owner's own wearable readings and health context may reach the model and
// owner-channel replies. Third-party sends, drafts, memory, audit, R2 and the outbox keep the
// health denial, and so does anything of external provenance.
function ownerHealthAllowed(input: { destination: SanitiseDestination; source_taint: 'external' | null }): boolean {
  return (
    input.source_taint === null &&
    (input.destination === 'system_prompt' ||
      input.destination === 'internal_context' ||
      input.destination === 'owner_reply')
  );
}

export function sanitiseVerifyOnly(raw: SanitiseInput): SanitiseResult {
  const input = prepareInput(raw);
  if (!input) return denyInvalid({ stage: 'prepare' });
  if ('reason' in input) return deny('size_cap', input.reason);

  const secret = containsCanaryOrSecret(input.payload, input);
  if (secret !== undefined) return secret;

  const health = containsForbiddenHealth(input);
  if (health.invalid !== undefined) return denyInvalid(health.invalid);
  if (health.matched && !ownerHealthAllowed(input)) return deny('health_value', 'health_value_leak');

  return applyDestinationPolicy(input, input.payload, []);
}

export function sanitise(raw: SanitiseInput): SanitiseResult {
  const input = prepareInput(raw);
  if (!input) return denyInvalid({ stage: 'prepare' });
  if ('reason' in input) return deny('size_cap', input.reason);
  return withDeepEncodingWithheld(input, sanitisePrepared);
}

function sanitisePrepared(raw: PreparedInput, deep: Redaction[]): SanitiseResult {
  // fence: credentials and canaries never reach the owner. Model text headed to the owner loses the matched span, not the
  // whole reply; a match the rewrite cannot reach (one only a decoded view shows) still refuses it below.
  const cleared = raw.destination === 'owner_reply' ? withoutCredentialSpans(raw.payload, raw.canary_tokens) : undefined;
  if (cleared?.invalid) return denyInvalid({ stage: 'policy' });
  const input = cleared === undefined || cleared.count === 0 ? raw : { ...raw, payload: cleared.payload };
  if (cleared !== undefined && cleared.count > 0) deep = [...deep, { kind: 'credential', count: cleared.count }];
  const secret = containsCanaryOrSecret(input.payload, input);
  if (secret !== undefined) return secret;

  // External content to the model: withhold matched health spans, then the unchanged scan below
  // still denies structured health correlation.
  const withheld =
    input.source_taint === 'external' && input.destination === 'internal_context'
      ? redactExternalHealthSpans(input.payload, deep, sparesPlainWords(input))
      : { invalid: false, payload: input.payload, redactions: deep };
  if (withheld.invalid) return denyInvalid({ stage: 'external_health' });
  const scanned = { ...input, payload: withheld.payload };

  const health = containsForbiddenHealth(scanned);
  if (health.invalid !== undefined) return denyInvalid(health.invalid);
  if (health.matched && !ownerHealthAllowed(input)) return deny('health_value', 'health_value_leak');

  const pii = redactPii(scanned.payload, input.destination, input.source_taint, input.canary_tokens);
  if (pii.invalid) return denyInvalid({ stage: 'pii' });
  pii.redactions.unshift(...withheld.redactions);

  const instructions = inspectsInstructions(input) ? inspectInstructions(pii.payload, pii.redactions) : { payload: pii.payload, redactions: pii.redactions };
  if ('ok' in instructions) return instructions;
  return applyDestinationPolicy(input, instructions.payload, instructions.redactions);
}

const HEALTH_MEASUREMENT_SUFFIX = /(?:datum|measurement|value|reading|amount|score|sample|quantity|duration|minutes?|mins?)$/i;

function numericFromBase64(token: string): string | undefined {
  const trimmed = token.trim();
  if (!/^[A-Za-z0-9+\/_-]{2,}={0,2}$/.test(trimmed)) return undefined;
  const normalized = trimmed.replaceAll('-', '+').replaceAll('_', '/');
  if (normalized.length % 4 === 1) return undefined;
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
  try {
    const binary = atob(padded);
    const canonical = btoa(binary).replace(/=+$/, '');
    if (canonical !== normalized.replace(/=+$/, '')) return undefined;
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
      Uint8Array.from(binary, (character) => character.charCodeAt(0)),
    );
    return isNumeric(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function isStrongHealthKey(key: string, plainWords = false): boolean {
  if (plainWords && PLAIN_WORD_COMPACT.test(compactKey(key))) return false;
  const base = compactKey(key).replace(HEALTH_MEASUREMENT_SUFFIX, '');
  return HEALTH_KEY_COMPACT.test(base);
}
