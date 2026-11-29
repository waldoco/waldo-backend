// Rate limit for the new app endpoints (contacts, location, app sync), keyed per owner and endpoint, on Cloudflare's
// Rate Limiting binding (the same kind as RESPONSIBILITY_RATE_LIMITER). A refusal is a 429 with Retry-After; a limiter
// that errors fails closed for these writes.
export type Limiter = Readonly<{ limit(input: Readonly<{ key: string }>): Promise<Readonly<{ success: boolean }>> }>;
export const NEW_ENDPOINTS = ['contacts_upload', 'location_upload', 'phone_context_consent', 'app_sync'] as const;
export type NewEndpoint = (typeof NEW_ENDPOINTS)[number];

export const rateLimited = async (limiter: Limiter | undefined, endpoint: NewEndpoint, ownerId: string): Promise<Response | null> => {
  let allowed = false;
  try { allowed = limiter ? (await limiter.limit({ key: `${endpoint}:${ownerId}` })).success : false; } catch { allowed = false; }
  return allowed ? null : Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'retry-after': '60' } });
};
