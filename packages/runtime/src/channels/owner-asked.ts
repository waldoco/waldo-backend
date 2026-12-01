// Whether a tool call runs in a turn that has read outside text.
export const turnReadOutside = (ctx: Readonly<{ toolArgSourceTaint?: unknown }> | undefined): boolean => ctx?.toolArgSourceTaint === 'external';
// Whether the owner asked for a call in their own words: the turn was started by the owner's own message (the host sets
// ownerMessage only then), every part of it is their own words (a transcript of a file they sent may be someone else speaking,
// and a media note describes what someone else made), and the model has not flagged stranger content in the run as malicious.
// Reading someone else's words does not take the ask away; a flag does. Whether a call is what the owner asked is the model's call.
export const ownerAsked = (ctx: Readonly<{ ownerMessage?: Readonly<{ ownWordsOnly?: boolean }>; runOrigin?: unknown; flaggedMalicious?: () => boolean }> | undefined): boolean =>
  ctx?.ownerMessage?.ownWordsOnly === true && ctx.runOrigin === 'owner' && ctx.flaggedMalicious?.() !== true;
