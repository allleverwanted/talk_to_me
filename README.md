# talk-to-me hub (Phase 1)

Cloudflare Worker + Durable Object. One always-on room ("Hub") that stores commands,
keeps a live WebSocket per target (TD/Max project), remembers the latest state per
target, and checks a token on every request.

## Deploy

1. `npm install`
2. `npx wrangler secret put HUB_TOKEN` — paste a long random string (`openssl rand -hex 16`)
3. `npx wrangler deploy`
4. Note the URL it prints, e.g. `https://talk-to-me.<account>.workers.dev`

## EU data location

The Hub Durable Object is pinned to the EU (`env.HUB.jurisdiction("eu").idFromName("main")`),
so it runs and stores its data in EU data centers only. An EU object is a separate object from the
earlier non-EU one: data is not moved. When this was switched (2026-12-07) the saved commands were
exported with `GET /commands` and posted back with `POST /commands`.

## Quick test

```bash
HUB=https://talk-to-me.<account>.workers.dev
KEY=<your HUB_TOKEN>

curl -s "$HUB/ping" -H "X-Key: $KEY"

curl -s -X POST "$HUB/commands" -H "X-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"phrase":"start","target":"lab2-td","address":"/timer1/start","args":[1]}'

curl -s -X POST "$HUB/say" -H "X-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"text":"start"}'
```

A target (TD/Max) connects to `wss://talk-to-me.<account>.workers.dev/ws?target=lab2-td&key=<HUB_TOKEN>`
and listens for `{"type":"command","address":...,"args":...,"kind"?,"live"?}`,
`{"type":"create",...}` (make a parameter) and `{"type":"describe","comp":...}` messages.
It reports back with `{"type":"state",...}` (stored), `{"type":"values",...}`,
`{"type":"inner",...}` and `{"type":"result",...}` (passed to open pages, not stored).
Control pages connect to `/ws?role=page&room=<room>&key=<key>`; `POST /create` and
`POST /describe` do the same for clients without that line.

## Rooms

Every route and `/ws` take `?room=<name>` (or header `X-Room`); without it the room is
`lab`, the original hub and its data. Each room is its own Durable Object in the EU with
its own key; the hub keeps only the key's hash. With the lab key (`HUB_TOKEN`):

- `POST /rooms {"name":"anna-ben"}` makes a room and answers its key once
- `GET /rooms` lists rooms; `DELETE /rooms {"name":...}` removes one and all it holds

The control page does this under Hub > Rooms and gives a join link
(`#join=<room>:<key>`, kept in the link's fragment, so it never reaches a server) and a QR code.

## Next (Phase 2)

A TD component that opens that WebSocket, reconnects on drop, exposes only tagged
operators, and runs pulse/set/toggle from incoming commands.
