/**
 * Truthful annotations and context-group hints on every tool, read off the
 * REGISTERED config (the wire), not a hand-kept list. The fleet rules come
 * from the /test kit; this file keeps BAND's own decisions (the intent table,
 * the download and write specifics).
 */

import { beforeAll, describe, expect, it } from 'vitest';
import {
  annotationProblems,
  expectMintHintContract,
  listRegisteredTools,
  mintHintReport,
  type ListedTool,
} from '@chrischall/mcp-utils/test';
import { BandClient } from '../src/client.js';
import { TOOL_REGISTRARS } from '../src/tools/index.js';

let tools: ListedTool[];

beforeAll(async () => {
  const client = new BandClient({
    readCookies: () => Promise.reject(new Error('offline')),
    fetchGetKey: () => Promise.reject(new Error('offline')),
    fetchImpl: () => Promise.reject(new Error('offline')),
  });
  tools = await listRegisteredTools(TOOL_REGISTRARS.map((register) => (server: Parameters<typeof register>[0]) => register(server, client)));
});

const tool = (name: string) => tools.find((t) => t.name === name)!;

/** The intent every tool declares — this table is the decision (healthcheck has none). */
const EXPECTED_INTENT: Record<string, string> = {
  band_list_bands: 'lookup',
  band_get_band: 'lookup',
  band_list_members: 'lookup',
  band_list_posts: 'whats-new',
  band_get_post: 'lookup',
  band_list_comments: 'lookup',
  band_list_notices: 'whats-new',
  band_search_posts: 'lookup',
  band_list_events: 'whats-on',
  band_get_event: 'lookup',
  band_list_chats: 'lookup',
  band_get_chat: 'lookup',
  band_get_chat_messages: 'lookup',
  band_list_files: 'lookup',
  band_download_file: 'lookup',
  band_whats_new: 'whats-new',
  band_create_post: 'send',
  band_create_comment: 'send',
};

function byIntent(table: Record<string, string>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [name, intent] of Object.entries(table)) (out[intent] ??= []).push(name);
  for (const names of Object.values(out)) names.sort();
  return out;
}

describe('tool annotations', () => {
  it('registers the read surface, the download and the two writes', () => {
    expect(tools.map((t) => t.name).sort()).toEqual([...Object.keys(EXPECTED_INTENT), 'band_healthcheck'].sort());
  });

  it('every tool meets the fleet annotation rules', () => {
    expect(annotationProblems(tools)).toEqual([]);
  });

  it('every tool but the healthcheck has a title, openWorldHint and a real description', () => {
    for (const t of tools) {
      expect(t.description?.length ?? 0, t.name).toBeGreaterThan(40);
      if (t.name === 'band_healthcheck') continue;
      expect(t.annotations?.openWorldHint, t.name).toBe(true);
      expect(typeof t.annotations?.title, t.name).toBe('string');
    }
  });

  it('publishes _meta.mint in the family domain with the expected intents', () => {
    expectMintHintContract(tools, { prefix: 'band', domain: 'family' });
    const report = mintHintReport(tools, { prefix: 'band' });
    const sorted = Object.fromEntries(Object.entries(report.byIntent).map(([k, v]) => [k, [...v].sort()]));
    expect(sorted).toEqual(byIntent(EXPECTED_INTENT));
  });

  it('band_list_events names its own date arguments in `when`', () => {
    expect((tool('band_list_events')._meta as { mint?: { when?: unknown } } | undefined)?.mint?.when).toEqual({ start: 'from', end: 'to' });
  });
});

describe('band_download_file', () => {
  it('writes only a local file: not read-only, never destructive (it never overwrites)', () => {
    const t = tool('band_download_file');
    expect(t.annotations?.readOnlyHint).toBe(false);
    expect(t.annotations?.destructiveHint).toBe(false);
  });
});

describe('write tools', () => {
  it('are not read-only, not destructive, and carry the confirm flow in the description', () => {
    for (const name of ['band_create_post', 'band_create_comment']) {
      const t = tool(name);
      expect(t.annotations?.readOnlyHint, name).toBe(false);
      expect(t.annotations?.destructiveHint, name).toBe(false);
      expect(t.description, name).toMatch(/confirmToken/);
    }
  });
});
