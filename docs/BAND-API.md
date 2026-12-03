# BAND web API — protocol notes

What band-mcp relies on, observed from the band.us web app's own requests and
verified live against a real account. BAND publishes no documentation for this
API; it may change without notice. No cookie, key, band, member or post id from
a real account appears in this repo — every value below is a placeholder.

## Hosts

| Host | What | Reached by |
|---|---|---|
| `https://www.band.us/` | the web app | the user's browser only |
| `https://auth.band.us/` | session + signing key (`/s/login/getKey`) | the user's browser only (through the bridge) |
| `https://api-us.band.us/` | the JSON API every tool calls | this server (plain Node `fetch`) |
| `https://cloudstorage.naver.com/` (as returned) | a file's bytes, at a signed, short-lived link | this server, with NO session headers |
| `wss://chat-kr-ss{1..4}.band.us/chat` | chat message history | this server (Node's built-in WebSocket) |

Only the US API host is used for the API.

## Session bootstrap

Two things come from the user's signed-in `https://www.band.us/` tab through
the fetchproxy bridge (ContextMint Bridge), lifted together and single-flight:

1. **Cookies** `band_session`, `ai`, `as`, `di`, `BBC`, `language` — exactly
   this cookie scope is declared to the bridge. `band_session` is a JWT whose
   `exp` claim gives the session lifetime (a few days).
2. **The signing key**, from
   `GET https://auth.band.us/s/login/getKey?_t=<ms>&callback=authCallBack_<ms>`.
   - It must be fetched **through the tab**: from Node it answers an empty
     `secretKey`.
   - The callback name must be `authCallBack_<_t>` or the body is empty.
   - The body is JavaScript (JSONP). The fields are read with regexes:
     `secretKey: '<…>'`, `isJwtType: true|false`, `timeCorrection: <ms>`,
     `authenticateState: "<…>"`. Anything but `USER` means not signed in.

The session is cached in memory. It is lifted again when within 10 minutes of
the JWT's `exp`, or once after a `300` answer (below). The server never calls
`auth.band.us/_auth/refresh.jsonp`: rotating the token from Node could sign the
browser out, and the browser renews its own session when the user visits
band.us.

## Signing a request

Every request is `GET|POST https://api-us.band.us<path>?ts=<ms>[&<query>]`:

- `ts` = `Date.now() + clockSkew`, where clockSkew = getKey's `timeCorrection`
  minus the local clock at the moment getKey was fetched.
- `ts` is the first query parameter. The query is percent-encoded, with `'`
  encoded as `%27`. JSON-valued params are sent as their JSON text.
- Header `md` = base64( HMAC-SHA256( key, `<path>?<query>` ) ), over exactly the
  path and query as sent. `key` = base64url-decode(`secretKey`) when
  `isJwtType` is true, else the UTF-8 bytes of `secretKey`.
- For POST the body is `application/x-www-form-urlencoded` and is **not** part
  of the signature; the URL is `<path>?ts=<ms>`.

Other headers: `akey` (the web app's static, public application key),
`language: en`, `DEVICE-TIME-ZONE-ID: <IANA zone>`,
`DEVICE-TIME-ZONE-MS-OFFSET: <offset in ms, e.g. -18000000>`, and `cookie`.

## Responses

Always HTTP 200 with `{ "result_code": <n>, "result_data": … }`.

| `result_code` | Meaning | Handling |
|---|---|---|
| `1` | ok | `result_data` is the answer |
| `300` | not authorized (expired session or stale key) | drop the session, lift it again, retry once; a second `300` is a session error. A session lifted for that same call is not re-lifted (the browser would hand back the same one), and concurrent `300`s share one re-lift |
| `1000` | deleted / not found | tool error |
| `200`, `251` | "Temporary/Unknown error" — usually a bad or missing parameter | tool error |

Any other code is a tool error carrying `result_data.message`.

An answer that is not this envelope at all (an outage page, a proxy error) is
a tool error for a read. For a write it is reported as *outcome unknown*: the
POST may have been applied before something else answered, so the user is told
to re-read the post or comments before retrying.

## Read endpoints

| Endpoint | Params | Answer |
|---|---|---|
| `/v2.1.0/get_profile` | — | the signed-in user (healthcheck probe) |
| `/v1.2.0/get_news_count` | `without_post_news=false`, `without_album_news=false`, `with_chat_message_count=true`, `feed_version=2` (all required) | `new_feed_count`, `new_chat_message_count`, `news_count` |
| `/v2.1.0/get_band_list_with_filter` | `fields=band.band_no,band.name,band.member_count,band.cover`, `include_restricted=false` (both required) | an ARRAY of `{ band: {…} }` |
| `/v2.3.0/get_band_information` | `band_no` | `{ band }` |
| `/v2.0.0/get_members_of_band` | `band_no` | `{ member_count, members: [{ name, role, user_no, me, online, created_at, … }] }` |
| `/v2.0.0/get_posts_and_announcements` | `band_no`, `resolution_type=4`, + the previous page's `next_params` | `{ items: [{ type: "post" \| "announcement", post \| announcement }], paging: { next_params } }` |
| `/v2.0.0/get_post` | `band_no`, `post_no` | `{ post }` |
| `/v2.3.0/get_comments` | `band_no`, `content_key={"content_type":"post","post_no":N}` | `{ items, paging, total }` |
| `/v2.0.0/get_band_notices` | `band_no`, `limit` | the band's notices |
| `/v2.0.0/search_posts` | `band_no`, `query` | `{ items, paging, post_total, comment_total }` |
| `/v1.6.0/get_schedules` | `band_no`, `start_at=YYYYMMDD`, `future_end_at=YYYYMMDD`, `calendars=[{"is_default":true}]` (`[]` returns nothing; omitted is an error) | `{ items: [{ schedule_id, name, description, start_at, end_at, is_all_day, schedule_type, subscribed_calendar }] }` |
| `/v1.6.0/get_schedule` | `band_no`, `schedule_id` | the event |
| `/v2.0.0/get_chat_channels` | `band_no` | `{ channels: [{ channel_id, name, participant_count, new_message_count, updated_at, … }] }` |
| `/v2.0.3/sync_chat_channel` | `channel_id`, `resolution_type=4` | `{ channel: { …, latest_message, participants: [{ user_no, name, … }], oldest_readable_message_no } }` |
| `/v2.0.1/get_files` | `band_no`, `limit`, + `next_params` | the band's files, newest first (the Attachments tab): `{ items: [{ file_id, file_name, extension, file_size, origin, post_no, author, created_at, is_restricted, expires_at }], paging, total }` |

Paging: `paging.next_params` is an object (or `null` on the last page). The
server hands it out as an opaque cursor (base64url JSON) and spreads its keys
back into the next request's query.

Times (`created_at`, `updated_at`) are epoch milliseconds. Post and comment
text carries BAND inline markup such as `<band:refer user_no="…">Name</band:refer>`
and `<band:hashtag>…</band:hashtag>`; the compact view keeps the inner text.

Attachments: get_post sends `post.attachment.file` as an object keyed by file
id, the feed as an array; each file is `{ id, title, extension, file_size,
is_restricted, origin, created_at, expires_at }`. `expires_at` of
`2147483647000` means it never expires. A comment's one file is
`comment.file = { id, title, file_size, expires_at }`. Neither carries a
download URL.

## Files (download)

A download is two steps, the way the web app's download button works:

1. Ask the API for a signed link:

   | Endpoint | Params | Answer |
   |---|---|---|
   | `/v1.1/get_file_url` | `band_no`, `file_id` | `{ url, token }` — a post file (or any file in `get_files`) |
   | `/v2.0.0/get_file_url_by_comment` | `band_no`, `content_key={"content_type":"post_comment","post_no":N,"comment_id":C}`, `is_https_enabled=true` | `{ file_url }` |
   | `/v1.0.0/get_chat_file_url` | `channel_id`, `msg_id` (the message's `messageId`) | `{ file_url }`; answered `{}` when the message has no file |

   An unknown file id answers `result_code 200` "The file does not exist."

2. `GET` the link from Node **with no cookie, key or BAND header**: the link
   carries its own token (`?tc=…`). It answers the bytes with
   `Content-Type` and `Content-Disposition: attachment; filename*=UTF-8''…`.
   A stale or tampered link answers **HTTP 401** (an HTML page). The link's
   query is a credential: it never appears in an error.

A restricted file (`is_restricted: true`) and an expired one (`expires_at` in
the past) are reported before step 1 when `post_no` is given.

## Chat history

`sync_chat_channel` carries only the latest message. The history comes from
BAND's chat **session server**, over a WebSocket, as the web app reads it:

- Host: `wss://<host>/chat`, where `<host>` is
  `chat-kr-ss{1,2,3,4}.band.us`, picked as (sum of the channel id's character
  codes) mod 4. That is the web app's built-in fallback list; it can also ask
  `routing.chat.naver.com/routing/getRouting?serviceId=band`, which this
  server does not, so it only ever dials those four hosts.
- Frames are JSON:
  `{ ver: "3", cmd, svcid: "band", cid: <channel_id>, sid, tid, bdy }`, and each
  answer echoes `tid` with `retCode` (`0` = ok), `retMsg` and `bdy`. Frames
  without a waiting `tid` are pushes (new messages, presence) and are ignored.
- `cmd 100` **connect**: `sid: null`, `bdy: { uno: <userNo>, devType: 2001,
  accTkn: '{"authTokenValue":"<band_session JWT>"}', auth: "SEND", libVer,
  osVer, devName, locale, timezone, clientId, windowId }` → `bdy.sid`, used on
  every later frame. A bad token answers `retCode 102` "SS: illegal request".
  No other credential is needed: the `band_session` cookie the bridge already
  lifts is the token, and `userNo` is its claim.
- `cmd 5003` **recent**: `{ messageNo: 0, recentMessageCount: 1 }` →
  `{ firstMessageNo, lastMessageNo, userFirstMessageNo, messageList, … }`: the
  channel's bounds (`userFirstMessageNo` = where this user joined).
- `cmd 5001` **range**: `{ fromMessageNo, toMessageNo }` →
  `{ messageList: [{ messageId, messageNo, userNo, writerId, content,
  messageTypeCode, messageStatusType, extras (a JSON string), createTime (ms),
  readCount, … }] }`. The web app reads 20 at a time; so does this server.
- Message types (`messageTypeCode`): `1` text, `10` sticker, `11` photo,
  `17` photo list, `14` audio, `50` video, `51` location, `52` file,
  `53` contact, `54` gif, `101` invite, `102` quit, `106` kick, `114`
  recalled, and call events. `messageStatusType` is `NORMAL`, `HIDDEN` or
  `BLIND`. A message carries no sender name: names come from
  `sync_chat_channel`'s participants by `user_no`.
- Read-only: this server never sends `cmd 3004` (ack, which marks messages
  read) or any send command, and closes the socket after each page.

## Write endpoints

POST, form-urlencoded body, URL `<path>?ts=<ms>`, `md` over that URL. Fields
are sent in this order:

- `/v2.0.2/create_post` — `band_no`, `content`, `set_band_notice=false`,
  `set_major_band_notice=false`, `set_linked_band_notice=`,
  `copiable_state=`, `should_disable_comment=false`, `band_notice_unset_at=`,
  `purpose=create`.
- `/v2.3.0/create_comment` — `band_no`, `member_type=membership`, `body`,
  `photos=`, `file=`, `video=`, `content_key={"content_type":"post","post_no":N}`,
  `is_secret=false`, `resolution_type=4`.

Content is plain text (BAND may interpret its own inline markup). RSVP and
every other write are out of scope.
