// BandClient — every BAND API call, made from Node with the lifted band.us
// cookies and an `md` HMAC signature (see sign.ts). BAND always answers HTTP 200
// with `{ result_code, result_data }`; `1` is success. `300` (not authorized:
// an expired session or a stale secretKey) invalidates the session, re-lifts it
// once and retries once — safe for a POST too, since BAND refused it. Any other
// code is a BandApiError with BAND's own message.
//
// No cookie or secret value ever leaves this module in an error.

import {
  McpToolError,
  WriteOutcomeUnknownError,
  isTimeoutError,
  messageOf,
  redactValues,
  resolveUserTimeZone,
  truncateErrorMessage,
  type EnvSource,
} from '@chrischall/mcp-utils';
import { ChatServerError, openWebSocket, readChatHistory, type ChatHistoryPage, type OpenChatSocket } from './chat.js';
import { BandSession, BandSessionError, WEB_ORIGIN, type BandSessionInfo } from './session.js';
import { signRequest, type QueryParams } from './sign.js';
import type { SessionCookies } from './transport.js';

export const API_BASE = 'https://api-us.band.us';
/** The band.us web app's static API key (public; shipped in its JS). */
export const AKEY = 'bbc59b0b5f7a1c6efe950f6236ccda35';

const SERVICE = 'BAND';
const DEFAULT_TIMEOUT_MS = 30_000;
/** Downloading a file: BAND allows files up to 100 MiB, so give it time. */
const DOWNLOAD_TIMEOUT_MS = 120_000;
/** The largest file band_download_file fetches — BAND's own per-file upload limit. */
export const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
/** Per chat-server step (open, then each request). */
const CHAT_TIMEOUT_MS = 15_000;
const WRITE_RECHECK_HINT = 'Re-read the post or its comments to check whether it landed before retrying.';
const RENEW_HINT = `Open ${WEB_ORIGIN} in the browser running ContextMint Bridge so it renews the session, then retry.`;

/** A form value for a POST body. */
export type FormValue = string | number | boolean;

export interface BandClientOptions {
  /** Lift the band.us session cookies (the bridge). */
  readCookies: () => Promise<SessionCookies>;
  /** getKey's raw body, fetched through the signed-in tab (the bridge). */
  fetchGetKey: (t: number) => Promise<string>;
  /** Injectable fetch. The default is a receiver-safe wrapper around the global. */
  fetchImpl?: typeof fetch;
  /** Clock in ms (test seam). */
  now?: () => number;
  /** Where MCP_USER_TZ is read from. Defaults to process.env. */
  env?: EnvSource;
  timeoutMs?: number;
  /** Opens the chat-server WebSocket (test seam). Default: Node's built-in WebSocket. */
  openChatSocket?: OpenChatSocket;
}

/** A downloaded file's bytes and what the server said about them. */
export interface DownloadedFile {
  bytes: Uint8Array;
  /** The Content-Type, parameters stripped; undefined when absent. */
  contentType?: string;
  /** The Content-Disposition file name, when there is a readable one. */
  fileName?: string;
}

/** The file name in a Content-Disposition header (`filename*` preferred). */
export function dispositionFileName(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*(?:[\w-]+)?'[^']*'([^;]+)/i.exec(header)?.[1];
  if (star) {
    try {
      return decodeURIComponent(star.trim());
    } catch {
      return undefined;
    }
  }
  return /filename\s*=\s*"([^"]*)"/i.exec(header)?.[1] || undefined;
}

/** A URL with its query (where a signed link keeps its token) dropped, for messages. */
const withoutQuery = (url: string): string => url.split('?')[0]!;

/** BAND answered a result_code other than 1 (and other than a recoverable 300). */
export class BandApiError extends McpToolError {
  readonly resultCode: number;
  constructor(message: string, resultCode: number, hint?: string) {
    super(message, { ...(hint ? { hint } : {}), kind: 'http' });
    this.name = 'BandApiError';
    this.resultCode = resultCode;
  }
}

function tooLarge(bytes: number, max: number): McpToolError {
  return new McpToolError(`The file is ${bytes} bytes, over the ${max}-byte cap.`, { kind: 'too_large' });
}

function hintFor(code: number): string | undefined {
  if (code === 1000) return 'BAND says the item was deleted or not found (or you cannot see it). Check the band_no / post_no / id.';
  if (code === 200 || code === 251) return 'BAND reported a temporary/unknown error, which usually means a missing or malformed parameter.';
  return undefined;
}

/** The UTC offset of `timeZone` at `at`, in ms (BAND's DEVICE-TIME-ZONE-MS-OFFSET). */
export function tzOffsetMs(timeZone: string, at: Date): number {
  const name = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
    .formatToParts(at)
    .find((p) => p.type === 'timeZoneName')?.value;
  const m = /GMT([+-])(\d{2}):(\d{2})/.exec(String(name));
  /* v8 ignore next -- current ICU spells UTC "GMT+00:00"; older ones say bare "GMT" */
  if (!m) return 0;
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3])) * 60_000;
}

