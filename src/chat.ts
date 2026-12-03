// Chat history. BAND's JSON API never serves past chat messages
// (`sync_chat_channel` carries only the latest one): the web app reads them
// from a separate chat "session server" over a WebSocket, and so does this
// module. Verified against the live service; see docs/BAND-API.md
// ("Chat history").
//
//   wss://chat-kr-ss<N>.band.us/chat     (N picked from the channel id)
//   → {ver:"3", cmd:100,  svcid:"band", cid, sid:null, tid, bdy:{uno, accTkn, …}}   connect
//   ← {tid:"1", cmd:10100, retCode:0, bdy:{sid, …}}   (tid echoed as a STRING; cmd + 10000)
//   → {… cmd:5003, sid, bdy:{messageNo:0, recentMessageCount:1}}                     bounds
//   ← {… bdy:{firstMessageNo, lastMessageNo, userFirstMessageNo, messageList}}
//   → {… cmd:5001, sid, bdy:{fromMessageNo, toMessageNo}}                            a range
//   ← {… bdy:{messageList:[{messageNo, messageId, userNo, content, …}]}}
//
// `accTkn` is `{"authTokenValue": <band_session JWT>}` — the same cookie the
// session already lifts, so no new credential. This module only READS: it
// never acknowledges a message (cmd 3004, which would mark it read), and the
// socket is closed as soon as the page is read. The token is a secret: it is
// sent only on the socket and never appears in an error.

import { McpToolError } from '@chrischall/mcp-utils';

/**
 * The session servers the web app falls back to when it has no routing
 * answer (`_getDefaultRoutingResult`). Pinned rather than asking
 * routing.chat.naver.com, so the server reaches one fixed set of hosts.
 */
export const CHAT_HOSTS: readonly string[] = ['chat-kr-ss1.band.us', 'chat-kr-ss2.band.us', 'chat-kr-ss3.band.us', 'chat-kr-ss4.band.us'];

/** Messages per range request — the web app's own page size. */
export const CHAT_PAGE = 20;

const CMD_CONNECT = 100;
const CMD_RECENT = 5003;
const CMD_RANGE = 5001;

/** The slice of a WebSocket this module uses (the global WebSocket fits). */
export interface ChatSocketLike {
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
}

export type OpenChatSocket = (url: string) => ChatSocketLike;

/** The default opener: Node's built-in WebSocket (Node ≥ 22). */
/* v8 ignore next -- the real socket is exercised only by the live check, never in tests */
export const openWebSocket: OpenChatSocket = (url) => new WebSocket(url) as unknown as ChatSocketLike;

/** The chat server refused a request (`retCode` ≠ 0). */
export class ChatServerError extends McpToolError {
  readonly retCode: number;
  /** True when it refused the connect handshake — usually the session. */
  readonly atConnect: boolean;
  constructor(retCode: number, retMsg: string | undefined, atConnect: boolean) {
    super(`BAND's chat server refused the request (code ${retCode})${retMsg ? `: ${retMsg}` : ''}.`, { kind: 'http' });
    this.name = 'ChatServerError';
    this.retCode = retCode;
    this.atConnect = atConnect;
  }
}

/** The session server for a channel: the sum of its id's char codes, mod the host count. */
export function chatHostFor(channelId: string): string {
  const sum = [...channelId].reduce((acc, c) => acc + c.charCodeAt(0), 0);
  return CHAT_HOSTS[sum % CHAT_HOSTS.length]!;
}

/** A chat message as the server sends it (only the fields read here are typed). */
export interface RawChatMessage {
  messageNo: number;
  [key: string]: unknown;
}

export interface ChatHistoryPage {
  /** Oldest first. */
  messages: RawChatMessage[];
  /** The range asked for (inclusive); `from > to` when there was nothing to read. */
  from: number;
  to: number;
  /** The oldest message this user can read in the channel. */
  lowest: number;
  /** The newest message number in the channel (0 when empty). */
  latest: number;
}

export interface ReadChatHistoryOptions {
  /** The band_session JWT. */
  token: string;
  /** The signed-in user's BAND user number. */
  userNo: number;
  channelId: string;
  /** Read messages strictly older than this message number. Default: the newest. */
  before?: number;
  limit: number;
  timeZone: string;
  open: OpenChatSocket;
  /** Per step (open, and each request). */
  timeoutMs: number;
}

interface Reply {
  retCode?: number;
  retMsg?: string;
  bdy?: Record<string, unknown>;
}

/** One request/response connection to the chat server. */
class ChatConnection {
  private tid = 1;
  private sid: string | null = null;
  private readonly waiting = new Map<number, { resolve: (r: Reply) => void; reject: (e: Error) => void }>();
  private closedError: Error | undefined;

