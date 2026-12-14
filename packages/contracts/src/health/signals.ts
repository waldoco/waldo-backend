import { healthSignalV1Schema } from '../app/health-ingest';

// The one list of the kinds of body data Waldo stores. The kinds themselves are the app contract's healthSignalV1Schema; this
// file adds what every other list needs to know about each kind, so the score engine, the database's closed lists, the read
// tool and the model's inventory all derive from, or are checked against, one place.
export type HealthSignal = (typeof healthSignalV1Schema.options)[number];

// How often a kind carries a value: one local hour, one night, one day, one session (a workout or a mindful session), or one
// reading at whatever time the device took it. An hourly kind is exactly the app contract's window signals.
export const HEALTH_SIGNAL_GRAINS = ['hour', 'night', 'day', 'session', 'reading'] as const;
export type HealthSignalGrain = (typeof HEALTH_SIGNAL_GRAINS)[number];

type Entry = Readonly<{ grain: HealthSignalGrain; words: string }>;
// words: how the model's inventory names the kind. Plain words, never a value.
export const HEALTH_SIGNALS = {
  sleep_duration: { grain: 'night', words: 'time asleep' },
  sleep_efficiency: { grain: 'night', words: 'sleep efficiency' },
  sleep_midpoint: { grain: 'night', words: 'sleep timing' },
  overnight_hrv: { grain: 'night', words: 'overnight heart rate variability' },
  resting_heart_rate: { grain: 'day', words: 'resting heart rate' },
  daylight_duration: { grain: 'hour', words: 'time in daylight' },
  movement_duration: { grain: 'hour', words: 'movement minutes' },
  heart_rate_window: { grain: 'hour', words: 'heart rate through the day' },
  hrv_window: { grain: 'hour', words: 'heart rate variability through the day' },
  spo2: { grain: 'reading', words: 'blood oxygen' },
  respiratory_rate: { grain: 'reading', words: 'breathing rate' },
  steps_window: { grain: 'hour', words: 'steps' },
  active_energy_window: { grain: 'hour', words: 'active energy' },
  workout: { grain: 'session', words: 'workouts' },
  wrist_temperature: { grain: 'night', words: 'wrist temperature' },
  walking_heart_rate_average: { grain: 'day', words: 'walking heart rate' },
  vo2_max: { grain: 'reading', words: 'cardio fitness' },
  heart_rate_recovery: { grain: 'reading', words: 'heart rate recovery after exercise' },
  mindful_duration: { grain: 'session', words: 'mindful minutes' },
  body_mass: { grain: 'reading', words: 'body weight' },
  body_fat_percentage: { grain: 'reading', words: 'body fat' },
  lean_body_mass: { grain: 'reading', words: 'lean body mass' },
  stand_hour: { grain: 'hour', words: 'stand hours' },
  nutrition: { grain: 'reading', words: 'food logged' },
  heart_rate_bins_window: { grain: 'hour', words: 'time in heart rate ranges through the day' },
  flights_climbed_window: { grain: 'hour', words: 'flights of stairs climbed' },
  basal_energy_window: { grain: 'hour', words: 'resting energy burned' },
  total_energy_window: { grain: 'hour', words: 'total energy burned' },
  move_time_window: { grain: 'hour', words: 'move minutes' },
  stand_time_window: { grain: 'hour', words: 'stand minutes' },
  wheelchair_pushes_window: { grain: 'hour', words: 'wheelchair pushes' },
  water_window: { grain: 'hour', words: 'water drunk' },
  caffeine_window: { grain: 'hour', words: 'caffeine' },
  fiber_window: { grain: 'hour', words: 'fibre eaten' },
  sugar_window: { grain: 'hour', words: 'sugar eaten' },
  sodium_window: { grain: 'hour', words: 'sodium eaten' },
  saturated_fat_window: { grain: 'hour', words: 'saturated fat eaten' },
  cholesterol_window: { grain: 'hour', words: 'cholesterol eaten' },
  alcoholic_drinks_window: { grain: 'hour', words: 'alcoholic drinks' },
  walking_speed_window: { grain: 'hour', words: 'walking speed' },
  walking_step_length_window: { grain: 'hour', words: 'walking step length' },
  walking_asymmetry_window: { grain: 'hour', words: 'walking asymmetry' },
  walking_double_support_window: { grain: 'hour', words: 'walking double support time' },
  running_speed_window: { grain: 'hour', words: 'running speed' },
  cycling_speed_window: { grain: 'hour', words: 'cycling speed' },
  speed_window: { grain: 'hour', words: 'speed' },
  steps_cadence_window: { grain: 'hour', words: 'step cadence' },
  cycling_cadence_window: { grain: 'hour', words: 'cycling cadence' },
  environmental_audio_window: { grain: 'hour', words: 'environmental noise' },
  headphone_audio_window: { grain: 'hour', words: 'headphone volume' },
  physical_effort_window: { grain: 'hour', words: 'physical effort' },
  height: { grain: 'reading', words: 'height' },
  body_mass_index: { grain: 'reading', words: 'body mass index' },
  waist_circumference: { grain: 'reading', words: 'waist size' },
  bone_mass: { grain: 'reading', words: 'bone mass' },
  body_water_mass: { grain: 'reading', words: 'body water' },
  basal_metabolic_rate: { grain: 'reading', words: 'resting metabolic rate' },
  body_temperature: { grain: 'reading', words: 'body temperature' },
  basal_body_temperature: { grain: 'reading', words: 'basal body temperature' },
  blood_glucose: { grain: 'reading', words: 'blood glucose' },
  atrial_fibrillation_burden: { grain: 'reading', words: 'atrial fibrillation burden' },
  six_minute_walk_distance: { grain: 'reading', words: 'six-minute walk distance' },
  walking_steadiness: { grain: 'reading', words: 'walking steadiness' },
  stair_ascent_speed: { grain: 'reading', words: 'stair climbing speed' },
  stair_descent_speed: { grain: 'reading', words: 'stair descent speed' },
  breathing_disturbances: { grain: 'reading', words: 'breathing disturbances' },
  uv_exposure: { grain: 'reading', words: 'UV exposure' },
  blood_pressure: { grain: 'reading', words: 'blood pressure' },
  health_alert: { grain: 'reading', words: 'health alerts from the watch' },
  ecg: { grain: 'reading', words: 'ECG results' },
  state_of_mind: { grain: 'reading', words: 'state of mind logged' },
  workout_route: { grain: 'session', words: 'workout routes' },
  provider_recovery: { grain: 'night', words: "WHOOP's own recovery score" },
  provider_day_strain: { grain: 'day', words: "WHOOP's own day strain" },
  provider_sleep_need: { grain: 'night', words: 'the sleep WHOOP said a night needed' },
  provider_sleep_performance: { grain: 'night', words: "WHOOP's own sleep performance" },
  provider_sleep_consistency: { grain: 'night', words: "WHOOP's own sleep consistency" },
  nap: { grain: 'session', words: 'naps' },
  skin_temperature: { grain: 'night', words: 'skin temperature in sleep' },
  max_heart_rate: { grain: 'reading', words: 'maximum heart rate estimate' },
} as const satisfies Readonly<Record<HealthSignal, Entry>>;

export const HEALTH_SIGNAL_NAMES = healthSignalV1Schema.options;

// What a score names in a pillar's used signals, and the stored kinds each name stands on. The database's derived-row writer
// admits exactly these names, so a name joins here and in the writer's migration together; calendar, tasks and messages are
// demand the owner's connected apps give, not body data, so they stand on no stored kind.
export const HEALTH_SCORE_INPUTS = {
  sleep: ['sleep_duration'],
  hrv: ['overnight_hrv'],
  resting_heart_rate: ['resting_heart_rate'],
  sleep_midpoint: ['sleep_midpoint'],
  daylight: ['daylight_duration'],
  movement: ['movement_duration'],
  steps: ['steps_window'],
  stress: ['heart_rate_window', 'hrv_window'],
  calendar: [],
  tasks: [],
  messages: [],
  physical_load: ['active_energy_window', 'movement_duration', 'workout'],
} as const satisfies Readonly<Record<string, readonly HealthSignal[]>>;
export type HealthScoreInput = keyof typeof HEALTH_SCORE_INPUTS;
export const HEALTH_SCORE_INPUT_NAMES = Object.keys(HEALTH_SCORE_INPUTS) as readonly HealthScoreInput[];
