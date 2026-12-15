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

## Speaking without saved phrases

`/say` first looks for a saved phrase. If there is none, it reads `<verb> [<component>]`
against what the connected targets last reported:

- `play` / `stop` set a toggle named Play or Playing to 1 / 0 (`stop` presses a Stop pulse first
  if the COMP has one); any other verb presses the pulse, or flips the toggle, with that name or
  label (`next`, `save cue`, `go to done`, `loop folder`). `reset` also finds Initialize.
- The component is its name with spaces (`media sequencer`) or any word of it (`lfo`, `ramp`).
- Without a component: `start`, `stop` and `reset` go to the COMP named `timer`; any other verb
  works when only one COMP has it (or one COMP is called that, like `blackout`), otherwise the
  answer asks which one ("Play what? Say play lfo ramp or media sequencer.").
- Anything that is not a verb becomes a note, as before.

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
its own key; the hub keeps only the key's hash. From the lab:

- `POST /rooms {"name":"anna-ben"}` makes a room and answers its key once
- `GET /rooms` lists rooms (the admin sees all with their owner, a member its own)
- `POST /rooms/reset {"name":...}` gives the room a new key; the old key and its connections end
- `DELETE /rooms {"name":...}` removes a room and all it holds

The control page does this under Hub > Rooms and gives a join link
(`#join=<room>:<key>`, kept in the link's fragment, so it never reaches a server) and a QR code.

## Keys and roles

The lab has one admin key, `HUB_TOKEN`, and a key per member. The hub keeps only the
hash of a member key. A member key works everywhere the lab key does (page, TD, phrases,
`/ws`), with these limits:

| | Member | Admin |
|---|---|---|
| Use the lab's controls | yes | yes |
| Phrases | add; change and delete their own | everyone's |
| Rooms | make up to 3, then reset or remove their own | every room |
| Lab settings (`/settings`) | no | yes |
| Keys | renew their own | make, rename, reset, remove |

- `GET /me` answers who a key is: `{"role":"admin"|"member"|"room", "id", "name"}`
- `POST /keys {"name":"Anna's phone"}` (admin) makes a key and answers it once; `GET /keys` lists them
- `PATCH /keys {"id","name"}` renames; `POST /keys/reset {"id"}` gives a new key; `DELETE /keys {"id"}` removes one
- `POST /keys/renew` (a member) gives that member a new key

Resetting, renewing or removing a key stops the old one at once and closes its connections.
Phrases and rooms remember who made them (`by`). Older ones, and anything made with the
admin key, count as the admin's. When a key is removed, what it made stays.
On the page: Hub > Keys for the admin, Hub > My key for a member.

## Next (Phase 2)

A TD component that opens that WebSocket, reconnects on drop, exposes only tagged
operators, and runs pulse/set/toggle from incoming commands.
