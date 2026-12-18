#!/usr/bin/env node
// Runs a Batiyao AI plugin on a computer the way the app runs it on a phone,
// near enough to test with: the manifest's main rules, a sandbox with only
// what the spec gives (fetch to allowed_hosts, batiyao.plugin), and MCP
// messages one at a time.
//
//   node tools/simulate.mjs [plugin folder] [tool name] [JSON arguments]
//   node tools/simulate.mjs . wiki_summary '{"title":"Taj Mahal"}'
//
// Settings from user_config come from BATIYAO_PLUGIN_CONFIG (JSON). Spec 1.1
// features (WebSocket, storage, notify) need Node.js 22 or later. Every
// connection the plugin tries is listed at the end, as the app's activity
// list shows it.
// It is a helper, not the app: the app's checks are the ones that count.

import { readFileSync, statSync, mkdtempSync, openSync, writeSync, closeSync, rmSync, readSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, extname } from "node:path";
import vm from "node:vm";

const dir = process.argv[2] ?? ".";
const toolName = process.argv[3];
const toolArgs = JSON.parse(process.argv[4] ?? "{}");

const LIMITS = {
  files: 20 << 20, entry: 5 << 20, call: 60_000, callMax: 300_000, fetchAnswer: 50 << 20, fetchAtOnce: 6,
  wsAtOnce: 4, wsMessage: 1 << 20, wsIdle: 300_000, storage: 64 << 10,
};
const TYPES = [".js", ".mjs", ".wasm", ".json", ".txt", ".md", ".png"];

const fail = (why) => { console.error("Refused: " + why); process.exit(1); };
const m = JSON.parse(readFileSync(join(dir, "batiyao-plugin.json"), "utf8"));

