# band-mcp

Unofficial BAND (band.us) MCP (`@chrischall/band-mcp`): bands, posts,
comments, notices, calendar events, members, chats and chat history, and
file downloads; writes to BAND are `band_create_post` and
`band_create_comment` only, both confirm-gated (`band_download_file` writes
only a local file, never overwriting).
stdio transport, tool prefix `band_`.

## Commands

```bash
npm run build          # tsc → dist/, then mcp-utils-bundle → dist/bundle.js (the .mcpb entry, runs with NO node_modules)
npm test               # typecheck + vitest (server-boot spawns the built artifacts — build first)
npm run test:coverage  # 100% thresholds, run by CI
npm run skills:check   # the generated fleet sections in skills/band/SKILL.md are current (after a build)
```

## How it talks to BAND (fetchproxy *bootstrap*)

- The bridge lifts the band.us session cookies and fetches the per-session
  signing key (`auth.band.us/s/login/getKey`) through the signed-in
  `https://www.band.us/` tab. getKey fetched from Node returns an EMPTY
  `secretKey`, so it must go through the tab. Every API call is then plain
  Node `fetch` to `https://api-us.band.us` with an `md` HMAC signature header.
- Never call `auth.band.us/_auth/refresh.jsonp` from Node: rotating the token
  could sign the browser out. The browser renews its own session.
- No cookie or secret value may appear in an error, result or log.
- File downloads (`client.download`) fetch BAND's signed, short-lived link
  with NO session headers; never add them, and never print the link's query.
- Chat history (`src/chat.ts`) is a WebSocket to BAND's chat server,
  authenticated with the `band_session` JWT. Read-only: never send cmd 3004
  (ack — marks messages read) or any send command.

## Layout

- `src/tools/index.ts` — `TOOL_REGISTRARS`, the ONE registrar list.
  `src/index.ts` registers it and `tests/manifest-roster.test.ts` drives it. A
  new tool also needs a `manifest.json` `tools` entry and a README row (both
  tested), and `tests/server-boot.test.ts` `minTools` raised.
- `skills/band/SKILL.md` — the MCP-usage skill (shipped with the plugin).
  `tests/docs.test.ts` requires it to name exactly the registered tools. The
  `<!-- fleet:… -->` sections are generated (`npx mcp-utils-skill-sections
  --write` after a build): fix their source (`manifest.json` `user_config`,
  `mint.yaml`, `_meta.mint`), never the generated text.
- `skills/band-fpx/` — the standalone fpx skill; independent of the server.
  `references/fpx-setup.md` is a verbatim copy of `@fetchproxy/cli`'s
  `skill-reference/SETUP.md`: refresh it from the CLI, don't edit it.
- `src/endpoints.ts` — every API path, the only place one is written.
  `docs/BAND-API.md` holds the protocol notes (signing, bootstrap, endpoints);
  every `/vX.Y.Z/<endpoint>` literal in `src/` must appear in it (tested).
- Env vars: a new one goes in `mint.yaml`, `server.json`, the README
  configuration table and a `manifest.json` `user_config` setting (all tested
  against `mint.yaml`).

## Rules specific to this repo

- The repo is public: no real band names, member names or ids anywhere —
  fixtures use placeholder values.
- Out of scope, by decision: RSVP writes, and any write beyond create post /
  create comment (sending chat messages included).
- Tests make no network calls.

Fleet-wide conventions (version-carrying files, release rules, packaging) live in
`chrischall/workflows` `docs/fleet-conventions.md`.
