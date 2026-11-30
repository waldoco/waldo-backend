import { IMPORT_SOURCES, type ImportSource } from '@waldo/contracts';

// A claim brought in from another assistant's chat export names it in its source_ref: import:<source>:<digest>:<conversation>.
// The digest is the uploaded file's own, so the same export uploaded again is the same import; the conversation is the
// export's own id, never content.
const PREFIX = 'import:';
export const IMPORT_SOURCE_NAMES: Readonly<Record<ImportSource, string>> = { chatgpt: 'ChatGPT', claude: 'Claude', notes: 'own notes', gemini: 'Gemini', grok: 'Grok' };
// A memory or notes file is one document; its conversation id is this, so the claim's ref says it came from the file.
export const DOCUMENT_ID = 'document';
const DOCUMENT_LABEL: Readonly<Record<ImportSource, string>> = { chatgpt: 'ChatGPT memory', claude: 'Claude memory', notes: 'own notes', gemini: 'Gemini memory', grok: 'Grok memory' };
export const importRef = (source: ImportSource, digest: string, conversationId: string): string => `${PREFIX}${source}:${digest}:${conversationId}`;
export const importSourceOf = (ref: string | null | undefined): ImportSource | null => {
  if (!ref?.startsWith(PREFIX)) return null;
  const source = ref.slice(PREFIX.length).split(':')[0];
  return (IMPORT_SOURCES as readonly string[]).includes(source ?? '') ? source as ImportSource : null;
};

// An imported claim's evidence names the export, which is how the app shows that it was imported, and carries the owner's
// quote. A forget reads the quote back from it, so it is barred and hidden with the claim's text.
const evidenceLead = (source: ImportSource, document = false) => document ? `the owner in their ${DOCUMENT_LABEL[source]}: "` : `the owner in their ${IMPORT_SOURCE_NAMES[source]} export: "`;
export const importEvidence = (source: ImportSource, quote: string, document = false): string => `${evidenceLead(source, document)}${quote}"`;
export const importedQuote = (claim: Readonly<{ source_ref?: string | null; evidence: string }>): string | null => {
  const source = importSourceOf(claim.source_ref);
  const lead = source && evidenceLead(source, claim.source_ref?.endsWith(`:${DOCUMENT_ID}`) === true);
  if (!lead || !claim.evidence.startsWith(lead)) return null;
  // A confirm appends ` | confirmed: ...` after the closing quote mark; the quote itself may hold quote marks.
  const rest = claim.evidence.slice(lead.length), end = rest.indexOf('" | ');
  const quote = end !== -1 ? rest.slice(0, end) : rest.endsWith('"') ? rest.slice(0, -1) : '';
  return quote || null;
};