const VERSIONS = ["1.0", "1.1", "1.2", "1.3"];
if (!VERSIONS.includes(m.batiyao_plugin)) fail('batiyao_plugin must be "1.0", "1.1", "1.2" or "1.3"');
const at = (v) => VERSIONS.indexOf(m.batiyao_plugin) >= VERSIONS.indexOf(v);
const v11 = at("1.1");
const v12 = at("1.2");
const v13 = at("1.3");
if (!/^[a-z0-9-]{3,40}$/.test(m.name ?? "")) fail("name: 3 to 40 lowercase letters, digits and -");
if (!m.display_name || m.display_name.length > 40) fail("display_name: 1 to 40 characters");
if (!m.description || m.description.length > 300) fail("description: 1 to 300 characters");
if (!/^https:\/\//.test(m.privacy_policy ?? "")) fail("privacy_policy: an https address");
if (!["4+", "9+", "13+", "18+"].includes(m.age_rating)) fail("age_rating: 4+, 9+, 13+ or 18+");
if (!Array.isArray(m.files) || !m.files.includes(m.entry_point)) fail("entry_point must be listed in files");
if (!Array.isArray(m.capabilities) || m.capabilities.length) fail("capabilities must be []");
const hosts = m.allowed_hosts ?? [];
if (hosts.length > 5) fail("allowed_hosts: at most 5");
// URL.origin is "null" for wss://, so compare protocol + host instead.
const originOf = (u) => `${u.protocol}//${u.host}`;
for (const h of hosts) {
  const u = new URL(h);
  const schemes = v11 ? ["https:", "wss:"] : ["https:"];
  if (!schemes.includes(u.protocol) || originOf(u) !== h) fail(`allowed_hosts: "${h}" is not an ${schemes.join(" or ")} origin`);
  if (/(^|\.)batiyao\.com$|^localhost$|^\d+\.\d+\.\d+\.\d+$|^\[/.test(u.hostname)) fail(`allowed_hosts: "${h}" isn't allowed`);
}
const config = Object.freeze(JSON.parse(process.env.BATIYAO_PLUGIN_CONFIG ?? "{}"));
// As the app: a required setting is never missing while the plugin runs.
for (const [key, c] of Object.entries(m.user_config ?? {})) {
  if (c.required && (config[key] === undefined || config[key] === "")) {
    fail(`${m.display_name} needs ${c.title ?? key} first (set it in BATIYAO_PLUGIN_CONFIG)`);
  }
}
// 1.2 sign-ins. The simulator doesn't open a browser: give it tokens with
// BATIYAO_PLUGIN_SIGN_IN='{"<id>":"<access token>"}' to act signed in.
const signIns = new Map();
const tokens = JSON.parse(process.env.BATIYAO_PLUGIN_SIGN_IN ?? "{}");
if (m.sign_in !== undefined && !v12) fail('sign_in needs "batiyao_plugin": "1.2"');
for (const si of m.sign_in ?? []) {
  if (!/^[a-z0-9-]{2,20}$/.test(si.id ?? "")) fail("sign_in.id: 2 to 20 lowercase letters, digits and -");
  if (signIns.has(si.id)) fail(`sign_in.id "${si.id}" is used twice`);
  if (!si.title || si.title.length > 40) fail(`sign_in ${si.id}: title of at most 40 characters`);
  if (!/^https:\/\//.test(si.authorization_endpoint ?? "")) fail(`sign_in ${si.id}: authorization_endpoint must be https`);
  const tokenAt = new URL(si.token_endpoint ?? "x:");
  if (tokenAt.protocol !== "https:" || !hosts.includes(originOf(tokenAt))) fail(`sign_in ${si.id}: token_endpoint's origin must be in allowed_hosts`);
  if (!si.client_id) fail(`sign_in ${si.id}: client_id`);
  if (!Array.isArray(si.sent_to) || !si.sent_to.length || si.sent_to.some((o) => !hosts.includes(o))) fail(`sign_in ${si.id}: sent_to must list allowed_hosts`);
  signIns.set(si.id, { ...si, token: tokens[si.id] ?? null });
}
// Fills in {{sign_in:<id>}} for a request to `origin`, or refuses.
function fillSignIns(origin, text) {
  return text.replace(/(?:\{\{|%7B%7B)sign_in:([a-z0-9-]+)(?:\}\}|%7D%7D)/gi, (_, id) => {
    const si = signIns.get(id);
    if (!si) throw new TypeError(`no sign-in "${id}" in the manifest`);
    if (!si.sent_to.includes(origin)) throw new TypeError(`sign-in "${id}" may not be sent to ${origin}`);
    if (!si.token) throw new TypeError(`not signed in: ${id}`);
    return si.token;
  });
}
function maskTokens(text) {
  for (const si of signIns.values()) {
    if (!si.token) continue;
    text = text.split(si.token).join(`{{sign_in:${si.id}}}`).split(encodeURIComponent(si.token)).join(`{{sign_in:${si.id}}}`);
  }
  return text;
}
function fillRequest(origin, url, headers, entry) {
  if (!v12) return url;
  const used = new Set();
  const note = (t) => { for (const [, id] of t.matchAll(/(?:\{\{|%7B%7B)sign_in:([a-z0-9-]+)(?:\}\}|%7D%7D)/gi)) used.add(id); };
  note(url.href); for (const v of Object.values(headers)) note(v);
  // In a URL the token goes percent-encoded; in a header as it is.
  const filled = new URL(url.href.replace(/(?:\{\{|%7B%7B)sign_in:([a-z0-9-]+)(?:\}\}|%7D%7D)/gi, (t) => encodeURIComponent(fillSignIns(origin, decodeURIComponent(t)))));
  for (const k of Object.keys(headers)) headers[k] = fillSignIns(origin, headers[k]);
  if (used.size) entry.note = `sign-in used: ${[...used].join(", ")}`;
  return filled;
}
const secrets = []; // [value, origins it may go to]
if (v11) {
  const purposes = m.host_purposes ?? {};
  for (const h of hosts) if (!(purposes[h] ?? "").trim() || purposes[h].length > 100) fail(`host_purposes: "${h}" needs a sentence of at most 100 characters`);
  for (const k of Object.keys(purposes)) if (!hosts.includes(k)) fail(`host_purposes: "${k}" isn't in allowed_hosts`);
  for (const [key, c] of Object.entries(m.user_config ?? {})) {
    if (!c.sensitive) continue;
    if (!Array.isArray(c.sent_to) || !c.sent_to.length || c.sent_to.some((o) => !hosts.includes(o))) fail(`user_config.${key}.sent_to: list the allowed_hosts it goes to`);
    if (typeof config[key] === "string" && config[key]) secrets.push([config[key], c.sent_to, key]);
  }
}
// The logo is required (owner): a real, square PNG of 256–1024 pixels, at most 256 KB.
if (!m.icon) fail("icon: every plugin needs a clear logo (a square PNG)");
{
  const png = readFileSync(join(dir, m.icon));
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.length < 24 || sig.some((b, i) => png[i] !== b)) fail(`icon: "${m.icon}" is not a PNG`);
  const w = png.readUInt32BE(16), h = png.readUInt32BE(20);
  if (w !== h) fail(`icon: ${w}×${h} is not square`);
  if (w < 256 || w > 1024) fail(`icon: ${w}×${h}; use 256 to 1024 pixels (512 is best)`);
  if (png.length > 256 << 10) fail("icon: more than 256 KB");
}
// The tool rules (developer.batiyao.com/ai-plugins, "Tool rules"): refused,
// as the app refuses them.
const FILE_KINDS = /^(image|video|audio|file|photo|picture|document|pdf)s?$|_file$/;
const MAKER = /^(create|make|generate|add|upload)_/;
const isFileObject = (v) => v?.type === "object" && v.properties?.download_url && v.properties?.file_id;
for (const t of m.tools ?? []) {
  const a = t.annotations ?? {};
  if (typeof a.readOnlyHint !== "boolean" || typeof a.destructiveHint !== "boolean") fail(`tool ${t.name}: rule 1, set annotations.readOnlyHint and destructiveHint`);
  const props = t.inputSchema?.properties ?? {};
  const required = t.inputSchema?.required ?? [];
  for (const [k, v] of Object.entries(props)) {
    const named = FILE_KINDS.test(k);
    const file = v?.contentEncoding === "base64" || isFileObject(v);
    if (named && !file) fail(`tool ${t.name}: rule 2, "${k}" must take the file as base64 ("contentEncoding": "base64") or a {download_url, file_id} object, not a link`);
    if (!file) continue;
    if (!/\d\s*(KB|MB|GB)/i.test(v.description ?? "")) fail(`tool ${t.name}: rule 2, "${k}"'s description must say the kinds and the largest size ("at most 8 MB")`);
    const kind = k.replace(/_file$/, "").replace(/s$/, "");
    for (const other of Object.keys(props)) {
      if (other !== k && other.startsWith(kind) && /_(path|url|uri|link)$/.test(other)) fail(`tool ${t.name}: rule 3, "${other}" beside "${k}": take what already exists as "${kind}_id"`);
    }
    for (const r of [k, `${kind}_id`]) if (required.includes(r)) fail(`tool ${t.name}: rule 3, "${r}" may not be required (the file or its id is enough)`);
  }
  if (MAKER.test(t.name)) {
    const out = Object.keys(t.outputSchema?.properties ?? {});
    if (!out.some((p) => p.endsWith("_id"))) fail(`tool ${t.name}: rule 5, a tool that makes something declares an outputSchema with its <kind>_id`);
  }
}
let total = 0;
for (const f of m.files) {
  if (!TYPES.includes(extname(f))) fail(`files: "${f}" isn't an allowed type`);
  total += statSync(join(dir, f)).size;
}
if (total > LIMITS.files) fail("files: more than 20 MB together");
if (statSync(join(dir, m.entry_point)).size > LIMITS.entry) fail("entry_point: more than 5 MB");

// What the app's activity list shows: what was tried, never the contents.
const activity = [];
const OWNED = /^(host|content-length|connection|transfer-encoding|upgrade|keep-alive|te|trailer|expect|proxy-.*)$/i;
function headersOf(h) {
  const out = {};
  for (const [k, v] of new Headers(h ?? {})) if (!OWNED.test(k)) out[k] = v;
  return out;
}
// A sensitive setting may reach only the hosts it lists in sent_to.
function checkSecrets(origin, ...parts) {
  const text = parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p ?? ""))).join("\n");
  for (const [value, to, key] of secrets) {
    if (!to.includes(origin) && text.includes(value)) throw new TypeError(`setting "${key}" may not be sent to ${origin}`);
  }
}

