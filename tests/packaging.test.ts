import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPackaging, checkReleaseFiles } from '@chrischall/mcp-utils/test';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p: string) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));
const readText = (p: string) => readFileSync(join(ROOT, p), 'utf8');

// These only fail once a tag exists (npm provenance validates repository.url,
// the registry validates the scoped name), so assert them up front.
describe('packaging', () => {
  const pkg = read('package.json');

  it('meets the fleet packaging invariants (package.json, plugin, .mcp.json, server.json, manifest schema)', () => {
    expect(checkPackaging({ root: ROOT, requireFiles: ['.claude-plugin', '.mcp.json', 'manifest.json', 'server.json'] })).toEqual([]);
  });

  it('every version-bearing file agrees with package.json and is bumped by release-please', () => {
    expect(checkReleaseFiles({ root: ROOT, versionFiles: ['src/version.ts'] })).toEqual([]);
  });

  it('publishes as @chrischall/band-mcp with one unscoped bin pointing at the tsc entry', () => {
    expect(pkg.name).toBe('@chrischall/band-mcp');
    expect(pkg.repository?.url).toBe('git+https://github.com/chrischall/band-mcp.git');
    expect(pkg.bin).toEqual({ 'band-mcp': 'dist/index.js' });
  });

  it('the plugin ships the skills and launches the published package', () => {
    expect(read('.claude-plugin/plugin.json').skills).toBe('./skills/');
    expect(read('.mcp.json').mcpServers.band.args).toEqual(['-y', pkg.name]);
  });

  it('stays 0.x on breaking changes', () => {
    // Config only — never pin the manifest version here: release PRs bump it.
    expect(read('release-please-config.json').packages['.']['bump-minor-pre-major']).toBe(true);
  });

  it('mint.yaml keeps the bridge identity across restarts and declares the env it reads', () => {
    const mint = readText('mint.yaml');
    expect(mint).toMatch(/slug: band\n/);
    expect(mint).toMatch(/dataDir:\s*true/);
    for (const name of ['BAND_WS_PORT', 'BAND_DEBUG', 'MCP_CONFIRM_MODE', 'MCP_CONFIRM_ELICITATION']) {
      expect(mint, name).toMatch(new RegExp(`- name: ${name}\\n`));
    }
    // The process dials only the fixed BAND API host.
    expect(mint).toMatch(/^egress:\n\s+allow:\n\s+- api-us\.band\.us\n/m);
  });

  it('the .mcpb exposes every env var mint.yaml declares as an optional user_config setting', () => {
    const manifest = read('manifest.json');
    const env = manifest.server.mcp_config.env as Record<string, string>;
    const declared = [...readText('mint.yaml').matchAll(/^ {2}- name: (\w+)$/gm)].map((m) => m[1]!);
    expect(declared.length).toBeGreaterThan(0);
    expect(Object.keys(env).sort()).toEqual([...declared].sort());
    for (const [name, value] of Object.entries(env)) {
      const key = /^\$\{user_config\.(\w+)\}$/.exec(value)?.[1];
      expect(key, name).toBeDefined();
      const setting = manifest.user_config[key!];
      expect(setting, `${name} → user_config.${key}`).toBeDefined();
      expect(setting.required, name).toBe(false);
      expect(String(setting.description), name).toMatch(/\S/);
    }
  });

  it('mint.yaml summary fits the catalog limit (200 UTF-16 units) and ends a sentence', () => {
    // `summary: >-` is a folded scalar: its indented lines join with spaces.
    const block = readText('mint.yaml').match(/^summary: >-\n((?: {2}.*\n)+)/m);
    expect(block, 'summary must be a folded >- scalar').not.toBeNull();
    const summary = block![1]
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .join(' ');
    expect(summary.length).toBeLessThanOrEqual(200);
    expect(summary).toMatch(/[.!?]$/);
  });

  it('the vitest pair is grouped first in dependabot so a major never splits it', () => {
    const dependabot = readText('.github/dependabot.yml');
    const groups = dependabot.slice(dependabot.indexOf('groups:'));
    expect(groups.indexOf('vitest:')).toBeGreaterThan(-1);
    expect(groups.indexOf('vitest:')).toBeLessThan(groups.indexOf('dev-dependencies:'));
    expect(groups).toMatch(/- "@vitest\/coverage-v8"/);
  });
});
