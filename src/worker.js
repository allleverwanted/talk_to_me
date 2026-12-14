// talk-to-me hub — Cloudflare Worker + Durable Object
//
// One always-on "room" (the Hub Durable Object) that:
//  - stores commands (phrase -> target/address/args)
//  - holds a live WebSocket per target (TD/Max project)
//  - keeps the latest reported state per target
//  - checks a token on every request
//
// Routes (all except /ws need header "X-Key: <HUB_TOKEN>" or ?key=):
//   GET  /ping                              health check
//   POST /command  {target,address,args}    send a command to a target now
//   POST /say      {text}                   match text against saved phrases (no AI yet)
//   GET  /commands                          list saved commands
//   POST /commands {phrase,target,address,args}   save/update a command
//   DELETE /commands {phrase}               remove a command
//   GET  /state?target=lab2-td              latest reported state for a target
//   GET  /notes                             unmatched speech, newest last
//   GET  /ws?target=lab2-td&key=...         TD/Max connects here (WebSocket upgrade)
//   POST /create {target,comp,name,label,kind,min,max,def,opts,link}   ask TD to make a parameter
//   POST /describe {target,comp}            ask TD what is inside a COMP (answer goes to pages)
//   GET  /ws?role=page&key=...              a control page connects here: it sends
//        {type:"command"|"create"|"describe", target, ...} and gets every "state",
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

    if (url.pathname === "/ws") {
      return this.handleSocketUpgrade(request, url);
    }

    if (!this.authorized(request, url)) {
      return json({ ok: false, error: "bad key", msg: "The hub token is wrong." }, 401);
    }

    if (url.pathname === "/ping") {
      return json({ ok: true, msg: "ok", targets: this.connectedTargets() });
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
      commands[normalize(phrase)] = { phrase, target, address, args: args || [] };
      await this.state.storage.put("commands", commands);
      return json({ ok: true, msg: `saved: ${phrase}` });
    }

    if (url.pathname === "/commands" && request.method === "DELETE") {
      const body = await readBody(request);
      const commands = (await this.state.storage.get("commands")) || {};
      delete commands[normalize(body.phrase || "")];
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
    if ((url.pathname === "/create" || url.pathname === "/describe") && request.method === "POST") {
      const body = await readBody(request);
      const payload = url.pathname === "/create" ? createFor(body) : describeFor(body);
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

  authorized(request, url) {
    const given = request.headers.get("X-Key") || url.searchParams.get("key") || "";
    return given.length > 0 && given === this.env.HUB_TOKEN;
  }

  async handleSocketUpgrade(request, url) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return json({ ok: false, error: "expected websocket" }, 400);
    }
    if (!this.authorized(request, url)) {
      return json({ ok: false, error: "bad key", msg: "The hub token is wrong." }, 401);
    }
    const pair = new WebSocketPair();
    if (url.searchParams.get("role") === "page") {
      const [client, server] = Object.values(pair);
      this.state.acceptWebSocket(server, [PAGE]); // many pages may watch at once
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

    this.state.acceptWebSocket(server, [target]); // hibernatable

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
      return true;
    } catch (_) {
      return false;
    }
  }
}

const KINDS = ["toggle", "slider", "menu", "button"];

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

function describeFor(d) {
  return d.comp ? { type: "describe", comp: String(d.comp) } : null;
}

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
// Safe to allow any origin: every route still needs the token.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "X-Key, Content-Type",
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
    // One shared Hub instance for the whole account (single room),
    // pinned to the EU: it runs and stores its data in EU data centers only.
    const id = env.HUB.jurisdiction("eu").idFromName("main");
    const stub = env.HUB.get(id);
    try {
      return await stub.fetch(request);
    } catch (err) {
      // Always answer in JSON, so a Shortcut can still read "msg".
      return json({ ok: false, msg: `Sorry, the hub hit an error: ${err.message}` }, 500);
    }
  },
};
