// Files: the band's file list (the band.us "Attachments" tab) and downloading
// one file — attached to a post, to a comment, or sent in a chat.
//
// BAND never puts a download URL in a post. Each download first asks the API
// for a short-lived signed link (get_file_url / get_file_url_by_comment /
// get_chat_file_url), then fetches that link with NO session headers (it
// carries its own token). See docs/BAND-API.md ("Files").

import { z } from 'zod';
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { McpToolError, UNTRUSTED_CONTENT_RULE, UNTRUSTED_DESCRIPTION_SUFFIX, toIsoDateUtc, toolAnnotations, untrustedResult } from '@chrischall/mcp-utils';
import { extractPdfText, isTextSparse, PDF_SPARSE_NOTE } from '@chrischall/mcp-utils/convert';
import { blobStoreFromEnv, deliverFile, INLINE_DELIVERY_MAX_BYTES } from '@chrischall/mcp-utils/export';
import { resolveOutputDir } from '@chrischall/mcp-utils';
import type { BandClient } from '../client.js';
import { ENDPOINTS } from '../endpoints.js';
import { contentTypeFor, fileNameFromUrl, isPdf, saveDeduped } from '../files.js';
import { LOOKUP } from './hints.js';
import { authorName, bandNoParam, bandView, compactFile, cursorParam, nextCursorOf, pagingParams, postNoParam, prune, respond, type Paged, type Rec } from './shared.js';

/** The env var naming where downloads are saved on a local install. */
export const OUTPUT_DIR_ENV = 'BAND_OUTPUT_DIR';
/** inline:"text" returns at most this many characters. */
export const MAX_TEXT_CHARS = 200_000;
const MAX_PDF_PAGES = 300;

const FILE_NOTE = `The file and its name come from BAND members. ${UNTRUSTED_CONTENT_RULE}`;

type Target =
  | { kind: 'post'; band_no: number; file_id: number; post_no?: number }
  | { kind: 'comment'; band_no: number; post_no: number; comment_id: number }
  | { kind: 'chat'; channel_id: string; message_id: number };

interface DownloadArgs {
  band_no?: number;
  post_no?: number;
  file_id?: number;
  comment_id?: number;
  channel_id?: string;
  message_id?: number;
}

const usage = (msg: string) =>
  new McpToolError(msg, {
    
    hint:
      'Pass band_no + file_id (and post_no) for a post file, band_no + post_no + comment_id for a comment file, ' +
      'or channel_id + message_id for a chat file.',
  });

/** Which file the arguments name — exactly one of the three shapes. */
export function targetOf(a: DownloadArgs): Target {
  const chat = a.channel_id !== undefined || a.message_id !== undefined;
  const band = a.band_no !== undefined || a.post_no !== undefined || a.file_id !== undefined || a.comment_id !== undefined;
  if (chat && band) throw usage('Name either a chat file (channel_id + message_id) or a band file (band_no …), not both.');
  if (chat) {
    if (a.channel_id === undefined || a.message_id === undefined) throw usage('A chat file needs both channel_id and message_id.');
    return { kind: 'chat', channel_id: a.channel_id, message_id: a.message_id };
  }
  if (a.band_no === undefined) throw usage('band_no is required for a post or comment file.');
  if (a.comment_id !== undefined) {
    if (a.post_no === undefined) throw usage('A comment file needs post_no as well as comment_id.');
    if (a.file_id !== undefined) throw usage('A comment holds one file: pass comment_id without file_id.');
    return { kind: 'comment', band_no: a.band_no, post_no: a.post_no, comment_id: a.comment_id };
  }
  if (a.file_id === undefined) throw usage('file_id is required for a post file.');
  return { kind: 'post', band_no: a.band_no, file_id: a.file_id, ...(a.post_no !== undefined ? { post_no: a.post_no } : {}) };
}

/** A post's attached file by id (get_post keys them by id; the feed sends an array). */
function fileOnPost(post: Rec | undefined, fileId: number): Rec | undefined {
  const files = (post?.attachment as Rec | undefined)?.file;
  const list = Array.isArray(files) ? files : typeof files === 'object' && files !== null ? Object.values(files) : [];
  return (list as Rec[]).find((f) => typeof f === 'object' && f !== null && Number(f.id) === fileId);
}

/**
 * Check a post file can be downloaded — on the post, not restricted, not
 * expired — so each failure is named instead of surfacing as a refused link.
 */