  private constructor(
    private readonly sock: ChatSocketLike,
    private readonly channelId: string,
    private readonly timeoutMs: number,
  ) {
    sock.onmessage = (ev) => this.receive(ev.data);
    sock.onclose = () => this.fail(new McpToolError("BAND's chat server closed the connection.", { kind: 'transport' }));
  }

  static async open(opts: ReadChatHistoryOptions): Promise<ChatConnection> {
    let sock: ChatSocketLike;
    try {
      sock = opts.open(`wss://${chatHostFor(opts.channelId)}/chat`);
    } catch (err) {
      throw new McpToolError(`Could not reach BAND's chat server: ${(err as Error).message}`, { kind: 'transport', cause: err });
    }
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        sock.onopen = () => resolve();
        sock.onerror = () => reject(new McpToolError("Could not reach BAND's chat server.", { kind: 'transport' }));
      }),
      opts.timeoutMs,
      () => sock.close(),
    );
    return new ChatConnection(sock, opts.channelId, opts.timeoutMs);
  }

  private receive(data: unknown): void {
    let reply: (Reply & { tid?: unknown }) | undefined;
    try {
      reply = JSON.parse(String(data)) as Reply & { tid?: unknown };
    } catch {
      return; // not a JSON frame: nothing waits on it
    }
    // The server echoes tid as a string ("1"), so match it by number.
    const tid = Number(reply.tid);
    const waiter = this.waiting.get(tid);
    if (!waiter) return; // a push (new message, presence…) — not ours to handle
    this.waiting.delete(tid);
    waiter.resolve(reply);
  }

  private fail(err: Error): void {
    this.closedError = err;
    for (const w of this.waiting.values()) w.reject(err);
    this.waiting.clear();
  }

  async request(cmd: number, bdy: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.closedError) throw this.closedError;
    const tid = this.tid++;
    const reply = await withTimeout(
      new Promise<Reply>((resolve, reject) => {
        this.waiting.set(tid, { resolve, reject });
        this.sock.send(JSON.stringify({ ver: '3', cmd, svcid: 'band', cid: this.channelId, sid: this.sid, tid, bdy }));
      }),
      this.timeoutMs,
      () => this.waiting.delete(tid),
    );
    if (reply.retCode !== 0) throw new ChatServerError(Number(reply.retCode), reply.retMsg, cmd === CMD_CONNECT);
    const body = reply.bdy ?? {};
    if (cmd === CMD_CONNECT) this.sid = typeof body.sid === 'string' ? body.sid : null;
    return body;
  }

  close(): void {
    this.sock.onclose = null;
    this.sock.close();
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(new McpToolError(`BAND's chat server timed out after ${ms} ms.`, { kind: 'timeout' }));
    }, ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

const num = (v: unknown, fallback: number): number => (typeof v === 'number' ? v : fallback);

/**
 * Read one page of a channel's history: the `limit` messages just older than
 * `before` (or the newest), oldest first, never below the first message this
 * user may read. One connection; closed before returning.
 */
export async function readChatHistory(opts: ReadChatHistoryOptions): Promise<ChatHistoryPage> {
  const conn = await ChatConnection.open(opts);
  try {
    await conn.request(CMD_CONNECT, {
      uno: opts.userNo,
      devType: 2001,
      accTkn: JSON.stringify({ authTokenValue: opts.token }),
      auth: 'SEND',
      libVer: '1.0.2',
      osVer: 'unknown',
      devName: 'band-mcp',
      locale: 'en',
      timezone: opts.timeZone,
      clientId: 'band-mcp',
      windowId: 'band-mcp',
    });
    const b = await conn.request(CMD_RECENT, { messageNo: 0, recentMessageCount: 1 });
    const latest = num(b.lastMessageNo, 0);
    const lowest = Math.max(1, num(b.firstMessageNo, 1), num(b.userFirstMessageNo, 1));
    const to = Math.min(latest, opts.before !== undefined ? opts.before - 1 : latest);
    const from = Math.max(lowest, to - opts.limit + 1);

    const byNo = new Map<number, RawChatMessage>();
    for (let start = from; start <= to; start += CHAT_PAGE) {
      const r = await conn.request(CMD_RANGE, { fromMessageNo: start, toMessageNo: Math.min(to, start + CHAT_PAGE - 1) });
      const list = Array.isArray(r.messageList) ? (r.messageList as unknown[]) : [];
      for (const m of list) {
        const no = (m as RawChatMessage | null)?.messageNo;
        if (typeof no === 'number' && no >= from && no <= to) byNo.set(no, m as RawChatMessage);
      }
    }
    const messages = [...byNo.values()].sort((a, b2) => a.messageNo - b2.messageNo);
    return { messages, from, to, lowest, latest };
  } finally {
    conn.close();
  }
}
