// Band chats: the channel list, one channel's sync, and its message history.
// History does not come from the JSON API (sync_chat_channel carries only the
// latest message) but from BAND's chat server over a WebSocket — see chat.ts.

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { UNTRUSTED_DESCRIPTION_SUFFIX, toolAnnotations } from '@chrischall/mcp-utils';
import type { BandClient } from '../client.js';
import { ENDPOINTS } from '../endpoints.js';
import { LOOKUP, familyMeta } from './hints.js';
import type { RawChatMessage } from '../chat.js';
import { authorName, bandNoParam, bandView, isoTime, prune, respond, stripMarkup, type Rec } from './shared.js';

const SEE_HISTORY = 'For the message history, use band_get_chat_messages.';

/** BAND chat message type codes (the web app's own table) → a readable kind. Text (1) has none. */
const KINDS: Record<number, string> = {
  10: 'sticker',
  11: 'photo',
  12: 'gift',
  13: 'third_party',
  14: 'audio',
  15: 'voice_call',
  16: 'video_call',
  17: 'photo_list',
  50: 'video',
  51: 'location',
  52: 'file',
  53: 'contact',
  54: 'gif',
  55: 'giphy',
  101: 'invite',
  102: 'quit',
  103: 'message_period_changed',
  104: 'channel_profile_changed',
  105: 'channel_renamed',
  106: 'kick',
  107: 'voice_call_end',
  108: 'video_call_end',
  114: 'recalled',
};

/** A message's `extras` — a JSON string on the wire — as an object (unreadable → empty). */
function extrasOf(m: RawChatMessage): Rec {
  try {
    const parsed: unknown = JSON.parse(String(m.extras));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Rec) : {};
  } catch {
    return {};
  }
}

const recs = (v: unknown): Rec[] => (Array.isArray(v) ? v : v ? [v] : []).filter((x): x is Rec => typeof x === 'object' && x !== null);

/** Photo URLs in a photo message's extras (`photo` object or `photos` array). */
function photoUrls(ex: Rec): string[] {
  return [...recs(ex.photo), ...recs(ex.photos)]
    .map((p) => p.url ?? p.photo_url)
    .filter((u): u is string => typeof u === 'string');
}

/** One chat message, compact: who, when, text — and for a file, what to pass band_download_file. */
function compactMessage(m: RawChatMessage, names: Map<number, string>): Rec {
  const code = Number(m.messageTypeCode);
  const ex = extrasOf(m);
  const userNo = Number(m.userNo);
  const from = userNo > 0 ? (names.get(userNo) ?? `user ${userNo}`) : undefined;
  const normal = m.messageStatusType === 'NORMAL';
  let text = normal ? stripMarkup(m.content) || undefined : undefined;
  if (code === 101) {
    const invitees = recs(ex.invitees).map((i) => authorName(i)).filter(Boolean);
    const inviter = authorName(ex.inviter as Rec | undefined);
    if (inviter && invitees.length > 0) text = `${inviter} invited ${invitees.join(', ')}`;
  }
  if (code === 102 && from) text = `${from} left the chat`;
  const file = code === 52 ? ((ex.file as Rec | undefined) ?? ex) : undefined;
  const photos = code === 11 || code === 17 ? photoUrls(ex) : [];
  return prune({
    message_no: m.messageNo,
    message_id: m.messageId,
    from,
    kind: code === 1 ? undefined : (KINDS[code] ?? `type_${code}`),
    status: normal ? undefined : String(m.messageStatusType).toLowerCase(),
    text,
    file: file ? prune({ title: file.file_name ?? file.name, file_size: file.file_size ?? file.size }) : undefined,
    photos: photos.length > 0 ? photos : undefined,
    created_at: isoTime(m.createTime),
  });
}

/** A channel's latest message, compact; a placeholder with no text → undefined. */
function latest(m: unknown): Rec | undefined {
  if (typeof m !== 'object' || m === null) return undefined;
  const msg = m as Rec;
  const text = stripMarkup(msg.message ?? msg.content ?? msg.body);
  if (!text) return undefined;
  return prune({ from: authorName(msg.creator as Rec | undefined), text, at: msg.created_at });
}

function compactChannel(c: Rec): Rec {
  return prune({
    channel_id: c.channel_id,
    name: c.name,
    band: authorName(c.band as Rec | undefined),
    participant_count: c.participant_count,
    new_message_count: c.new_message_count,
    default: c.is_default_channel,
    updated_at: c.updated_at,
    latest_message: latest(c.latest_message),
  });
}

