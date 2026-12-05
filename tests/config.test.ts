import { describe, expect, it } from 'vitest';
import { readWsPort } from '../src/config.js';

describe('readWsPort', () => {
  it('is undefined when BAND_WS_PORT is unset, so @fetchproxy/server applies FETCHPROXY_WS_PORT ?? 37149', () => {
    expect(readWsPort({})).toBeUndefined();
  });

  it('honours BAND_WS_PORT', () => {
    expect(readWsPort({ BAND_WS_PORT: '40001' })).toBe(40_001);
  });
});