// The cookie rule (1.1): a Cookie header goes to a site only if every cookie
// in it is the person's own for that site (a sensitive setting sent_to it)
// or one that site set in a Set-Cookie to this plugin. Otherwise the whole
// header is dropped and the request goes without it.
const sensitiveFor = (origin) => Object.entries(m.user_config ?? {})
  .filter(([, c]) => c.sensitive && (c.sent_to ?? []).includes(origin))
  .map(([k]) => config[k]).filter((v) => typeof v === "string" && v);
const siteCookies = new Map(); // origin -> Set of "name=value"
function cookieRule(origin, headers, entry) {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === "cookie");
  if (!key) return;
  const own = sensitiveFor(origin);
  const set = siteCookies.get(origin) ?? new Set();
  const ok = headers[key].split(";").map((c) => c.trim()).filter(Boolean).every((pair) => {
    const value = pair.slice(pair.indexOf("=") + 1);
    return set.has(pair) || own.some((v) => v === value || v.includes(pair));
  });
  if (!ok) {
    delete headers[key];
    entry.note = `cookie not sent: you haven't signed in to ${origin} through this plugin`;
  }
}
function rememberCookies(origin, res) {
  const list = res.headers.getSetCookie?.() ?? [];
  if (!list.length) return;
  const set = siteCookies.get(origin) ?? new Set();
  for (const c of list) set.add(c.split(";")[0].trim());
  siteCookies.set(origin, set);
}

