// An OpenAI body as a test about what the model is told reads it. For its cache the adapter sends what every owner shares as
// `instructions`, the owner's own part as the first developer message, and marks where a cached prefix may end; here the
// system text is whole again, the marks are gone, and one plain user message is a plain string.
type Item = Readonly<{ role?: string; content?: unknown }>;
type Part = Readonly<{ type?: string; text?: string }>;
const plain = (item: Item): Item => {
  const [part, ...more] = Array.isArray(item.content) ? item.content as Part[] : [];
  return item.role === 'user' && part?.type === 'input_text' && more.length === 0 ? { ...item, content: part.text } : item;
};
export const wholePrompt = <T extends Readonly<{ instructions?: string; input?: unknown }>>(body: T): T => {
  const [first, ...rest] = Array.isArray(body.input) ? body.input as Item[] : [];
  if (first?.role !== 'developer' || !Array.isArray(first.content)) return body;
  const input = rest.map(plain);
  return { ...body, instructions: `${body.instructions ?? ''}\n\n${(first.content as Part[]).map(part => part.text).join('')}`,
    input: input.length === 1 && input[0]!.role === 'user' && typeof input[0]!.content === 'string' ? input[0]!.content : input };
};
