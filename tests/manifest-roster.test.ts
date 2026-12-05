/**
 * `manifest.json`'s `tools` array is what an `.mcpb` host shows the user — and
 * nothing else reads it, so a tool missing from it is callable by name, boots
 * fine, and is simply never offered. Guard the roster in BOTH directions
 * against the REAL registrars (the same list `src/index.ts` registers), and
 * keep the README's tools table honest the same way.
 */

import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { checkManifestRoster, listRegisteredTools } from '@chrischall/mcp-utils/test';
import { BandClient } from '../src/client.js';
import { TOOL_REGISTRARS } from '../src/tools/index.js';

// Registration only: a client whose bridge seams refuse, so nothing can reach the network.
const offlineClient = new BandClient({
  readCookies: () => Promise.reject(new Error('offline')),
  fetchGetKey: () => Promise.reject(new Error('offline')),
  fetchImpl: () => Promise.reject(new Error('offline')),
});

describe('manifest.json tool roster', () => {
  it('lists exactly the registered tools, and so does the README (no tool missing, none stale)', async () => {
    const registered = await listRegisteredTools(TOOL_REGISTRARS.map((register) => (server: Parameters<typeof register>[0]) => register(server, offlineClient)));
    expect(checkManifestRoster({ root: join(import.meta.dirname, '..'), registered, readme: true, prefix: 'band' })).toEqual([]);
  });
});