/** Every secret value the given sessions hold: each cookie value and the signing key. */
function secretValues(sessions: readonly BandSessionInfo[]): string[] {
  return sessions.flatMap((s) => [s.secretKey, ...s.cookie.split('; ').map((pair) => pair.slice(pair.indexOf('=') + 1))]);
}

interface Envelope {
  result_code: number;
  result_data?: unknown;
}

function isEnvelope(value: unknown): value is Envelope {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && typeof (value as Envelope).result_code === 'number';
}

export class BandClient {
  readonly session: BandSession;
  private readonly fetchImpl: typeof fetch;
  /** Clock in ms (test seam); tools use it for "today". */
  readonly now: () => number;
  /** The user's IANA zone (MCP_USER_TZ, else the system zone); tools use it for "today". */
  readonly timeZone: string;
  private readonly timeoutMs: number;
  private readonly openChatSocket: OpenChatSocket;
  /** Where env-driven settings (BAND_OUTPUT_DIR, hosting) are read from. */
  readonly env: EnvSource;

  constructor(opts: BandClientOptions) {
    this.env = opts.env ?? process.env;
    this.openChatSocket = opts.openChatSocket ?? openWebSocket;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.timeZone = resolveUserTimeZone({ env: opts.env }) ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.session = new BandSession({ readCookies: opts.readCookies, fetchGetKey: opts.fetchGetKey, now: this.now });
  }

  /** A signed GET; resolves to `result_data`. */
  get<T = unknown>(endpoint: string, params: QueryParams = {}): Promise<T> {
    return this.redacting(() => this.call<T>('GET', endpoint, params, undefined));
  }

  /** A signed form POST (md over `path?ts=` only); resolves to `result_data`. */
  post<T = unknown>(endpoint: string, form: Record<string, FormValue>): Promise<T> {
    const body = new URLSearchParams(Object.entries(form).map(([k, v]) => [k, String(v)]))
      .toString()
      .replace(/'/g, '%27');
    return this.redacting(() => this.call<T>('POST', endpoint, {}, body));
  }

  /**
   * Fetch a file from the signed, short-lived URL BAND handed out (get_file_url
   * and friends). The URL carries its own token, so NO session header or cookie
   * is sent — they must never reach the file host. A refused link
   * (401/403/404/410) means it expired or the file is gone. Never mentions the
   * URL's query (the token) in an error.
   */
  async download(url: string, opts: { maxBytes?: number } = {}): Promise<DownloadedFile> {
    const maxBytes = opts.maxBytes ?? MAX_DOWNLOAD_BYTES;
    if (!/^https:\/\/[^/?#]+/i.test(url)) {
      throw new McpToolError('BAND gave a download link that is not an https URL; refusing to fetch it.', { kind: 'http' });
    }
    let res: Response;
    let bytes: Uint8Array;
    try {
      res = await this.fetchImpl(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
      if (res.ok) {
        const declared = Number(res.headers.get('content-length'));
        if (declared > maxBytes) throw tooLarge(declared, maxBytes);
        bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length > maxBytes) throw tooLarge(bytes.length, maxBytes);
      } else {
        bytes = new Uint8Array();
      }
    } catch (err) {
      if (err instanceof McpToolError) throw err;
      // The query is the link's token: scrub the whole URL and the query alone.
      const message = redactValues(messageOf(err), [url, url.slice(withoutQuery(url).length)], { minLength: 8 });
      throw new McpToolError(`Could not download the file from BAND: ${truncateErrorMessage(message, 200)}`, {
        cause: err,
        kind: isTimeoutError(err) ? 'timeout' : 'transport',
      });
    }
    if (!res.ok) {
      if ([401, 403, 404, 410].includes(res.status)) {
        throw new McpToolError(
          `BAND's file server refused the download (HTTP ${res.status}): the link has expired or the file is no longer available.`,
          {
            status: res.status,
            kind: 'http',
            hint: 'Each band_download_file call fetches a fresh link, so retry once; if it is refused again the file has expired or been removed, or you can no longer see it.',
          },
        );
      }
      throw new McpToolError(`BAND's file server answered HTTP ${res.status} for ${withoutQuery(url)}.`, { status: res.status, kind: 'http' });
    }
    const type = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    const fileName = dispositionFileName(res.headers.get('content-disposition'));
    return { bytes, ...(type ? { contentType: type } : {}), ...(fileName ? { fileName } : {}) };
  }

  /**
   * One page of a chat channel's history from BAND's chat server (see chat.ts).
   * Like a `300` from the API, a refused handshake on a cached session drops
   * it, re-lifts once and retries; refused again (or on a freshly lifted
   * session) it is a session error.
   */
  chatHistory(channelId: string, page: { before?: number; limit: number }): Promise<ChatHistoryPage> {
    return this.redacting(async () => {
      const before = this.session.generation;
      let session = await this.session.get();
      let fresh = this.session.generation !== before;
      for (;;) {
        try {
          return await this.readChat(session, channelId, page);
        } catch (err) {
          if (!(err instanceof ChatServerError && err.atConnect)) throw err;
          this.session.invalidate(session);
          if (fresh) {
            throw new BandSessionError(
              `BAND's chat server rejected the session (code ${err.retCode}) even after re-reading it from the browser`,
              RENEW_HINT,
            );
          }
          session = await this.session.get();
          fresh = true;
        }
      }
    });
  }

  private readChat(session: BandSessionInfo, channelId: string, page: { before?: number; limit: number }): Promise<ChatHistoryPage> {
    if (session.userNo === undefined) {
      throw new McpToolError('The BAND session does not name your user number, which the chat server needs.', { hint: RENEW_HINT });
    }
    return readChatHistory({
      token: session.token,
      userNo: session.userNo,
      channelId,
      ...(page.before !== undefined ? { before: page.before } : {}),
      limit: page.limit,
      timeZone: this.timeZone,
      open: this.openChatSocket,
      timeoutMs: CHAT_TIMEOUT_MS,
    });
  }

  /** Run `fn`, scrubbing every session secret out of anything it throws. */
  private async redacting<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      /* v8 ignore next -- every throw below is an Error */
      if (err instanceof Error) {
        const scrubbed = redactValues(err.message, secretValues(this.session.recent()), { minLength: 8 });
        if (scrubbed !== err.message) err.message = scrubbed;
      }
      throw err;
    }
  }

