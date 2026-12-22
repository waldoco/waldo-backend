// A model request without the owner's card. A forget does not reach the memory files yet (owner ruling, 1 December 2026), so a
// forget proof reads everything else the model was sent. It takes the request as text or as JSON.
export const withoutCard = (request: string): string => request.replace(/<profile revision=[\s\S]*?<\/profile>/g, '');
