// Prose readings of the health kinds revision 22 added (hourly totals and means, body measures, mobility, nutrition, audio). Each is
// a name tied to its number through a gap and, where the name is shared with ordinary life, the unit a measurement carries, so
// "water 500 ml" or "walking speed 1.3 m/s" is a reading and "the water bill is 40" is not. Blood pressure, glucose, heart rate
// and the other kinds already in the floor are not repeated here.
const NUMBER = String.raw`[+\-−]?\d+(?:[.,]\d+)?`;
const GAP = String.raw`(?:\s*(?:[:=~→]|\b(?:is|was|were|are|of|about|around|roughly|averag(?:e|es|ed|ing)|avg|only|just|at|now|reads?|reading|up\s+to|down\s+to)\b))*\s*`;
const SPEED = String.raw`m\s*\/\s*s|mph|km\s*\/\s*h|kph|(?:metres?|meters?)\s+per\s+second`;
const MASS = String.raw`kgs?|kilos?|kilograms?|lbs?|pounds?`;
const LENGTH = String.raw`cm|centimet(?:re|er)s?|m|metres?|meters?|ft|feet|in|inches`;
const ENERGY = String.raw`kcal|calories|cal`;
const GRAMS = String.raw`g|grams?`;
const PERCENT = String.raw`%|percent`;
const DEGREES = String.raw`°\s*[cf]?|degrees?(?:\s+[cf]\w*)?|celsius|fahrenheit`;
const DECIBELS = String.raw`dba?|db\s*\(\s*a\s*\)|decibels?`;
const MINUTES = String.raw`mins?|minutes?`;

const nameThenValue = (names: string, unit: string | null): RegExp => new RegExp(
  String.raw`\b(?:${names})\b${GAP}${NUMBER}${unit === null ? String.raw`(?![\d:])` : String.raw`\s*(?:${unit})(?![A-Za-z])`}`, 'i');
const valueThenName = (names: string, unit: string): RegExp => new RegExp(
  String.raw`\b(?:drank|had|logged|took|consumed|ate|walked|ran|rode|did)\s+(?:about\s+|around\s+)?${NUMBER}\s*(?:${unit})\s+(?:of\s+)?(?:${names})\b`, 'i');
// A name only the owner's own measure carries ("your height"), or one at the start of a sentence; "ceiling height 3 m" is not one.
const OWN = String.raw`(?:^|[\n.;!?:]\s*|\b(?:your|my|his|her|their|owner'?s|waldo'?s|body)\s+)`;

