// The owner object's copy of the consent ledger's health model-use row (contract app/contacts-location.ts). Every read of
// the owner's health by a run (the inventory line and each health tool call) goes through healthModelUse, so a withdrawal
// stops reads at the next call. The ledger route writes off here before it withdraws, so a withdrawal never leaves this
// copy on (fail closed); a grant is copied after the ledger takes it.
export const HEALTH_MODEL_USE_KEY = 'consent_health_model_use_v1';
type Kv = Readonly<{ get<T>(key: string): T | undefined; put(key: string, value: unknown): void }>;
export type HealthModelUse = Readonly<{ consent: 'on' | 'off' | 'unasked'; readable: boolean }>;

// readable: whether a run may read health now. Never asked means off (owner ruling, 30 November): onboarding asks once per
// health source, one tap each, and an existing owner is asked on their next app open. Sharing body data with the app is not
// a yes to Waldo reading it.
export const healthModelUse = (kv: Kv, _now?: number): HealthModelUse => {
  const held = kv.get<unknown>(HEALTH_MODEL_USE_KEY);
  if (held === true) return { consent: 'on', readable: true };
  if (held === false) return { consent: 'off', readable: false };
  return { consent: 'unasked', readable: false };
};
export const setHealthModelUse = (kv: Kv, on: boolean): void => { kv.put(HEALTH_MODEL_USE_KEY, on); };
