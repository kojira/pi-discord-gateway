import { vi } from 'vitest';

// vi.waitFor gives up after 1 second by default, which a loaded CI runner can exceed.
// It still returns as soon as the condition holds; explicit timeouts are unchanged.
const waitFor = vi.waitFor;
vi.waitFor = (callback, options) =>
  waitFor(callback, typeof options === 'number' ? options : { timeout: 10_000, ...options });
