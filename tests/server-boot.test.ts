/**
 * End-to-end boot guard (the fleet kit's `defineServerBootSuite`): the npm bin
 * boots with `node_modules`, and the `.mcpb` bundle — copied ALONE into an
 * empty temp dir — boots WITHOUT them; both must answer `tools/list`. Neither
 * has a BAND session, which proves the deferred-config-error pattern end to
 * end.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { defineServerBootSuite } from '@chrischall/mcp-utils/test';

// A throwaway HOME, so a boot never reads or writes the developer's real
// fetchproxy identity / pairing (bridge.start() loads it at boot).
const home = mkdtempSync(join(tmpdir(), 'band-boot-home-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

defineServerBootSuite({
  root: join(import.meta.dirname, '..'),
  // A floor, never the exact count; the manifest roster test owns the list.
  minTools: 19,
  mustInclude: ['band_healthcheck', 'band_list_bands'],
  env: { HOME: home },
});