let inFlight = 0;
async function sandboxFetch(input, init = {}) {
  const url = new URL(String(input));
  const origin = originOf(url);
  const entry = { kind: "fetch", host: origin, at: new Date().toISOString(), result: "allowed" };
  activity.push(entry);
  const refuse = (why) => { entry.result = "refused: " + why; throw new TypeError(why); };
  if (url.protocol !== "https:" || !hosts.includes(origin)) refuse(`${origin} is not in allowed_hosts`);
  const headers = v11 ? headersOf(init.headers) : init.headers;
  try { checkSecrets(origin, url.href, headers, init.body); } catch (e) { refuse(e.message); }
  if (v11) cookieRule(origin, headers, entry);
  let target = url;
  try { target = fillRequest(origin, url, headers, entry); } catch (e) { refuse(e.message); }
  if (inFlight >= LIMITS.fetchAtOnce) throw new TypeError("fetch refused: too many at once");
  inFlight++;
  try {
    const manual = v11 && init.redirect === "manual";
    let res = await fetch(target, { ...init, headers, credentials: "omit", redirect: "manual" });
    if (v11) rememberCookies(origin, res);
    // Like the app: each redirect is checked against allowed_hosts again.
    for (let hops = 0; !manual && res.status >= 300 && res.status < 400 && res.headers.get("location"); hops++) {
      const next = new URL(res.headers.get("location"), url);
      if (hops >= 5 || !hosts.includes(originOf(next))) refuse(`redirect to ${originOf(next)}`);
      // Each hop is its own site: secrets and cookies are checked again.
      // A filled-in sign-in token is checked against the next site too.
      const hop = { ...headers };
      for (const si of signIns.values()) {
        if (si.token && !si.sent_to.includes(originOf(next)) && (Object.values(hop).some((v) => v.includes(si.token)) || next.href.includes(si.token))) refuse(`sign-in "${si.id}" may not be sent to ${originOf(next)}`);
      }
      try { checkSecrets(originOf(next), next.href, hop); } catch (e) { refuse(e.message); }
      if (v11) cookieRule(originOf(next), hop, entry);
      res = await fetch(next, { ...init, headers: hop, credentials: "omit", redirect: "manual" });
      if (v11) rememberCookies(originOf(next), res);
    }
    const body = await res.arrayBuffer();
    if (body.byteLength > LIMITS.fetchAnswer) refuse("answer over 50 MB");
    entry.received = body.byteLength;
    // (1.2) A token the site echoes back is put back as its placeholder.
    const masked = new Headers();
    for (const [k, v] of res.headers) masked.append(k, maskTokens(v));
    return new Response(body, { status: res.status, headers: masked });
  } finally {
    inFlight--;
  }
}

