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
and listens for `{"type":"command","address":...,"args":...}` messages. It can report
state back by sending `{"type":"state","state":{...}}`.

## Next (Phase 2)

A TD component that opens that WebSocket, reconnects on drop, exposes only tagged
operators, and runs pulse/set/toggle from incoming commands.
