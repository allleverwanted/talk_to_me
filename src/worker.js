// talk-to-me hub — Cloudflare Worker + Durable Object
//
// One always-on "room" (the Hub Durable Object) that:
//  - stores commands (phrase -> target/address/args)
//  - holds a live WebSocket per target (TD/Max project)
//  - keeps the latest reported state per target
//  - checks a token on every request
//
// Rooms: every route and /ws take ?room=<name> (or header X-Room); no room = "lab".
// Each room is its own Durable Object with its own key.
// Lab keys: HUB_TOKEN is the admin key; members each have their own key (only its hash is kept).
//   GET  /me                       who this key is: {role:"admin"|"member"|"room", id, name}
//   POST /keys {name}              (admin) make a member key, shown once;  GET /keys  list
//   PATCH /keys {id,name}          (admin) rename;  POST /keys/reset {id}  (admin) new key, old one dead
//   DELETE /keys {id}              (admin) remove;  POST /keys/renew  (a member) a new key for itself
//   POST /rooms {name}             (lab, admin or member; a member owns at most 3) make a room; its key once
//   GET  /rooms                    admin: every room; member: its own
//   POST /rooms/reset {name}       (owner or admin) new room key; the old one and its connections end
//   DELETE /rooms {name}           (owner or admin) remove a room and everything in it
//   GET|POST /settings             (admin) a shared JSON blob, for later (shared layout)
// Phrases remember who made them (by); a member changes or deletes only its own, the admin any.
// Routes (all need header "X-Key: <the room's key>" or ?key=):
//   GET  /ping                              health check
//   POST /command  {target,address,args}    send a command to a target now
//   POST /say      {text}                   a saved phrase, else "<verb> [<component>]" (see voiceCommand), else a note
//   GET  /commands                          list saved commands
//   POST /commands {phrase,target,address,args}   save/update a command
//   DELETE /commands {phrase}               remove a command
//   GET  /state?target=lab2-td              latest reported state for a target
//   GET  /notes                             unmatched speech, newest last
//   GET  /ws?target=lab2-td&key=...         TD/Max connects here (WebSocket upgrade)
//   POST /create {target,comp,name,label,kind,min,max,def,opts,link}   ask TD to make a parameter
//   POST /describe {target,comp}            ask TD what is inside a COMP (answer goes to pages)
//   GET  /ws?role=page&key=...              a control page connects here: it sends
//        {type:"command"|"create"|"describe"|"remove", target, ...} and gets every "state",
//        "values", "inner" and "result" message the targets send (only state is stored)
// Browser calls (control page in /docs) are allowed via CORS; the token still applies.