  private async call<T>(method: 'GET' | 'POST', endpoint: string, params: QueryParams, body: string | undefined): Promise<T> {
    const before = this.session.generation;
    let session = await this.session.get();
    // A session lifted while this call waited was just read from the browser:
    // on a 300, reading it again would get the same answer.
    const fresh = this.session.generation !== before;
    let envelope = await this.send(method, endpoint, params, body, session);
    if (envelope.result_code === 300 && !fresh) {
      // 300 = BAND refused the call (nothing was applied), so one retry is safe.
      // invalidate() is a no-op if another call already re-lifted; get() then
      // hands back that newer session instead of lifting again.
      this.session.invalidate(session);
      session = await this.session.get();
      envelope = await this.send(method, endpoint, params, body, session);
    }
    if (envelope.result_code === 300) {
      this.session.invalidate(session);
      throw new BandSessionError('BAND rejected the session (result_code 300) even after re-reading it from the browser', RENEW_HINT);
    }
    if (envelope.result_code !== 1) {
      const code = envelope.result_code;
      const data = envelope.result_data as { message?: unknown } | undefined;
      // Redact BEFORE truncating, so no half-secret straddles the cut.
      const message = typeof data?.message === 'string' ? redactValues(data.message, secretValues(this.session.recent()), { minLength: 8 }) : '';
      const upstream = message ? `: ${truncateErrorMessage(message, 300)}` : '';
      throw new BandApiError(`BAND API ${endpoint} failed (result_code ${code})${upstream}`, code, hintFor(code));
    }
    return envelope.result_data as T;
  }

  private async send(
    method: 'GET' | 'POST',
    endpoint: string,
    params: QueryParams,
    body: string | undefined,
    session: BandSessionInfo,
  ): Promise<Envelope> {
    const nowMs = this.now();
    const { pathAndQuery, md } = signRequest({
      endpoint,
      params,
      ts: nowMs + session.clockSkewMs,
      secretKey: session.secretKey,
      isJwt: session.isJwt,
    });
    const headers: Record<string, string> = {
      akey: AKEY,
      md,
      language: 'en',
      'DEVICE-TIME-ZONE-ID': this.timeZone,
      'DEVICE-TIME-ZONE-MS-OFFSET': String(tzOffsetMs(this.timeZone, new Date(nowMs))),
      cookie: session.cookie,
      origin: 'https://www.band.us',
      referer: WEB_ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' } : {}),
    };

    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(`${API_BASE}${pathAndQuery}`, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await res.text();
    } catch (err) {
      if (method === 'POST') {
        throw new WriteOutcomeUnknownError(SERVICE, method, {
          cause: err,
          ...(isTimeoutError(err) ? { timeoutMs: this.timeoutMs } : {}),
          hint: WRITE_RECHECK_HINT,
        });
      }
      throw new McpToolError(`Could not reach BAND: ${truncateErrorMessage(messageOf(err), 200)}`, {
        cause: err,
        kind: isTimeoutError(err) ? 'timeout' : 'transport',
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (!isEnvelope(parsed)) {
      // A POST may have been applied before whatever answered (a proxy, an outage
      // page) replaced BAND's envelope — never report it as a clean failure.
      const unexpected = new McpToolError(`BAND API ${endpoint} gave an unexpected answer (HTTP ${res.status}).`, {
        status: res.status,
        kind: 'http',
      });
      if (method === 'POST') throw new WriteOutcomeUnknownError(SERVICE, method, { cause: unexpected, hint: WRITE_RECHECK_HINT });
      throw unexpected;
    }
    return parsed;
  }
}
