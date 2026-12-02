import { describe, expect, it } from 'vitest';
import { OWNER_TEXT_INBOUND_MAX_CHARS } from '@waldo/contracts';
import { APP_SEND_TEXT_MAX_CHARS } from '../../contracts/src/app/core';

// The app contract keeps its own copy of the bound (that directory imports nothing outside it); it is the same as every surface's.
describe('the app message bound', () => {
  it('is the bound every other surface takes', () => { expect(APP_SEND_TEXT_MAX_CHARS).toBe(OWNER_TEXT_INBOUND_MAX_CHARS); });
});