export class Hub {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    // No in-memory socket list: Cloudflare already keeps every open
    // socket, tagged with its target name, across hibernation. Asking it
    // directly (getWebSockets(tag)) can't go stale.
  }

  // The live socket for a target, or null. Only ever one per target,
  // because a new connection closes the older ones (see handleSocketUpgrade).
  socketFor(target) {
    const list = this.state.getWebSockets(target);
    return list.length ? list[list.length - 1] : null;
  }

  connectedTargets() {
    const names = new Set();
    for (const ws of this.state.getWebSockets()) {
      const tag = this.state.getTags(ws)[0];
      if (tag && tag !== PAGE) names.add(tag);
    }
    return [...names];
  }

  async fetch(request) {
    const url = new URL(request.url);
    // The room this object is (set by the front Worker on every request; never taken from the client).
    this.room = request.headers.get(ROOM_HEADER) || "lab";

    // Internal calls from the lab object (never reachable from outside: the front Worker refuses /_ paths).
    if (url.pathname.startsWith("/_")) return this.internal(request, url);

    if (url.pathname === "/ws") {
      return this.handleSocketUpgrade(request, url);
    }

    this.who = await this.identify(request, url);
    if (!this.who) {
      return json({ ok: false, error: "bad key", msg: this.room === "lab" ? "The hub token is wrong." : `Wrong key, or no room called ${this.room}.` }, 401);
    }

    if (url.pathname === "/me") return json({ ok: true, ...this.who });
    if (url.pathname === "/rooms" || url.pathname === "/rooms/reset") return this.rooms(request, url);
    if (url.pathname.startsWith("/keys")) return this.keys(request, url);
    if (url.pathname === "/settings") return this.settings(request);

    if (url.pathname === "/ping") {
      return json({ ok: true, msg: "ok", targets: this.connectedTargets(), pages: this.state.getWebSockets(PAGE).length });
    }

    if (url.pathname === "/commands" && request.method === "GET") {
      const commands = (await this.state.storage.get("commands")) || {};
      return json({ ok: true, commands });
    }

    if (url.pathname === "/commands" && request.method === "POST") {
      const body = await readBody(request);
      const { phrase, target, address, args } = body;
      if (!phrase || !target || !address) {
        return json({ ok: false, error: "need phrase, target, address" }, 400);
      }
      const commands = (await this.state.storage.get("commands")) || {};
      const k = normalize(phrase);
      if (commands[k] && !this.mayChange(commands[k])) return this.notYours(commands[k]);
      commands[k] = { phrase, target, address, args: args || [], by: this.byline() };
      await this.state.storage.put("commands", commands);
      return json({ ok: true, msg: `saved: ${phrase}` });
    }

    if (url.pathname === "/commands" && request.method === "DELETE") {
      const body = await readBody(request);
      const commands = (await this.state.storage.get("commands")) || {};
      const k = normalize(body.phrase || "");
      if (commands[k] && !this.mayChange(commands[k])) return this.notYours(commands[k]);
      delete commands[k];
      await this.state.storage.put("commands", commands);
      return json({ ok: true });
    }

    if (url.pathname === "/command" && request.method === "POST") {
      const body = await readBody(request);
      const { target, address, args } = body;
      if (!target || !address) return json({ ok: false, error: "need target, address" }, 400);
      const sent = this.sendTo(target, commandFor(body, false));
      return json({
        ok: sent,
        msg: sent
          ? `Sent ${spoken(address)} to ${target}.`
          : `${target} is not connected right now.`,
      });
    }

    // Ask a target to make a parameter (create) or to list what is inside a COMP (describe).
    // TD answers on its socket with "result" / "inner", which go to the open pages.
    if ((url.pathname === "/create" || url.pathname === "/describe" || url.pathname === "/remove") && request.method === "POST") {
      const body = await readBody(request);
      const payload = url.pathname === "/create" ? createFor(body) : url.pathname === "/remove" ? removeFor(body) : describeFor(body);
      if (!body.target || !payload) return json({ ok: false, error: "need target and comp (create: name, kind)" }, 400);
      const sent = this.sendTo(body.target, payload);
      return json({ ok: sent, msg: sent ? `Asked ${body.target}.` : `${body.target} is not connected right now.` });
    }

    if (url.pathname === "/say" && request.method === "POST") {
      const body = await readBody(request);
      const text = String(body.text || "").trim();
      if (!text) return json({ ok: false, error: "empty", msg: "I didn't hear anything." }, 400);
      const normalized = normalize(text);

      // "status" / "state" are a special, built-in phrase: not a command
      // to send to TD, but a question about what's currently connected
      // and what each target last reported. Works for any client that
      // calls /say, not just this one Shortcut.
      if (normalized === "status" || normalized === "state") {
        const targets = this.connectedTargets();
        const states = (await this.state.storage.get("states")) || {};
        const msg = targets.length
          ? targets.map((t) => statusSentence(t, states[t])).join(" ")
          : "Nothing is connected right now.";
        return json({ ok: true, matched: true, msg, targets, states });
      }

      const commands = (await this.state.storage.get("commands")) || {};
      const hit = commands[normalized];
      if (hit) {
        const sent = this.sendTo(hit.target, { type: "command", address: hit.address, args: hit.args });
        const msg = sent
          ? `Done. Sent ${hit.phrase} to ${hit.target}.`
          : `I know ${hit.phrase}, but ${hit.target} is not connected right now.`;
        return json({ ok: true, matched: true, msg, sent, target: hit.target, address: hit.address });
      }
      // No saved phrase: a verb, optionally with a component name ("stop lfo", "play media sequencer").
      const states = (await this.state.storage.get("states")) || {};
      const live = {};
      for (const t of this.connectedTargets()) if (states[t]) live[t] = states[t];
      const voice = voiceCommand(normalized, live);
      if (voice.hit) {
        const h = voice.hit;
        const sent = this.sendTo(h.target, { type: "command", address: h.address, args: h.args });
        const msg = sent ? `Done. ${h.say}.` : `${h.target} is not connected right now.`;
        return json({ ok: true, matched: true, msg, sent, target: h.target, address: h.address, args: h.args });
      }
      if (voice.ask) return json({ ok: true, matched: false, msg: voice.ask });
      // No AI yet (Phase 6) — fall back to a note.
      const notes = (await this.state.storage.get("notes")) || [];
      notes.push({ text, at: new Date().toISOString() });
      await this.state.storage.put("notes", notes.slice(-200));
      return json({ ok: true, matched: false, msg: `That's not a command, so I saved it as a note: ${text}` });
    }

    if (url.pathname === "/notes" && request.method === "GET") {
      const notes = (await this.state.storage.get("notes")) || [];
      return json({ ok: true, notes });
    }

    if (url.pathname === "/state" && request.method === "GET") {
      const target = url.searchParams.get("target");
      const states = (await this.state.storage.get("states")) || {};
      const live = this.connectedTargets();
      const describe = (t) =>
        live.includes(t) ? statusSentence(t, states[t]) : `${t} is not connected right now.`;
      const msg = target
        ? describe(target)
        : live.length
          ? live.map(describe).join(" ")
          : "Nothing is connected right now.";
      return json({ ok: true, msg, state: target ? states[target] || null : states });
    }

    return json({ ok: false, error: "unknown path" }, 404);
  }

  // Who a key is, or null. Lab: the hub token is the admin, member keys are looked up by hash.
  // Any other room: the key made when the room was created (only its hash is kept).
  async identify(request, url) {
    const given = request.headers.get("X-Key") || url.searchParams.get("key") || "";
    if (!given) return null;
    const now = Date.now();
    if (this.room === "lab") {
      if (given === this.env.HUB_TOKEN) return ADMIN;
      const hash = await sha256(given);
      const keys = (await this.state.storage.get("keys")) || {};
      const id = Object.keys(keys).find((k) => keys[k].hash === hash);
      if (!id) return null;
      if (now - (keys[id].lastUsed || 0) > 3600e3) { keys[id].lastUsed = now; await this.state.storage.put("keys", keys); }   // at most one write an hour
      return { role: "member", id, name: keys[id].name };
    }
    const hash = await this.state.storage.get("keyHash");
    if (!hash || (await sha256(given)) !== hash) return null;
    const last = (await this.state.storage.get("lastUsed")) || 0;
    if (now - last > 3600e3) await this.state.storage.put("lastUsed", now);
    return { role: "room", id: "room", name: this.room };
  }

  isAdmin() { return this.who && this.who.role === "admin"; }
  byline() { return { id: this.who.id, name: this.who.name }; }
  // A member changes only what it made; the admin (and anyone in a room other than lab) anything.
  // Things made before owners were recorded count as the admin's.
  mayChange(thing) {
    if (!this.who || this.who.role !== "member") return true;
    return !!(thing && thing.by && thing.by.id === this.who.id);
  }
  notYours(thing) {
    const by = (thing && thing.by && thing.by.name) || "admin";
    return json({ ok: false, error: "not yours", msg: `That was made by ${by}; only they or the admin can change it.` }, 403);
  }
  adminOnly() { return json({ ok: false, error: "admin only", msg: "Only the admin key can do that." }, 403); }

  // Lab member keys. The admin makes, renames, resets and removes them; a member can renew its own.
  async keys(request, url) {
    if (this.room !== "lab") return json({ ok: false, error: "keys are managed from the lab" }, 403);
    const keys = (await this.state.storage.get("keys")) || {};
    const body = request.method === "GET" ? {} : await readBody(request);
    if (url.pathname === "/keys/renew" && request.method === "POST") {
      if (this.who.role !== "member") return json({ ok: false, error: "not a member key", msg: "Only a member key can renew itself; the admin key is the hub token." }, 400);
      const key = newKey();
      keys[this.who.id].hash = await sha256(key);
      await this.state.storage.put("keys", keys);
      this.closeSocketsOf(this.who.id, "key renewed");
      return json({ ok: true, id: this.who.id, name: this.who.name, key, msg: "New key made; the old one no longer works." });
    }
    if (!this.isAdmin()) return this.adminOnly();
    if (url.pathname === "/keys" && request.method === "GET") {
      return json({ ok: true, keys: Object.entries(keys).map(([id, k]) => ({ id, name: k.name, created: k.created, lastUsed: k.lastUsed || null })) });
    }
    if (url.pathname === "/keys" && request.method === "POST") {
      const name = cleanName(body.name);
      if (!name) return json({ ok: false, error: "bad name", msg: "Give the key a name, e.g. Anna's phone (1 to 40 characters)." }, 400);
      const id = newKey().slice(0, 8), key = newKey();
      keys[id] = { name, hash: await sha256(key), created: new Date().toISOString(), lastUsed: null };
      await this.state.storage.put("keys", keys);
      return json({ ok: true, id, name, key, msg: `Key for ${name} made. It is shown once.` });
    }
    const id = String(body.id || "");
    if (!keys[id]) return json({ ok: false, error: "unknown key", msg: "No such key." }, 404);
    if (url.pathname === "/keys" && request.method === "PATCH") {
      const name = cleanName(body.name);
      if (!name) return json({ ok: false, error: "bad name", msg: "A name is 1 to 40 characters." }, 400);
      keys[id].name = name;
      await this.state.storage.put("keys", keys);
      return json({ ok: true, id, name });
    }
    if (url.pathname === "/keys/reset" && request.method === "POST") {
      const key = newKey();
      keys[id].hash = await sha256(key);
      await this.state.storage.put("keys", keys);
      this.closeSocketsOf(id, "key reset");
      return json({ ok: true, id, name: keys[id].name, key, msg: `New key for ${keys[id].name}; the old one no longer works.` });
    }
    if (url.pathname === "/keys" && request.method === "DELETE") {
      const name = keys[id].name;
      delete keys[id];
      await this.state.storage.put("keys", keys);
      this.closeSocketsOf(id, "key removed");
      return json({ ok: true, msg: `Key for ${name} removed. What it made stays.` });
    }
    return json({ ok: false, error: "method" }, 405);
  }

  // Close every connection that was opened with one member key (TD or page).
  closeSocketsOf(id, reason) {
    for (const ws of this.state.getWebSockets(KEY_TAG + id)) { try { ws.close(1000, reason); } catch (_) {} }
  }

  // Rooms, from the lab: the admin manages all; a member makes up to MAX_ROOMS and manages its own.
  async rooms(request, url) {
    if (this.room !== "lab") return json({ ok: false, error: "rooms are managed from the lab" }, 403);
    const list = (await this.state.storage.get("rooms")) || {};
    const owner = (r) => r.by || { id: "admin", name: "admin" };
    if (request.method === "GET") {
      const visible = Object.entries(list).filter(([, r]) => this.isAdmin() || owner(r).id === this.who.id);
      const rooms = await Promise.all(visible.map(async ([name, r]) => {
        let info = {};
        try { info = await (await roomStub(this.env, name).fetch(internalUrl("/_info"), { headers: { [ROOM_HEADER]: name } })).json(); } catch (_) {}
        return { name, created: r.created, lastUsed: info.lastUsed || null, targets: info.targets || [], pages: info.pages || 0, by: owner(r) };
      }));
      return json({ ok: true, rooms, max: this.isAdmin() ? null : MAX_ROOMS });
    }
    const body = await readBody(request);
    const name = String(body.name || "").trim().toLowerCase();
    if (!ROOM_NAME.test(name) || name === "lab") return json({ ok: false, error: "bad name", msg: "A room name is 2 to 32 lowercase letters, digits or dashes, and not lab." }, 400);
    if (url.pathname === "/rooms" && request.method === "POST") {
      if (list[name]) return json({ ok: false, error: "exists", msg: `There is already a room called ${name}.` }, 409);
      if (!this.isAdmin()) {
        const mine = Object.values(list).filter((r) => owner(r).id === this.who.id).length;
        if (mine >= MAX_ROOMS) return json({ ok: false, error: "room limit", msg: `You already have ${MAX_ROOMS} rooms. Remove one first, or ask the admin.` }, 403);
      }
      const key = newKey();
      await roomStub(this.env, name).fetch(internalUrl("/_init"), { method: "POST", headers: { [ROOM_HEADER]: name }, body: JSON.stringify({ keyHash: await sha256(key) }) });
      list[name] = { created: new Date().toISOString(), by: this.byline() };
      await this.state.storage.put("rooms", list);
      return json({ ok: true, room: name, key, msg: `Room ${name} made. Its key is shown once.` });
    }
    if (!list[name]) return json({ ok: false, error: "unknown room", msg: `No room called ${name}.` }, 404);
    if (!this.isAdmin() && owner(list[name]).id !== this.who.id) return this.notYours(list[name]);
    if (url.pathname === "/rooms/reset" && request.method === "POST") {
      const key = newKey();
      await roomStub(this.env, name).fetch(internalUrl("/_rekey"), { method: "POST", headers: { [ROOM_HEADER]: name }, body: JSON.stringify({ keyHash: await sha256(key) }) });
      return json({ ok: true, room: name, key, msg: `New key for room ${name}; the old one no longer works.` });
    }
    if (url.pathname === "/rooms" && request.method === "DELETE") {
      await roomStub(this.env, name).fetch(internalUrl("/_wipe"), { method: "POST", headers: { [ROOM_HEADER]: name } });
      delete list[name];
      await this.state.storage.put("rooms", list);
      return json({ ok: true, msg: `Room ${name} removed.` });
    }
    return json({ ok: false, error: "method" }, 405);
  }

  // Lab settings: admin only (members neither see nor change them).
  async settings(request) {
    if (this.room !== "lab" || !this.isAdmin()) return this.adminOnly();
    if (request.method === "GET") return json({ ok: true, settings: (await this.state.storage.get("settings")) || {} });
    if (request.method === "POST") {
      const body = await readBody(request);
      const settings = body && typeof body.settings === "object" && body.settings ? body.settings : {};
      if (JSON.stringify(settings).length > 64000) return json({ ok: false, error: "too big", msg: "Settings are limited to 64 kB." }, 413);
      await this.state.storage.put("settings", settings);
      return json({ ok: true });
    }
    return json({ ok: false, error: "method" }, 405);
  }

  // Calls from the lab object to a room object.
  async internal(request, url) {
    if (this.room === "lab") return json({ ok: false }, 404);
    if (url.pathname === "/_init") {
      const { keyHash } = await request.json();
      await this.state.storage.put("keyHash", keyHash);
      return json({ ok: true });
    }
    if (url.pathname === "/_rekey") {
      const { keyHash } = await request.json();
      await this.state.storage.put("keyHash", keyHash);
      for (const ws of this.state.getWebSockets()) { try { ws.close(1000, "room key reset"); } catch (_) {} }
      return json({ ok: true });
    }
    if (url.pathname === "/_info") return json({ ok: true, lastUsed: (await this.state.storage.get("lastUsed")) || null,
      targets: this.connectedTargets(), pages: this.state.getWebSockets(PAGE).length });
    if (url.pathname === "/_wipe") {
      for (const ws of this.state.getWebSockets()) { try { ws.close(1000, "room removed"); } catch (_) {} }
      await this.state.storage.deleteAll();
      return json({ ok: true });
    }
    return json({ ok: false }, 404);
  }

  async handleSocketUpgrade(request, url) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return json({ ok: false, error: "expected websocket" }, 400);
    }
    const who = await this.identify(request, url);
    if (!who) {
      return json({ ok: false, error: "bad key", msg: "Wrong key for this room." }, 401);
    }
    // A member's connections also carry its key, so resetting or removing the key ends them.
    const keyTags = who.role === "member" ? [KEY_TAG + who.id] : [];
    const pair = new WebSocketPair();
    if (url.searchParams.get("role") === "page") {
      const [client, server] = Object.values(pair);
      this.state.acceptWebSocket(server, [PAGE, ...keyTags]); // many pages may watch at once
      return new Response(null, { status: 101, webSocket: client });
    }
    const target = url.searchParams.get("target");
    if (!target || target === PAGE) return json({ ok: false, error: "missing target" }, 400);

    const [client, server] = Object.values(pair);

    // TD reconnects by itself after sleep, a network change or a restart.
    // The old connection is often not closed cleanly, so Cloudflare still
    // thinks it is open. Close it, or commands may go to that dead socket.
    for (const old of this.state.getWebSockets(target)) {
      try { old.close(1000, "replaced by new connection"); } catch (_) {}
    }

    this.state.acceptWebSocket(server, [target, ...keyTags]); // hibernatable; the first tag is the target

    return new Response(null, { status: 101, webSocket: client });
  }

  // Durable Object WebSocket hibernation handlers
  async webSocketMessage(ws, message) {
    const tags = this.state.getTags(ws);
    const target = tags[0];
    try {
      const data = JSON.parse(message);
      if (target === PAGE) {
        // A control page: straight to the target, nothing stored.
        if (!data.target || data.target === PAGE) return;
        const payload =
          data.type === "command" && data.address ? commandFor(data, true)
          : data.type === "create" ? createFor(data)
          : data.type === "describe" ? describeFor(data)
          : data.type === "remove" ? removeFor(data)
          : null;
        if (!payload) return;
        if (!this.sendTo(data.target, payload)) ws.send(JSON.stringify({ type: "offline", target: data.target }));
        return;
      }
      if (data.type === "state") {
        const at = new Date().toISOString();
        const states = (await this.state.storage.get("states")) || {};
        states[target] = { ...data.state, at };
        await this.state.storage.put("states", states);
        this.toPages({ type: "state", target, state: states[target] });
      } else if (data.type === "values") {
        this.toPages({ type: "values", target, values: data.values || {} });
      } else if (data.type === "inner") {
        this.toPages({ type: "inner", target, comp: data.comp, ops: data.ops || {} });
      } else if (data.type === "result") {
        this.toPages({ type: "result", target, ok: !!data.ok, error: data.error, msg: data.msg });
      }
    } catch (_) {
      // ignore malformed messages
    }
  }

  async webSocketClose(ws, code, reason) {
    try { ws.close(code, reason); } catch (_) {}
  }

  async webSocketError(ws) {
    try { ws.close(1011, "error"); } catch (_) {}
  }

  toPages(payload) {
    const text = JSON.stringify(payload);
    for (const ws of this.state.getWebSockets(PAGE)) {
      try { ws.send(text); } catch (_) {}
    }
  }

  sendTo(target, payload) {
    const ws = this.socketFor(target);
    if (!ws) return false;
    try {
      ws.send(JSON.stringify(payload));
      // TD's WebSocket DAT holds back the last of several messages that arrive in one packet
      // until the next packet comes (found 2026-12-14). A trailing nudge is what gets held instead.
      ws.send(NUDGE);
      return true;
    } catch (_) {
      return false;
    }
  }
}

