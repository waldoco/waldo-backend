// The system text of an OpenAI body read whole. The adapter sends what every owner shares as `instructions` and the owner's own
// part as the first developer message, so each can end a cached prefix; a test about what the model is told reads them as one.
export const wholeSystem = <T extends Readonly<{ instructions?: string; input?: unknown }>>(body: T): T => {
  const [first, ...rest] = Array.isArray(body.input) ? body.input as { role?: string; content?: unknown }[] : [];
  if (first?.role !== 'developer' || !Array.isArray(first.content)) return body;
  return { ...body, instructions: `${body.instructions ?? ''}\n\n${(first.content as { text: string }[]).map(part => part.text).join('')}`, input: rest };
};
