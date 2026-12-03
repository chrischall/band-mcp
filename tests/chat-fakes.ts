// Fakes for BAND's chat session server (see src/chat.ts): a scripted socket
// answering by `cmd`, and placeholder messages. No network.

import type { ChatSocketLike, OpenChatSocket } from '../src/chat.js';

export interface Sent {
  ver: string;
  cmd: number;
  svcid: string;
  cid: string;
  sid: string | null;
  tid: number;
  bdy: Record<string, unknown>;
}

export type Reply = { retCode: number; retMsg?: string; bdy?: unknown } | 'silent';

/** A message as the chat server sends it (placeholder values). */
export const msg = (no: number, extra: Record<string, unknown> = {}) => ({
  messageId: 9_000 + no,
  messageNo: no,
  userNo: 100 + (no % 2),
  content: `message ${no}`,
  messageTypeCode: 1,
  messageStatusType: 'NORMAL',
  extras: '{}',
  createTime: 1_794_000_000_000 + no * 60_000,
  ...extra,
});

/**
 * A fake chat socket: answers each request by `cmd` from `script`. A range
 * request (5001) is answered from `messages` by number when no script is given.
 */
export function fakeSocket(opts: {
  script?: Partial<Record<number, Reply | Reply[]>>;
  messages?: ReturnType<typeof msg>[];
  failOpen?: boolean;
  neverOpen?: boolean;
  pushFirst?: boolean;
} = {}) {
  const sent: Sent[] = [];
  const urls: string[] = [];
  let closed = 0;
  const open: OpenChatSocket = (url) => {
    urls.push(url);
    const sock: ChatSocketLike = {
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send(data: string) {
        const req = JSON.parse(data) as Sent;
        sent.push(req);
        const scripted = opts.script?.[req.cmd];
        let reply: Reply | undefined = Array.isArray(scripted) ? scripted.shift() : scripted;
        if (reply === undefined && req.cmd === 100) reply = { retCode: 0, retMsg: 'SUCCESS', bdy: { sid: 'S1' } };
        if (reply === undefined && req.cmd === 5001) {
          const { fromMessageNo, toMessageNo } = req.bdy as { fromMessageNo: number; toMessageNo: number };
          const list = (opts.messages ?? []).filter((m) => m.messageNo >= fromMessageNo && m.messageNo <= toMessageNo);
          reply = { retCode: 0, bdy: { messageList: list } };
        }
        if (reply === undefined || reply === 'silent') return;
        const r = reply;
        queueMicrotask(() => {
          if (opts.pushFirst) sock.onmessage?.({ data: JSON.stringify({ cmd: 4001, bdy: {} }) });
          sock.onmessage?.({ data: 'not json' });
          // The real server echoes tid as a STRING and answers cmd + 10000.
          sock.onmessage?.({ data: JSON.stringify({ tid: String(req.tid), cmd: req.cmd + 10_000, ...r }) });
        });
      },
      close() {
        closed++;
        queueMicrotask(() => sock.onclose?.({ code: 1000 }));
      },
    };
    queueMicrotask(() => {
      if (opts.neverOpen) return;
      if (opts.failOpen) sock.onerror?.({});
      else sock.onopen?.({});
    });
    return sock;
  };
  return { open, sent, urls, closed: () => closed };
}

export const bounds = (first: number, last: number, userFirst = first): Reply => ({
  retCode: 0,
  bdy: { firstMessageNo: first, lastMessageNo: last, userFirstMessageNo: userFirst, messageList: [] },
});