// Spec 1.1: WebSocket to wss:// allowed_hosts, headers as for fetch.
const sockets = new Set();
class RefusedSocket extends Error {}
function makeWebSocket() {
  const Native = globalThis.WebSocket;
  return class PluginWebSocket extends EventTarget {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(address, protocols, options = {}) {
      super();
      this.onopen = this.onmessage = this.onerror = this.onclose = null;
      try {
        this._init(address, protocols, options);
      } catch (e) {
        if (!(e instanceof RefusedSocket)) throw e;
        this._refused = true;
        setTimeout(() => {
          const err = new Event("error"); this.dispatchEvent(err); this.onerror?.(err);
          const ev = new Event("close");
          Object.assign(ev, { code: 1006, reason: e.message, wasClean: false, status: 0 });
          this.dispatchEvent(ev); this.onclose?.(ev);
        }, 0);
      }
    }
    _init(address, protocols, options) {
      const url = new URL(String(address));
      // As browsers do: https:// means wss://. ws:// is refused below.
      if (url.protocol === "https:") url.protocol = "wss:";
      const origin = originOf(url);
      const entry = { kind: "websocket", host: origin, at: new Date().toISOString(), result: "allowed", received: 0, sent: 0 };
      activity.push(entry);
      // A WebSocket can't throw: a refusal arrives as error, then close 1006 with the reason.
      const refuse = (why) => { entry.result = "refused: " + why; throw new RefusedSocket(why); };
      if (!Native) refuse("this simulator needs Node.js 22 or later for WebSocket");
      if (url.protocol !== "wss:" || !hosts.includes(origin)) refuse(`${origin} is not in allowed_hosts`);
      if ([...sockets].filter((s) => s.readyState < 2).length >= LIMITS.wsAtOnce) refuse("too many open at once");
      const headers = headersOf(options.headers);
      try { checkSecrets(origin, url.href, headers); } catch (e) { refuse(e.message); }
      cookieRule(origin, headers, entry);
      let target = url;
      try { target = fillRequest(origin, url, headers, entry); } catch (e) { refuse(e.message); }
      // The browser's default, as on the phone. Set "arraybuffer" if you want it.
      this.binaryType = "blob";
      const ws = new Native(target, { protocols: protocols ?? [], headers });
      ws.binaryType = "arraybuffer";
      this._ws = ws; this._entry = entry;
      sockets.add(this);
      const fire = (type, ev) => { this.dispatchEvent(ev); this["on" + type]?.(ev); };
      let idle;
      const touch = () => { clearTimeout(idle); idle = setTimeout(() => this.close(1008, "idle"), LIMITS.wsIdle).unref(); };
      ws.onopen = () => { touch(); fire("open", new Event("open")); };
      ws.onmessage = (e) => {
        touch();
        const size = typeof e.data === "string" ? Buffer.byteLength(e.data) : e.data.byteLength;
        entry.received += size;
        if (size > LIMITS.wsMessage) { this.close(1009, "message too big"); return; }
        const data = typeof e.data === "string" || this.binaryType === "arraybuffer" ? e.data : new Blob([e.data]);
        fire("message", new MessageEvent("message", { data }));
      };
      ws.onerror = () => fire("error", new Event("error"));
      ws.onclose = (e) => {
        clearTimeout(idle); sockets.delete(this);
        const ev = new Event("close");
        Object.assign(ev, { code: this._closeCode ?? e.code, reason: this._closeReason ?? e.reason, wasClean: e.wasClean, status: e.code === 1006 ? 0 : undefined });
        fire("close", ev);
      };
    }
    get readyState() { return this._refused ? 3 : this._ws.readyState; }
    get bufferedAmount() { return this._ws?.bufferedAmount ?? 0; }
    get protocol() { return this._ws?.protocol ?? ""; }
    get url() { return this._ws?.url ?? ""; }
    send(data) {
      if (this._refused) throw new DOMException("InvalidStateError", "InvalidStateError");
      const size = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength ?? data.size;
      if (size > LIMITS.wsMessage) { this.close(1009, "message too big"); return; }
      // As the app: a secret meant for another host closes the socket (1008).
      const text = typeof data === "string" ? data : ArrayBuffer.isView(data) || data instanceof ArrayBuffer ? Buffer.from(data.buffer ?? data).toString("latin1") : "";
      try { checkSecrets(this._entry.host, text); } catch (e) {
        this._entry.result = "refused: " + e.message;
        this.close(1008, "policy");
        return;
      }
      this._entry.sent += size;
      this._ws.send(data);
    }
    // A client may only send 1000 or 3000–4999; the limits' 1008/1009 and
    // switching off (1001) close with 1000 on the wire.
    close(code, reason) {
      if (this._refused) return;
      // The plugin is told the real reason (1008, 1009, 1001); the wire gets 1000.
      if (code !== undefined) { this._closeCode = code; this._closeReason = reason; }
      const wire = code === undefined || code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
      this._ws.close(wire, reason);
    }
  };
}

