// Environment config. Read lazily so the server always boots.

import { readPortEnv, type EnvSource } from '@chrischall/mcp-utils';

/**
 * `BAND_WS_PORT`, or undefined when unset — then no port is passed to the
 * bridge, so `@fetchproxy/server` applies its own `FETCHPROXY_WS_PORT ?? 37149`
 * default (the fleet-shared concentrator port).
 */
export function readWsPort(env: EnvSource = process.env): number | undefined {
  return readPortEnv('BAND_WS_PORT', undefined, { env });
}