async function checkPostFile(client: BandClient, band_no: number, post_no: number, file_id: number): Promise<string> {
  const data = await client.get<{ post?: Rec }>(ENDPOINTS.POST, { band_no, post_no });
  const f = fileOnPost(data?.post, file_id);
  if (!f) {
    throw new McpToolError(`File ${file_id} is not attached to post ${post_no}.`, {
      kind: 'http',
      hint: 'band_get_post lists a post’s files with their file_id; band_list_files lists every file in the band.',
    });
  }
  const title = String(f.title ?? `file ${file_id}`);
  if (f.is_restricted === true) {
    throw new McpToolError(`"${title}" is restricted: BAND does not let this account download it.`, {
      kind: 'http',
      hint: 'A band leader can lift the restriction, or open the post on band.us to see who may download it.',
    });
  }
  const expires = typeof f.expires_at === 'number' ? f.expires_at : undefined;
  if (expires !== undefined && expires <= client.now()) {
    throw new McpToolError(`"${title}" expired on ${toIsoDateUtc(new Date(expires))} and can no longer be downloaded.`, {
      kind: 'http',
      hint: 'BAND deletes expired files; ask whoever posted it to post it again.',
    });
  }
  return title;
}

/** The signed link for a target (and the title, when BAND's metadata gave one). */
async function resolveLink(client: BandClient, t: Target): Promise<{ url: string; title?: string }> {
  if (t.kind === 'chat') {
    const r = await client.get<{ file_url?: unknown }>(ENDPOINTS.CHAT_FILE_URL, { channel_id: t.channel_id, msg_id: t.message_id });
    if (typeof r?.file_url !== 'string') throw new McpToolError(`Chat message ${t.message_id} has no file to download.`, { kind: 'http' });
    return { url: r.file_url };
  }
  if (t.kind === 'comment') {
    const r = await client.get<{ file_url?: unknown }>(ENDPOINTS.COMMENT_FILE_URL, {
      band_no: t.band_no,
      content_key: { content_type: 'post_comment', post_no: t.post_no, comment_id: t.comment_id },
      is_https_enabled: true,
    });
    if (typeof r?.file_url !== 'string') {
      throw new McpToolError(`Comment ${t.comment_id} on post ${t.post_no} has no file to download.`, { kind: 'http' });
    }
    return { url: r.file_url };
  }
  const title = t.post_no !== undefined ? await checkPostFile(client, t.band_no, t.post_no, t.file_id) : undefined;
  const r = await client.get<{ url?: unknown }>(ENDPOINTS.FILE_URL, { band_no: t.band_no, file_id: t.file_id });
  if (typeof r?.url !== 'string') throw new McpToolError(`BAND did not return a download link for file ${t.file_id}.`, { kind: 'http' });
  return { url: r.url, ...(title !== undefined ? { title } : {}) };
}

const isTextType = (type: string) => type.startsWith('text/') || type === 'application/json';

/** inline:"text" — the file's text, cut to MAX_TEXT_CHARS. */
async function textOf(bytes: Uint8Array, contentType: string): Promise<Rec> {
  let text: string;
  let extra: Rec = {};
  const notes: string[] = [];
  if (isPdf(bytes, contentType)) {
    const { pages, pageCount } = await extractPdfText(bytes, { maxPages: MAX_PDF_PAGES, maxInputBytes: bytes.length + 1 });
    text = pages.map((p, i) => (pages.length > 1 ? `## Page ${i + 1}\n\n${p}` : p)).join('\n\n');
    extra = { page_count: pageCount };
    if (pageCount > pages.length) notes.push(`only the first ${pages.length} of ${pageCount} pages were read`);
    if (isTextSparse(pages)) notes.push(PDF_SPARSE_NOTE);
  } else if (isTextType(contentType)) {
    text = new TextDecoder('utf-8').decode(bytes);
  } else {
    throw new McpToolError(`inline:"text" reads PDFs and plain-text files; this file is ${contentType}.`, {
      
      hint: 'Omit inline to save the file, or use inline:"base64" to receive its bytes.',
    });
  }
  const truncated = text.length > MAX_TEXT_CHARS;
  if (truncated) {
    text = text.slice(0, MAX_TEXT_CHARS);
    notes.push(`only the first ${MAX_TEXT_CHARS} characters are shown`);
  }
  return prune({ ...extra, text, truncated: truncated || undefined, caveat: notes.length > 0 ? notes.join('; ') : undefined });
}

const inlineParam = z
  .union([z.literal(false), z.enum(['text', 'base64'])])
  .default(false)
  .describe(
    'false (default): save the file and return its path (on a hosted server: a download link). "text": return the ' +
      'text of a PDF or plain-text file, with its page count — the quick way to read a form or fee schedule. ' +
      `"base64": return the file itself as an embedded resource (at most ${INLINE_DELIVERY_MAX_BYTES / 1024 / 1024} MiB).`,
  );

