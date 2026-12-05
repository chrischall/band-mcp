import { describe, expect, it } from 'vitest';
import { CHAT_HOSTS, CHAT_PAGE, ChatServerError, chatHostFor, readChatHistory, type OpenChatSocket } from '../src/chat.js';
import { bounds, fakeSocket, msg, type Sent } from './chat-fakes.js';
import { rejectionOf } from './helpers.js';

const base = { token: 'header.payload.sig', userNo: 42, channelId: 'CHAN1', timeZone: 'America/New_York' };

describe('chatHostFor', () => {
  it('picks a session server by the channel id, the way the web app does', () => {
    // sum of char codes mod the host count
    const sum = [...'CHAN1'].reduce((a, c) => a + c.charCodeAt(0), 0);
    expect(chatHostFor('CHAN1')).toBe(CHAT_HOSTS[sum % CHAT_HOSTS.length]);
    expect(CHAT_HOSTS.every((h) => /^chat-kr-ss\d\.band\.us$/.test(h))).toBe(true);
  });
});

describe('readChatHistory', () => {
  it('connects with the session JWT, reads the bounds, then pages the newest `limit` in 20s, oldest first', async () => {
    const messages = Array.from({ length: 60 }, (_, i) => msg(i + 1));
    const s = fakeSocket({ script: { 5003: bounds(1, 60) }, messages });
    const page = await readChatHistory({ ...base, limit: 45, open: s.open, timeoutMs: 1000 });
    expect(s.urls).toEqual([`wss://${chatHostFor('CHAN1')}/chat`]);
    const [connect, recent, ...ranges] = s.sent;
    expect(connect).toMatchObject({ ver: '3', cmd: 100, svcid: 'band', cid: 'CHAN1', sid: null, tid: 1 });
    expect(connect!.bdy).toMatchObject({ uno: 42, devType: 2001, auth: 'SEND', timezone: 'America/New_York' });
    expect(JSON.parse(connect!.bdy.accTkn as string)).toEqual({ authTokenValue: 'header.payload.sig' });
    expect(recent).toMatchObject({ cmd: 5003, sid: 'S1', bdy: { messageNo: 0, recentMessageCount: 1 } });
    expect(ranges.map((r) => [r.cmd, r.bdy.fromMessageNo, r.bdy.toMessageNo])).toEqual([
      [5001, 16, 35],
      [5001, 36, 55],
      [5001, 56, 60],
    ]);
    expect(ranges.every((r) => r.sid === 'S1')).toBe(true);
    expect(page.messages.map((m) => m.messageNo)).toEqual(Array.from({ length: 45 }, (_, i) => i + 16));
    expect(page).toMatchObject({ from: 16, to: 60, lowest: 1, latest: 60 });
    expect(s.closed()).toBe(1);
    expect(CHAT_PAGE).toBe(20);
  });

  it('`before` reads the messages just older than it, never below where the user can read', async () => {
    const messages = Array.from({ length: 30 }, (_, i) => msg(i + 1));
    const s = fakeSocket({ script: { 5003: bounds(1, 30, 10) }, messages, pushFirst: true });
    const page = await readChatHistory({ ...base, before: 15, limit: 50, open: s.open, timeoutMs: 1000 });
    expect(page.messages.map((m) => m.messageNo)).toEqual([10, 11, 12, 13, 14]);
    expect(page).toMatchObject({ from: 10, to: 14, lowest: 10, latest: 30 });
  });

  it('nothing older than `before` (or an empty channel) → no range request at all', async () => {
    const s = fakeSocket({ script: { 5003: bounds(5, 30) } });
    const page = await readChatHistory({ ...base, before: 5, limit: 10, open: s.open, timeoutMs: 1000 });
    expect(page.messages).toEqual([]);
    expect(s.sent.map((r) => r.cmd)).toEqual([100, 5003]);
    const empty = fakeSocket({ script: { 5003: { retCode: 0, bdy: {} } } });
    const none = await readChatHistory({ ...base, limit: 10, open: empty.open, timeoutMs: 1000 });
    expect(none).toMatchObject({ messages: [], lowest: 1, latest: 0 });
  });

  it('dedupes and orders what the server sends; tolerates a range with no list', async () => {
    const s = fakeSocket({
      script: {
        5003: bounds(1, 3),
        5001: { retCode: 0, bdy: { messageList: [msg(3), msg(1), msg(3), { junk: true }, msg(2)] } },
      },
    });
    const page = await readChatHistory({ ...base, limit: 10, open: s.open, timeoutMs: 1000 });
    expect(page.messages.map((m) => m.messageNo)).toEqual([1, 2, 3]);
    const t = fakeSocket({ script: { 5003: bounds(1, 3), 5001: { retCode: 0 } } });
    expect((await readChatHistory({ ...base, limit: 10, open: t.open, timeoutMs: 1000 })).messages).toEqual([]);
  });

  it('a connect answer without a session id sends later requests with sid null', async () => {
    const s = fakeSocket({ script: { 100: { retCode: 0, bdy: {} }, 5003: bounds(1, 0) } });
    await readChatHistory({ ...base, limit: 1, open: s.open, timeoutMs: 1000 });
    expect(s.sent[1]).toMatchObject({ cmd: 5003, sid: null });
  });

  it('a refused connect is a ChatServerError flagged as the handshake (the socket is closed)', async () => {
    const s = fakeSocket({ script: { 100: { retCode: 102, retMsg: 'SS: illegal request' } } });
    const err = await rejectionOf<ChatServerError>(readChatHistory({ ...base, limit: 10, open: s.open, timeoutMs: 1000 }));
    expect(err).toBeInstanceOf(ChatServerError);
    expect(err.retCode).toBe(102);
    expect(err.atConnect).toBe(true);
    expect(err.message).toMatch(/illegal request/);
    expect(s.closed()).toBe(1);
  });

  it('a refused read after the handshake is not flagged as the handshake; a missing retMsg still reads', async () => {
    const s = fakeSocket({ script: { 5003: { retCode: 500 } } });
    const err = await rejectionOf<ChatServerError>(readChatHistory({ ...base, limit: 10, open: s.open, timeoutMs: 1000 }));
    expect(err.atConnect).toBe(false);
    expect(err.message).toMatch(/code 500/);
  });

  it('a socket that errors, never opens, or never answers is a transport/timeout error', async () => {
    const failed = await rejectionOf(readChatHistory({ ...base, limit: 1, open: fakeSocket({ failOpen: true }).open, timeoutMs: 1000 }));
    expect(failed.message).toMatch(/Could not reach BAND's chat server/);
    const never = await rejectionOf(readChatHistory({ ...base, limit: 1, open: fakeSocket({ neverOpen: true }).open, timeoutMs: 20 }));
    expect(never.message).toBe("BAND's chat server timed out after 20 ms.");
    expect((never as { kind?: string }).kind).toBe('timeout');
    const silent = fakeSocket({ script: { 5003: 'silent' } });
    const quiet = await rejectionOf(readChatHistory({ ...base, limit: 1, open: silent.open, timeoutMs: 20 }));
    expect(quiet.message).toBe("BAND's chat server timed out after 20 ms.");
    expect(silent.closed()).toBe(1);
  });

  it('a socket that closes mid-request fails that request', async () => {
    const s = fakeSocket({ script: { 5003: 'silent' } });
    const open: OpenChatSocket = (url) => {
      const sock = s.open(url);
      const send = sock.send.bind(sock);
      sock.send = (d) => {
        send(d);
        if ((JSON.parse(d) as Sent).cmd === 5003) queueMicrotask(() => sock.onclose?.({ code: 1006 }));
      };
      return sock;
    };
    const err = await rejectionOf(readChatHistory({ ...base, limit: 1, open, timeoutMs: 1000 }));
    expect(err.message).toMatch(/closed the connection/);
  });

  it('a socket that closed between requests fails the next one without sending it', async () => {
    const s = fakeSocket({ script: { 5003: bounds(1, 5) }, messages: [msg(1)] });
    const open: OpenChatSocket = (url) => {
      const sock = s.open(url);
      const onmsg = () => sock.onmessage;
      let wrapped = false;
      const send = sock.send.bind(sock);
      sock.send = (d) => {
        if (!wrapped && (JSON.parse(d) as Sent).cmd === 5003) {
          wrapped = true;
          const inner = onmsg()!;
          sock.onmessage = (ev) => {
            inner(ev);
            if (String(ev.data).includes('"cmd":15003')) sock.onclose?.({ code: 1006 });
          };
        }
        send(d);
      };
      return sock;
    };
    const err = await rejectionOf(readChatHistory({ ...base, limit: 5, open, timeoutMs: 1000 }));
    expect(err.message).toMatch(/closed the connection/);
    expect(s.sent.map((r) => r.cmd)).toEqual([100, 5003]);
  });

  it('a socket constructor that throws is a transport error', async () => {
    const err = await rejectionOf(
      readChatHistory({
        ...base,
        limit: 1,
        open: () => {
          throw new Error('bad url');
        },
        timeoutMs: 1000,
      }),
    );
    expect(err.message).toMatch(/Could not reach BAND's chat server: bad url/);
  });
});
