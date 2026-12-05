import { afterEach, describe, expect, it } from 'vitest';
import { textOf, type TestHarness } from '@chrischall/mcp-utils/test';
import { registerChatTools } from '../src/tools/chats.js';
import { bounds, fakeSocket, msg } from './chat-fakes.js';
import { bandSessionJwt, ok, toolHarness, untrustedPayload } from './helpers.js';

let harness: TestHarness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const sync = ok({
  channel: {
    channel_id: 'CHAN1',
    name: 'sample channel',
    participants: [
      { user_no: 100, name: 'sample name A' },
      { user_no: 101, name: 'sample name B' },
    ],
  },
});

async function call(args: Record<string, unknown>, script: unknown[], socket: ReturnType<typeof fakeSocket>) {
  await harness?.close();
  const t = await toolHarness(registerChatTools, script, {
    cookies: async () => ({ band_session: bandSessionJwt(86_400, { userNo: 4242 }) }),
    openChatSocket: socket.open,
  });
  harness = t.harness;
  const result = await t.harness.callTool('band_get_chat_messages', args);
  return { result, sent: t.sent };
}

const iso = (ms: number) => new Date(ms).toISOString();

describe('band_get_chat_messages', () => {
  it('reads the newest messages oldest→newest with sender names, and a cursor to page back', async () => {
    const messages = Array.from({ length: 80 }, (_, i) => msg(i + 1));
    const socket = fakeSocket({ script: { 5003: bounds(1, 80) }, messages });
    const { result, sent } = await call({ channel_id: 'CHAN1' }, [sync], socket);
    expect(sent[0]!.path).toBe('/v2.0.3/sync_chat_channel');
    expect(sent[0]!.query.get('channel_id')).toBe('CHAN1');
    const p = untrustedPayload<Any>(result);
    expect(p.channel_id).toBe('CHAN1');
    expect(p.name).toBe('sample channel');
    expect(p.messages).toHaveLength(50);
    expect(p.messages[0]).toEqual({
      message_no: 31,
      message_id: 9031,
      from: 'sample name B',
      text: 'message 31',
      created_at: iso(1_794_000_000_000 + 31 * 60_000),
    });
    expect(p.messages.at(-1).message_no).toBe(80);
    expect(p.next_before).toBe(31);
    expect(p.oldest_message_no).toBe(1);
    expect(p.latest_message_no).toBe(80);
  });

  it('`before` + `limit` page back; the oldest page has no next_before', async () => {
    const messages = Array.from({ length: 10 }, (_, i) => msg(i + 1));
    const socket = fakeSocket({ script: { 5003: bounds(1, 10) }, messages });
    const { result } = await call({ channel_id: 'CHAN1', before: 4, limit: 5 }, [sync], socket);
    const p = untrustedPayload<Any>(result);
    expect(p.messages.map((m: Any) => m.message_no)).toEqual([1, 2, 3]);
    expect(p.next_before).toBeUndefined();
  });

  it('labels non-text messages: files (with the id to download), photos, system events, hidden ones', async () => {
    const messages = [
      msg(1, {
        messageTypeCode: 101,
        userNo: 0,
        content: '',
        extras: JSON.stringify({ inviter: { name: 'sample name A' }, invitees: [{ name: 'sample name B' }, { name: 'sample name C' }] }),
      }),
      msg(2, { messageTypeCode: 52, content: '', extras: JSON.stringify({ file: { file_name: 'Fees.pdf', id: 'f1', file_size: 1234 } }) }),
      msg(3, { messageTypeCode: 11, content: '', extras: JSON.stringify({ photo: { url: 'https://example.invalid/p.jpg' } }) }),
      msg(4, { messageTypeCode: 17, content: 'two pics', extras: JSON.stringify({ photos: [{ photo_url: 'https://example.invalid/a.jpg' }, { nothing: 1 }] }) }),
      msg(5, { messageStatusType: 'HIDDEN', content: 'secret' }),
      msg(6, { messageTypeCode: 102, userNo: 100, content: '' }),
      msg(7, { messageTypeCode: 999, extras: 'not json', userNo: 555 }),
      msg(8, { messageTypeCode: 52, content: '', extras: JSON.stringify({ file_name: 'Flat.pdf', file_size: 9 }) }),
      msg(9, { messageTypeCode: 101, userNo: 0, content: '', extras: '{}' }),
      msg(10, { messageTypeCode: 52, content: '', extras: JSON.stringify({ file: { name: 'Alt.pdf', size: 3 } }) }),
      msg(11, { extras: 'null', userNo: 102 }),
    ];
    const socket = fakeSocket({ script: { 5003: bounds(1, 11) }, messages });
    const nameless = ok({ channel: { participants: [{ user_no: 100, name: 'sample name A' }, { user_no: 101, name: 'sample name B' }, { user_no: 102 }] } });
    const { result } = await call({ channel_id: 'CHAN1' }, [nameless], socket);
    const m = untrustedPayload<Any>(result).messages;
    expect(m[0]).toMatchObject({ message_no: 1, kind: 'invite', text: 'sample name A invited sample name B, sample name C' });
    expect(m[0].from).toBeUndefined();
    expect(m[1]).toMatchObject({ message_no: 2, message_id: 9002, kind: 'file', file: { title: 'Fees.pdf', file_size: 1234 } });
    expect(m[1].text).toBeUndefined();
    expect(m[2]).toMatchObject({ kind: 'photo', photos: ['https://example.invalid/p.jpg'] });
    expect(m[3]).toMatchObject({ kind: 'photo_list', text: 'two pics', photos: ['https://example.invalid/a.jpg'] });
    expect(m[4]).toMatchObject({ status: 'hidden' });
    expect(m[4].text).toBeUndefined();
    expect(m[5]).toMatchObject({ kind: 'quit', from: 'sample name A', text: 'sample name A left the chat' });
    expect(m[6]).toMatchObject({ kind: 'type_999', from: 'user 555', text: 'message 7' });
    expect(m[7]).toMatchObject({ kind: 'file', file: { title: 'Flat.pdf', file_size: 9 } });
    expect(m[8]).toMatchObject({ kind: 'invite' });
    expect(m[8].text).toBeUndefined();
    expect(m[9]).toMatchObject({ kind: 'file', file: { title: 'Alt.pdf', file_size: 3 } });
    expect(m[10]).toMatchObject({ from: 'user 102', text: 'message 11' });
  });

  it('full keeps every field, extras parsed', async () => {
    const socket = fakeSocket({ script: { 5003: bounds(1, 1) }, messages: [msg(1, { extras: '{"language":"en"}' })] });
    const { result } = await call({ channel_id: 'CHAN1', view: 'full' }, [sync], socket);
    const p = untrustedPayload<Any>(result);
    expect(p.messages[0]).toMatchObject({ messageNo: 1, extras: { language: 'en' }, content: 'message 1' });
    expect(p.channel.participants).toHaveLength(2);
    expect(p.lowest).toBe(1);
  });

  it('an empty channel, or a channel sync without participants, still answers', async () => {
    const socket = fakeSocket({ script: { 5003: bounds(1, 0) } });
    const { result } = await call({ channel_id: 'CHAN1' }, [ok({})], socket);
    expect(untrustedPayload<Any>(result)).toEqual({ channel_id: 'CHAN1', messages: [], oldest_message_no: 1, latest_message_no: 0 });
  });

  it('a chat-server failure is a tool error', async () => {
    const socket = fakeSocket({ script: { 5003: { retCode: 500, retMsg: 'boom' } } });
    const { result } = await call({ channel_id: 'CHAN1' }, [sync], socket);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/boom/);
  });
});