const KINDS = ["toggle", "slider", "menu", "button"];

const ADMIN = { role: "admin", id: "admin", name: "admin" };
const MAX_ROOMS = 3;          // rooms one member may own
const KEY_TAG = "~key:";      // socket tag: which member key opened it
function newKey() {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function cleanName(n) {
  const t = String(n || "").replace(/\s+/g, " ").trim();
  return t.length >= 1 && t.length <= 40 ? t : "";
}

// Rooms: one Durable Object each, EU only. "lab" keeps the first object, named "main", and its data.
const ROOM_NAME = /^[a-z0-9-]{2,32}$/;
const ROOM_HEADER = "X-Hub-Room";
function roomStub(env, room) {
  return env.HUB.get(env.HUB.jurisdiction("eu").idFromName(room === "lab" ? "main" : "room:" + room));
}
const internalUrl = (path) => "https://hub.internal" + path;
async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// What goes to TD for a command; kind (what the page meant) only when it is a known one.
function commandFor(d, live) {
  const out = { type: "command", address: d.address, args: Array.isArray(d.args) ? d.args : d.args == null ? [] : [d.args] };
  if (live) out.live = 1;
  if (KINDS.includes(d.kind)) out.kind = d.kind;
  return out;
}

// A create request with only the fields TD reads; null when comp, name or kind is missing.
function createFor(d) {
  if (!d.comp || !d.name || !KINDS.includes(d.kind)) return null;
  const out = { type: "create", comp: String(d.comp), name: String(d.name), label: String(d.label || d.name), kind: d.kind };
  for (const k of ["min", "max", "def"]) if (typeof d[k] === "number") out[k] = d[k];
  if (Array.isArray(d.opts)) out.opts = d.opts.map(String);
  if (d.link) out.link = String(d.link);
  return out;
}

// Remove a parameter the page made earlier; TD refuses anything it did not make from the page.
function removeFor(d) {
  return d.comp && d.name ? { type: "remove", comp: String(d.comp), name: String(d.name) } : null;
}

function describeFor(d) {
  return d.comp ? { type: "describe", comp: String(d.comp) } : null;
}

const NUDGE = JSON.stringify({ type: "nudge" });

// Tag for control-page sockets; never a target name.
const PAGE = "~page";

// "/timer1/start" -> "timer1 start", easier for Siri to read aloud.
function spoken(address) {
  return String(address || "").split("/").filter(Boolean).join(" ");
}

// Local clock time in Brussels, e.g. "14:45".
function clock(iso) {
  if (!iso) return "";
  return new Date(iso).toLocaleTimeString("en-GB", {
    timeZone: "Europe/Brussels",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function statusSentence(target, s) {
  if (!s || !s.address) return `${target} is connected.`;
  const at = s.at ? ` at ${clock(s.at)}` : "";
  return s.ok === false
    ? `${target} is connected, but it did not recognise ${spoken(s.address)}${at}.`
    : `${target} is connected. It last ran ${spoken(s.address)}${at}.`;
}

// Read a request body without ever crashing. Accepts proper JSON, JSON
// typed with curly quotes (macOS changes " into “ ” in Shortcuts text
// fields), or plain text, which is taken as {"text": ...}.
async function readBody(request) {
  const raw = (await request.text()).trim();
  if (!raw) return {};
  const straight = raw.replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"').replace(/[\u2018\u2019]/g, "'");
  try {
    const parsed = JSON.parse(straight);
    return parsed && typeof parsed === "object" ? parsed : { text: String(parsed) };
  } catch (_) {
    return { text: raw };
  }
}

// Voice without saved phrases: "<verb> [<component>]".
// A verb finds, in each reachable COMP, the parameter it means: play / stop set a toggle named
// Play or Playing to 1 / 0 (stop presses a Stop pulse first, if there is one); any other verb
// presses the pulse with that name or label ("start", "next", "save cue"), or flips that toggle.
// The component is its name with spaces for underscores ("media sequencer"), or any of its words
// ("lfo", "ramp"). Without a component: start, stop and reset go to a COMP named timer; otherwise
// the verb must fit exactly one COMP (a COMP whose name is the verb wins), or the answer asks which one.
const VERB_PARS = {
  play: [["toggle", "play", 1], ["toggle", "playing", 1], ["pulse", "play"]],
  stop: [["pulse", "stop"], ["toggle", "play", 0], ["toggle", "playing", 0]],
  reset: [["pulse", "reset"], ["pulse", "initialize"]],
  previous: [["pulse", "prev"], ["pulse", "previous"]],
};
const TIMER_VERBS = ["start", "stop", "reset"];

function words(s) {
  return normalize(String(s || "").replace(/_/g, " ")).split(" ").filter(Boolean);
}

// The command one verb means on one COMP: {address, args} or null.
function verbOn(verb, addr, comp) {
  const pars = (comp.pars || []).filter((p) => !p.ro);
  const kind = (p) => (p.s === "pulse" ? "pulse" : p.s === "toggle" ? "toggle" : "");
  const named = (p, n) => p.n === n || normalize(p.l || "") === n;
  for (const [k, n, v] of VERB_PARS[verb] || []) {
    const p = pars.find((q) => kind(q) === k && named(q, n));
    if (p) return { address: `/${addr}/${p.n}`, args: k === "toggle" ? [v] : [] };
  }
  const p = pars.find((q) => kind(q) && named(q, verb));
  return p ? { address: `/${addr}/${p.n}`, args: [] } : null;
}

function compFits(spec, addr, comp) {
  const all = new Set([...words(comp.name), ...words(addr)]);
  return spec.length > 0 && spec.every((w) => all.has(w));
}

// {hit:{target,address,args,say}} | {ask:"..."} | {}
function voiceCommand(text, statesByTarget) {
  const said = words(text);
  if (!said.length) return {};
  const comps = [];
  for (const [target, s] of Object.entries(statesByTarget || {}))
    for (const [addr, comp] of Object.entries((s && s.comps) || {})) comps.push({ target, addr, comp });
  // Longest verb first, so "save cue" beats "save"; the words after the verb name the component.
  for (let n = said.length; n >= 1; n--) {
    const verb = said.slice(0, n).join(" ");
    const spec = said.slice(n);
    let found = comps
      .filter((c) => !spec.length || compFits(spec, c.addr, c.comp))
      .map((c) => ({ ...c, cmd: verbOn(verb, c.addr, c.comp) }))
      .filter((c) => c.cmd);
    if (!found.length) continue;
    if (!spec.length && found.length > 1 && TIMER_VERBS.includes(verb)) {
      const timers = found.filter((c) => c.comp.name === "timer" || c.addr === "timer");
      if (timers.length) found = timers;
    }
    if (found.length > 1) {
      const own = found.filter((c) => words(c.comp.name || c.addr).join(" ") === verb);
      if (own.length === 1) found = own;      // "blackout" is the blackout COMP's own word
    }
    if (found.length > 1) {
      const names = [...new Set(found.map((c) => words(c.comp.name || c.addr).join(" ")))];
      const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}` : names[0];
      return { ask: `${verb.charAt(0).toUpperCase() + verb.slice(1)} what? Say ${verb} ${list}.` };
    }
    const c = found[0];
    const where = Object.keys(statesByTarget).length > 1 ? ` on ${c.target}` : "";
    const name = words(c.comp.name || c.addr).join(" ");
    const say = `${verb}${name === verb ? "" : ", " + name}${where}`;
    return { hit: { target: c.target, address: c.cmd.address, args: c.cmd.args, say: say.charAt(0).toUpperCase() + say.slice(1) } };
  }
  return {};
}

function normalize(text) {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

// Lets the control page (on GitHub Pages) call the hub from a browser.
// X-Room picks the room (or ?room=); X-Hub-Room is set by this Worker only.
// Safe to allow any origin: every route still needs the token.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "X-Key, X-Room, Content-Type",
  "Access-Control-Max-Age": "86400",
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}

export default {
  async fetch(request, env) {
    // Browser preflight for the control page: answer before the hub.
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    const url = new URL(request.url);
    if (url.pathname.startsWith("/_")) return json({ ok: false, error: "unknown path" }, 404);
    // One Hub object per room, all pinned to the EU. Room "lab" is the original object ("main").
    const room = (url.searchParams.get("room") || request.headers.get("X-Room") || "lab").trim().toLowerCase();
    if (room !== "lab" && !ROOM_NAME.test(room)) return json({ ok: false, error: "bad room", msg: "A room name is 2 to 32 lowercase letters, digits or dashes." }, 400);
    const headers = new Headers(request.headers);
    headers.set(ROOM_HEADER, room);
    try {
      return await roomStub(env, room).fetch(new Request(request, { headers }));
    } catch (err) {
      // Always answer in JSON, so a Shortcut can still read "msg".
      return json({ ok: false, msg: `Sorry, the hub hit an error: ${err.message}` }, 500);
    }
  },
};
