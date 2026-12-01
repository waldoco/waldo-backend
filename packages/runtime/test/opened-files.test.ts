// The files a model opens from the owner's workspace ride on the rest of that one turn, within what one request takes.
import { LLM_ATTACHMENTS_MAX, type LLMAttachment } from '@waldo/contracts';
import { expect, it } from 'vitest';
import { ATTACHED_BYTES_PER_REQUEST, openedFilesBook } from '../src/channels/opened-files';

const file = (name: string): LLMAttachment => ({ kind: 'file', mime_type: 'application/pdf', filename: name, data_base64: 'JVBERi0=' });

it('attaches what the model opened after the turn\'s own files, once each, and forgets it when the next turn starts', () => {
  const book = openedFilesBook();
  book.start(1);
  expect(book.open('a:1', file('a.pdf'))).toBe('attached');
  expect(book.open('a:1', file('a.pdf'))).toBe('attached');
  expect(book.with([file('own.pdf')]).map(f => f.filename)).toEqual(['own.pdf', 'a.pdf']);
  book.start(0);
  expect(book.with([])).toEqual([]);
});

it('opens three files in one turn: "compare these three PDFs" is not refused by a count', () => {
  const book = openedFilesBook();
  book.start(0);
  for (const name of ['q1', 'q2', 'q3']) expect(book.open(`${name}:1`, file(`${name}.pdf`))).toBe('attached');
  expect(book.with([]).map(f => f.filename)).toEqual(['q1.pdf', 'q2.pdf', 'q3.pdf']);
});

it('promises a file only where it fits what one request takes: by encoded size, with the turn\'s own files counted', () => {
  const big = (name: string, chars: number): LLMAttachment => ({ ...file(name), data_base64: 'A'.repeat(chars) });
  const book = openedFilesBook();
  book.start(1, ATTACHED_BYTES_PER_REQUEST - 100);
  expect(book.open('large:1', big('large.pdf', 200))).toBe('limit_reached');
  expect(book.open('small:1', big('small.pdf', 100))).toBe('attached');
  book.start(0);
  expect(book.open('half:1', big('half.pdf', ATTACHED_BYTES_PER_REQUEST / 2))).toBe('attached');
  expect(book.open('half:2', big('half2.pdf', ATTACHED_BYTES_PER_REQUEST / 2 + 1))).toBe('limit_reached');
  // The request schema's own bound still holds.
  book.start(LLM_ATTACHMENTS_MAX - 1);
  expect(book.open('g:1', file('g.pdf'))).toBe('attached');
  expect(book.open('g:2', file('h.pdf'))).toBe('limit_reached');
  expect(book.with(Array.from({ length: LLM_ATTACHMENTS_MAX - 1 }, (_, i) => file(`own-${i}.pdf`)))).toHaveLength(LLM_ATTACHMENTS_MAX);
});