const ENTRIES: readonly (readonly [names: string, unit: string | null])[] = [
  [String.raw`basal\s+(?:energy|calories|kcal)|resting\s+energy`, ENERGY],
  [String.raw`total\s+(?:energy|calories)`, ENERGY],
  [String.raw`move\s+time|exercise\s+minutes`, MINUTES],
  [String.raw`stand\s+time|time\s+standing`, MINUTES],
  [String.raw`water(?:\s+intake)?|hydration`, String.raw`ml|millilit(?:re|er)s?|lit(?:re|er)s?|l|fl\s*oz|oz`],
  [String.raw`caffeine(?:\s+intake)?`, String.raw`mg|milligrams?`],
  [String.raw`fib(?:er|re)(?:\s+intake)?`, GRAMS],
  [String.raw`sugars?(?:\s+intake)?`, GRAMS],
  [String.raw`sodium(?:\s+intake)?|salt\s+intake`, String.raw`mg|milligrams?|g|grams?`],
  [String.raw`saturated\s+fat`, GRAMS],
  [String.raw`dietary\s+cholesterol|cholesterol\s+intake`, String.raw`mg|milligrams?`],
  [String.raw`walking\s+speed|walk(?:ing)?\s+pace`, SPEED],
  [String.raw`(?:walking\s+)?step\s+length`, LENGTH],
  [String.raw`walking\s+asymmetry`, PERCENT],
  [String.raw`(?:walking\s+)?double\s+support(?:\s+time)?`, PERCENT],
  [String.raw`running\s+speed|run\s+speed`, SPEED],
  [String.raw`cycling\s+speed`, SPEED],
  [String.raw`(?:average|avg|mean)\s+speed`, SPEED],
  [String.raw`(?:step|walking|running)\s+cadence`, String.raw`spm|steps\s*(?:per\s+minute|\/\s*min)`],
  [String.raw`(?:cycling|pedal(?:l)?ing)\s+cadence|cadence`, String.raw`rpm|revolutions?\s+per\s+minute`],
  [String.raw`(?:environmental|ambient)\s+(?:audio|noise|sound)(?:\s+level)?|noise\s+level`, DECIBELS],
  [String.raw`headphone\s+(?:audio|volume|level|exposure)(?:\s+level)?`, DECIBELS],
  [String.raw`physical\s+effort`, String.raw`mets?|kcal\s*\/\s*(?:hr?|h)\s*[\/·*]?\s*kg`],
  [String.raw`body\s+mass\s+index|bmi`, null],
  [String.raw`waist(?:\s+circumference|line)?`, LENGTH],
  [String.raw`bone\s+mass`, MASS],
  [String.raw`(?:total\s+)?body\s+water(?:\s+mass)?`, String.raw`${MASS}|${PERCENT}|lit(?:re|er)s?|l`],
  [String.raw`basal\s+metabolic\s+rate|bmr`, null],
  [String.raw`body\s+temp(?:erature)?`, DEGREES],
  [String.raw`basal\s+body\s+temp(?:erature)?|bbt`, DEGREES],
  [String.raw`a-?fib(?:rillation)?\s+burden|atrial\s+fibrillation\s+burden`, PERCENT],
  [String.raw`(?:6|six)[\s-]*minute\s+walk(?:\s+(?:test|distance))?`, String.raw`m|metres?|meters?|ft|feet`],
  [String.raw`walking\s+steadiness`, PERCENT],
  [String.raw`stair\s+(?:ascent|climbing|climb)\s+speed`, SPEED],
  [String.raw`stair\s+descent\s+speed`, SPEED],
  [String.raw`breathing\s+disturbances?`, String.raw`per\s+hour|\/\s*h(?:our|r)?`],
  [String.raw`uv\s+(?:exposure|index)`, null],
  [String.raw`(?:state\s+of\s+mind|mood)\s+valence|valence`, null],
  [String.raw`(?:workout\s+)?route`, String.raw`points?`],
  [String.raw`wheelchair\s+pushes`, null],
  [String.raw`alcoholic\s+drinks`, null],
  [String.raw`flights\s+(?:climbed|of\s+stairs)|stairs?\s+climbed`, null],
];

// Height reads only as the owner's own, and a count of flights or pushes or drinks as a number before its name.
const OWN_HEIGHT = new RegExp(String.raw`${OWN}height\b${GAP}${NUMBER}\s*(?:${LENGTH})(?![A-Za-z])`, 'i');
const COUNTED = String.raw`(?:wheelchair\s+pushes|alcoholic\s+drinks|flights?\s+(?:of\s+stairs\s+)?climbed|(?:workout\s+)?route\s+points)`;
const COUNT_FIRST = new RegExp(String.raw`\b${NUMBER}\s*${COUNTED}\b`, 'i');
const CLIMBED = new RegExp(String.raw`\bclimbed\s+${NUMBER}\s+flights\b`, 'i');
const INTAKE_NAMES = ENTRIES.slice(4, 11).map(([names]) => names).join('|');
const INTAKE_UNITS = String.raw`ml|millilit(?:re|er)s?|lit(?:re|er)s?|fl\s*oz|oz|mg|milligrams?|g|grams?`;

export const KIND_READINGS: readonly RegExp[] = [
  ...ENTRIES.map(([names, unit]) => nameThenValue(names, unit)),
  OWN_HEIGHT,
  COUNT_FIRST,
  CLIMBED,
  valueThenName(INTAKE_NAMES, INTAKE_UNITS),
];