export function registerChatTools(server: McpServer, client: BandClient): void {
  server.registerTool(
    'band_list_chats',
    {
      description:
        "List a BAND group's chat channels — name, participants, unread count, last activity and latest message. " +
        `${SEE_HISTORY} ${UNTRUSTED_DESCRIPTION_SUFFIX}`,
      annotations: toolAnnotations({ title: 'List band chats', readOnly: true, openWorld: true }),
      _meta: LOOKUP,
      inputSchema: z.object({
        band_no: bandNoParam,
        view: bandView('compact keeps id, name, counts, last activity and latest message; full adds participants and settings.'),
      }),
    },
    async ({ band_no, view }) => {
      const data = await client.get<{ channels?: Rec[] }>(ENDPOINTS.CHAT_CHANNELS, { band_no });
      return respond(view, { channels: data.channels ?? [] }, (d) => ({ channels: d.channels.map(compactChannel) }), 'get_chat_channels');
    },
  );

  server.registerTool(
    'band_get_chat',
    {
      description:
        'Read one BAND chat channel — its band, participants, unread state and latest message. ' +
        `${SEE_HISTORY} ${UNTRUSTED_DESCRIPTION_SUFFIX}`,
      annotations: toolAnnotations({ title: 'Get a band chat', readOnly: true, openWorld: true }),
      _meta: LOOKUP,
      inputSchema: z.object({
        channel_id: z.string().trim().min(1).describe('The chat channel id — from band_list_chats.'),
        view: bandView('compact keeps the channel summary and participant names; full keeps every field.'),
      }),
    },
    async ({ channel_id, view }) => {
      const data = await client.get<{ channel?: Rec }>(ENDPOINTS.CHAT_SYNC, { channel_id, resolution_type: 4 });
      return respond(
        view,
        data,
        (d) => {
          const c = d.channel ?? {};
          const participants = Array.isArray(c.participants) ? (c.participants as Rec[]) : [];
          return {
            ...compactChannel(c),
            participants: participants.map((p) => authorName(p)).filter((n): n is string => n !== undefined),
          };
        },
        'sync_chat_channel',
      );
    },
  );

  server.registerTool(
    'band_get_chat_messages',
    {
      description:
        "Read a BAND chat channel's message history, oldest to newest: sender, text, time, and any file or photos " +
        '(a file message carries the message_id band_download_file takes with channel_id). Returns the newest `limit` ' +
        'messages; pass next_before as `before` to page further back. Reading does not mark messages read. ' +
        UNTRUSTED_DESCRIPTION_SUFFIX,
      annotations: toolAnnotations({ title: 'Read chat messages', readOnly: true, openWorld: true }),
      _meta: familyMeta('lookup', { aliases: ['band chat history', 'chat messages'] }),
      inputSchema: z.object({
        channel_id: z.string().trim().min(1).describe('The chat channel id — from band_list_chats.'),
        limit: z.number().int().min(1).max(100).default(50).describe('How many messages, 1–100 (default 50).'),
        before: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Read messages older than this message_no — the previous answer’s next_before. Omit for the newest.'),
        view: bandView('compact keeps number, id, sender, kind, text, file and photos, time; full keeps every field.'),
      }),
    },
    async ({ channel_id, limit, before, view }) => {
      const sync = await client.get<{ channel?: Rec }>(ENDPOINTS.CHAT_SYNC, { channel_id, resolution_type: 4 });
      const page = await client.chatHistory(channel_id, { limit, ...(before !== undefined ? { before } : {}) });
      const channel = sync?.channel ?? {};
      const raw = { channel, ...page, messages: page.messages.map((m) => ({ ...m, extras: extrasOf(m) })) };
      return respond(
        view,
        raw,
        () => {
          const participants = Array.isArray(channel.participants) ? (channel.participants as Rec[]) : [];
          const names = new Map(participants.map((p) => [Number(p.user_no), authorName(p) ?? `user ${String(p.user_no)}`]));
          return prune({
            channel_id,
            name: channel.name,
            messages: page.messages.map((m) => compactMessage(m, names)),
            next_before: page.messages.length > 0 && page.from > page.lowest ? page.from : undefined,
            oldest_message_no: page.lowest,
            latest_message_no: page.latest,
          });
        },
        'chat_history',
      );
    },
  );
}
