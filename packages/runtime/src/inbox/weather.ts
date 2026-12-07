import { inboxDedupeKey, weatherConditionSchema, type InboxFactInput } from '@waldo/contracts';
import type { WeatherKit } from '../connectors/weatherkit';
import { newestPlace, type WeatherPlaceBook } from '../tools/live/weather';

// The weather producer: today's forecast at the owner's place as one weather fact (rulings: weather is a fact, beside
// location). Keyed on place and day, so a re-read the same day is a duplicate; a changed forecast later the same day is not
// re-sent. The cell is the coarse geohash the device-place store already holds; nothing finer is read.
export const weatherFact = async (weather: WeatherKit, input: Readonly<{ cell: string; place: string; timezone: string; now: number }>): Promise<InboxFactInput | null> => {
  const forecast = await weather.forecast(input.cell, input.timezone);
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: input.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(input.now));
  const today = forecast?.days.find(entry => entry.date === day) ?? forecast?.days[0];
  // The condition is the provider's own code, a single word; anything else is provider text and never enters a fact.
  if (!forecast || !today || !weatherConditionSchema.safeParse(today.condition).success) return null;
  const rain = today.precipitation_chance !== undefined ? `, ${Math.round(today.precipitation_chance * (today.precipitation_chance <= 1 ? 100 : 1))}% chance of rain` : '';
  const summary = `${today.condition}, ${Math.round(today.low_c)}–${Math.round(today.high_c)}°C, UV up to ${Math.round(today.uv_max)}${rain}${today.sunset ? `, sunset ${today.sunset}` : ''}`;
  return { dedupe_key: inboxDedupeKey.weather(input.place, day), occurred_at: input.now, body: { kind: 'weather', place: input.place.slice(0, 200), summary: summary.slice(0, 300), for_hour: day } };
};

// The weather fact for where the owner's phone was placed most recently, read with the weather purpose, which the database grants
// only while storage, model use and provider look-up are all granted. A refused read, no place, or a place the OS could not name
// gives no fact: the cell never stands in for a name.
export const placeWeatherFact = async (book: WeatherPlaceBook, weather: WeatherKit, now: number): Promise<InboxFactInput | null> => {
  const places = ((await book.places()) as { places?: unknown } | null)?.places;
  const placed = Array.isArray(places) ? newestPlace(places) : null;
  const name = placed && (placed.place.locality ?? placed.place.region ?? placed.place.country);
  return placed && name ? weatherFact(weather, { cell: placed.place.cell, place: name, timezone: placed.timezone, now }) : null;
};