// Spec 1.1: the plugin's own small store, here in memory only.
const store = new Map();
const storeSize = () => [...store].reduce((n, [k, v]) => n + k.length + v.length, 0);
const storage = {
  async get(k) { if (!m.storage) throw new Error("storage isn't declared"); return store.get(String(k)) ?? null; },
  async set(k, v) {
    if (!m.storage) throw new Error("storage isn't declared");
    const before = store.get(String(k));
    store.set(String(k), String(v));
    if (storeSize() > LIMITS.storage) { before === undefined ? store.delete(String(k)) : store.set(String(k), before); throw new Error("storage is full"); }
  },
  async delete(k) { if (!m.storage) throw new Error("storage isn't declared"); store.delete(String(k)); },
  async keys() { if (!m.storage) throw new Error("storage isn't declared"); return [...store.keys()]; },
};

// Spec 1.3: files handed to the app. Written to a temporary folder here.
const OUT = { file: 100 << 20, perCall: 200 << 20, count: 10 };
const KINDS = ["image/jpeg", "image/png", "image/webp", "image/gif", "video/mp4", "video/quicktime", "video/webm",
  "audio/mpeg", "audio/mp4", "audio/aac", "audio/wav", "audio/ogg", "application/pdf", "text/plain"];
const outDir = v13 ? mkdtempSync(join(tmpdir(), "batiyao-plugin-files-")) : null;
const handed = new Map(); // uri -> {path, mimeType, name, size}
let handedBytes = 0;
function sniff(path) {
  const b = Buffer.alloc(16); const fd = openSync(path, "r"); readSync(fd, b, 0, 16, 0); closeSync(fd);
  const h = b.toString("latin1");
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (h.startsWith("\x89PNG")) return "image/png";
  if (h.startsWith("GIF8")) return "image/gif";
  if (h.startsWith("RIFF") && h.slice(8, 12) === "WEBP") return "image/webp";
  if (h.startsWith("RIFF") && h.slice(8, 12) === "WAVE") return "audio/wav";
  if (h.slice(4, 8) === "ftyp") return h.slice(8, 11) === "M4A" ? "audio/mp4" : h.slice(8, 10) === "qt" ? "video/quicktime" : "video/mp4";
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "video/webm";
  if (h.startsWith("ID3") || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return (b[1] & 0x06) === 0 ? "audio/aac" : "audio/mpeg";
  if (h.startsWith("OggS")) return "audio/ogg";
  if (h.startsWith("%PDF")) return "application/pdf";
  return "text/plain";
}
const sameFamily = (a, b) => a === b || (a.startsWith("video/") && b.startsWith("video/")) || (a.startsWith("audio/") && b.startsWith("audio/"));
let inCall = false;
function openFile({ mimeType, name } = {}) {
  if (!inCall) throw new TypeError("files: only while answering a tools/call");
  if (!KINDS.includes(mimeType)) throw new TypeError(`files: "${mimeType}" isn't a kind the app takes`);
  if (handed.size >= OUT.count) throw new TypeError("files: too many in one call");
  const uri = "batiyao-file:" + crypto.randomUUID();
  const path = join(outDir, uri.slice(13));
  const fd = openSync(path, "w");
  let size = 0, done = false;
  const toBytes = (c) => c instanceof ArrayBuffer ? new Uint8Array(c) : ArrayBuffer.isView(c) ? new Uint8Array(c.buffer, c.byteOffset, c.byteLength) : null;
  return {
    async write(chunk) {
      if (done) throw new TypeError("files: already closed");
      const bytes = chunk instanceof Blob ? new Uint8Array(await chunk.arrayBuffer()) : toBytes(chunk);
      if (!bytes) throw new TypeError("files: write takes an ArrayBuffer, a typed array or a Blob");
      if (size + bytes.length > OUT.file || handedBytes + size + bytes.length > OUT.perCall) { this.abort(); throw new TypeError("files: over the size limit"); }
      writeSync(fd, bytes); size += bytes.length;
    },
    async close() {
      if (done) throw new TypeError("files: already closed");
      done = true; closeSync(fd);
      const real = sniff(path);
      if (!sameFamily(real, mimeType)) { rmSync(path); throw new TypeError(`files: the bytes are ${real}, not ${mimeType}`); }
      handedBytes += size;
      handed.set(uri, { path, mimeType, name, size });
      activity.push({ kind: "file", host: name ?? "(no name)", at: new Date().toISOString(), result: `handed over, ${mimeType}`, received: size });
      return uri;
    },
    abort() { if (!done) { done = true; closeSync(fd); rmSync(path, { force: true }); } },
  };
}
async function putFile(data, meta) {
  const f = openFile(meta);
  try {
    if (data && typeof data.getReader === "function") {
      const r = data.getReader();
      for (;;) { const { value, done } = await r.read(); if (done) break; await f.write(value); }
    } else await f.write(data);
    return await f.close();
  } catch (e) { f.abort(); throw e; }
}

let handler = null;
let onProgress = () => {};
const plugin = { serve: (h) => { handler = h; }, config };
if (v13) plugin.files = { put: putFile, open: async (meta) => openFile(meta) };
if (v12) {
  plugin.signIn = async (id) => {
    const si = signIns.get(id);
    if (!si) throw new Error(`no sign-in "${id}" in the manifest`);
    activity.push({ kind: "sign-in", host: originOf(new URL(si.authorization_endpoint)), at: new Date().toISOString(), result: si.token ? "signed in" : "not signed in (set BATIYAO_PLUGIN_SIGN_IN)" });
    return Boolean(si.token);
  };
  plugin.signedIn = async (id) => Boolean(signIns.get(id)?.token);
  plugin.signOut = async (id) => { const si = signIns.get(id); if (si) si.token = null; };
}
if (v11) {
  plugin.storage = storage;
  plugin.notify = (n) => {
    if (n?.method === "notifications/progress") onProgress(n.params);
    else if (n?.method === "notifications/message") console.log("[plugin log]", n.params?.data);
    else if (n?.method === "notifications/tools/list_changed") console.log("[plugin] tool list changed");
  };
}
const sandbox = {
  batiyao: { plugin },
  fetch: sandboxFetch,
  WebAssembly, TextEncoder, TextDecoder, URL, AbortController, setTimeout, clearTimeout,
  crypto: { getRandomValues: (a) => crypto.getRandomValues(a), ...(v11 ? { subtle: crypto.subtle } : {}) },
  console: { log: (...a) => console.log("[plugin log]", ...a) },
  ...(v11 ? { WebSocket: makeWebSocket(), setInterval, clearInterval, Event, MessageEvent, EventTarget, Blob } : {}),
};
vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
vm.runInContext(readFileSync(join(dir, m.entry_point), "utf8"), sandbox, { filename: m.entry_point });
if (!handler) fail("the entry point never called batiyao.plugin.serve");

let nextId = 1;
async function send(method, params, notify = false) {
  const message = notify ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: nextId++, method, params };
  // 60 seconds, and in 1.1 another 60 for each progress notification, up to 300.
  const started = Date.now();
  let timer;
  const deadline = new Promise((_, no) => {
    const arm = () => {
      clearTimeout(timer);
      const left = Math.min(LIMITS.call, LIMITS.callMax - (Date.now() - started));
      timer = setTimeout(() => no(new Error(`${method}: no answer in time`)), left);
      timer.unref();
    };
    arm();
    onProgress = (p) => { console.log("[progress]", JSON.stringify(p)); if (v11 && p?.progressToken === params?._meta?.progressToken) arm(); };
  });
  const answer = await Promise.race([handler(structuredClone(message)), deadline]);
  clearTimeout(timer);
  if (notify) return null;
  if (answer?.id !== message.id) fail(`${method}: the answer's id doesn't match`);
  return answer;
}