export function registerFileTools(server: McpServer, client: BandClient): void {
  server.registerTool(
    'band_download_file',
    {
      description:
        'Download a file attached to a BAND post, a comment or a chat message. Post file: band_no + file_id (+ post_no, ' +
        'which also checks it is not restricted or expired) — the file_id comes from band_get_post, band_list_posts or ' +
        'band_list_files. Comment file: band_no + post_no + comment_id. Chat file: channel_id + message_id from ' +
        `band_get_chat_messages. By default the file is saved to the download folder (${OUTPUT_DIR_ENV}, default ` +
        '~/Downloads/band-mcp) and never overwrites — a repeat is saved as "name (1).ext" — and the result gives its path; ' +
        'inline:"text" returns a PDF\'s text instead. ' +
        UNTRUSTED_DESCRIPTION_SUFFIX,
      annotations: toolAnnotations({ title: 'Download a band file', readOnly: false, destructive: false, idempotent: false, openWorld: true }),
      _meta: LOOKUP,
      inputSchema: z.object({
        band_no: bandNoParam.optional(),
        post_no: postNoParam.optional(),
        file_id: z.number().int().positive().optional().describe('The file id (file_id) — from band_get_post, band_list_posts or band_list_files.'),
        comment_id: z.number().int().positive().optional().describe('For a file attached to a comment: the comment_id (with band_no and post_no).'),
        channel_id: z.string().trim().min(1).optional().describe('For a file sent in a chat: the channel id (with message_id).'),
        message_id: z.number().int().positive().optional().describe('For a file sent in a chat: the message_id from band_get_chat_messages.'),
        inline: inlineParam,
      }),
    },
    async (args): Promise<CallToolResult> => {
      const target = targetOf(args);
      const link = await resolveLink(client, target);
      const got = await client.download(link.url);
      const title = link.title ?? got.fileName ?? fileNameFromUrl(link.url) ?? 'band-file';
      const contentType = contentTypeFor(title, got.contentType);
      const meta = { title, bytes: got.bytes.length, content_type: contentType };

      if (args.inline === 'text') return untrustedResult({ ...meta, ...(await textOf(got.bytes, contentType)) }, { note: FILE_NOTE });

      if (args.inline === 'base64') {
        const delivered = await deliverFile({ bytes: got.bytes, fileName: title, mimeType: contentType, prefer: 'inline', store: null }).catch(
          (err: unknown) => {
            throw new McpToolError(`${(err as Error).message} Omit inline to save it instead.`, { kind: 'too_large', cause: err });
          },
        );
        const result = untrustedResult(meta, { note: FILE_NOTE });
        result.content.push(...delivered.content);
        return result;
      }

      const store = blobStoreFromEnv(client.env);
      if (store) {
        // Hosted: the runner's disk is unreachable from the caller — hand back a signed link.
        const delivered = await deliverFile({ bytes: got.bytes, fileName: title, mimeType: contentType, prefer: 'link', store });
        const result = untrustedResult(prune({ ...meta, url: delivered.url, expires_at: delivered.expiresAt, caveat: delivered.note }), {
          note: FILE_NOTE,
        });
        result.content.push(...delivered.content);
        return result;
      }
      const dir = resolveOutputDir(undefined, OUTPUT_DIR_ENV, { env: client.env, name: 'band-mcp' });
      const path = await saveDeduped(dir, title, got.bytes);
      return untrustedResult({ path, ...meta }, { note: FILE_NOTE });
    },
  );

  server.registerTool(
    'band_list_files',
    {
      description:
        "List every file shared in a BAND group, newest first — the band.us Attachments tab: file_id, title, size, the " +
        'post (and comment) it is on, who shared it and when. Pages with next_cursor. Download one with band_download_file. ' +
        UNTRUSTED_DESCRIPTION_SUFFIX,
      annotations: toolAnnotations({ title: 'List band files', readOnly: true, openWorld: true }),
      _meta: LOOKUP,
      inputSchema: z.object({
        band_no: bandNoParam,
        limit: z.number().int().min(1).max(100).default(20).describe('Files per page, 1–100 (default 20).'),
        cursor: cursorParam,
        view: bandView('compact keeps id, title, size, post/comment, author and time; full keeps every field.'),
      }),
    },
    async ({ band_no, limit, cursor, view }) => {
      const data = await client.get<Paged & { total?: number }>(ENDPOINTS.FILES, { band_no, limit, ...pagingParams(cursor) });
      return respond(
        view,
        data,
        (d) =>
          prune({
            total: d.total,
            files: (d.items ?? []).map((f) =>
              prune({
                ...compactFile(f),
                post_no: f.post_no,
                comment_id: f.comment_id,
                origin: f.origin === 'post' ? undefined : f.origin,
                author: authorName(f.author as Rec | undefined),
                created_at: f.created_at,
              }),
            ),
            next_cursor: nextCursorOf(d),
          }),
        'get_files',
      );
    },
  );
}