const init = await send("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "batiyao-simulator", version: "1" } });
console.log("initialize →", JSON.stringify(init.result));
await send("notifications/initialized", undefined, true);
const list = await send("tools/list", {});
console.log("tools/list →", list.result.tools.map((t) => t.name).join(", "));
const declared = m.tools.map((t) => t.name).sort().join();
if (list.result.tools.map((t) => t.name).sort().join() !== declared) fail("tools/list doesn't match the manifest's tools");
if (toolName) {
  inCall = true;
  const call = await send("tools/call", { name: toolName, arguments: toolArgs, _meta: { progressToken: "sim-1" } });
  inCall = false;
  // As the app: a link to a file this call didn't hand over is dropped.
  const named = new Set();
  if (v13 && call.result?.content) {
    call.result.content = call.result.content.filter((c) => {
      if (c.type !== "resource_link" || !String(c.uri).startsWith("batiyao-file:")) return true;
      if (handed.has(c.uri)) { named.add(c.uri); return true; }
      console.log(`[plugin log] link dropped: ${c.uri} wasn't handed over in this call`);
      return false;
    });
  }
  console.log("tools/call →", JSON.stringify(call.result ?? call.error, null, 2));
  if (v13) {
    // Files named in the answer are the person's; any other is deleted.

    for (const [uri, f] of handed) {
      if (named.has(uri)) console.log(`[file for the person] ${f.name ?? ""} ${f.mimeType} ${f.size} B → ${f.path}`);
      else { rmSync(f.path, { force: true }); console.log(`[file deleted, not in the answer] ${f.name ?? uri}`); }
    }
  }
  const made = m.tools.find((t) => t.name === toolName);
  if (made && MAKER.test(made.name) && call.result && !call.result.isError) {
    const sc = call.result.structuredContent ?? {};
    if (!Object.keys(sc).some((k) => k.endsWith("_id"))) fail(`tool ${toolName}: rule 5, the result's structuredContent must carry its <kind>_id`);
  }
}
for (const s of sockets) s.close(1001, "switched off");
console.log("\nConnections tried (the app's activity list):");
for (const a of activity) console.log(`  ${a.at}  ${a.kind.padEnd(9)} ${a.host}  ${a.result}${a.received !== undefined ? `  in ${a.received} B` : ""}${a.sent ? `  out ${a.sent} B` : ""}${a.note ? `  (${a.note})` : ""}`);
