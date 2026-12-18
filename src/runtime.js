/*
 * Stock Video Finder runtime. Built into a self-contained sandbox script.
 * No Node APIs, DOM, persistent storage, dependencies or dynamic code.
 */
const ORIGIN = "https://free-stock.video";
const CDN = "https://cdn.free-stock.video";
const LICENSE_URL = ORIGIN + "/about#license";
const LICENSE_NOTE = "Free for personal and commercial creative projects; no attribution required. Do not resell, redistribute raw clips or offer them for download on another stock platform.";
const MAX_HTML = 1_500_000;
const SEARCH_WINDOW = 60;
const TIMEOUT_MS = 12_000;
const TTL_MS = 120_000;
const CACHE_LIMIT = 12;
const ID_RX = /^[1-9][0-9]{0,11}$/;
const PAGE_RX = /^\/v\/[A-Za-z0-9._~-]+-([1-9][0-9]{0,11})$/;
const cache = new Map();

class UserError extends Error {}

function decodeEntities(value) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", middot: "·", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", hellip: "…", copy: "©" };
  return String(value || "").replace(/&(#x[\da-f]+|#\d+|[a-z][a-z\d]+);/gi, (whole, entity) => {
    if (entity[0] !== "#") return Object.prototype.hasOwnProperty.call(named, entity.toLowerCase()) ? named[entity.toLowerCase()] : whole;
    const hex = entity[1].toLowerCase() === "x";
    const cp = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : "�";
  });
}
function clean(value, max = 300) {
  return String(value || "").replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
function text(html, max = 300) { return clean(decodeEntities(String(html || "").replace(/<[^>]*>/g, " ")), max); }

function attributes(raw) {
  const out = Object.create(null);
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/g;
  for (const match of raw.matchAll(pattern)) {
    const key = match[1].toLowerCase();
    if (!(key in out)) out[key] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return out;
}
function hasClass(attrs, name) { return String(attrs.class || "").split(/\s+/).includes(name); }
function stripIgnored(html) {
  return html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
}
function blocks(html, tag) {
  const re = new RegExp("<" + tag + "\\b((?:[^>\"']|\"[^\"]*\"|'[^']*')*)>([\\s\\S]*?)<\\/" + tag + "\\s*>", "gi");
  return Array.from(html.matchAll(re), m => ({ attrs: attributes(m[1]), inner: m[2] }));
}
function starts(html, tag) {
  const re = new RegExp("<" + tag + "\\b((?:[^>\"']|\"[^\"]*\"|'[^']*')*)>", "gi");
  return Array.from(html.matchAll(re), m => attributes(m[1]));
}
function classBlock(html, tag, klass) { return blocks(html, tag).find(b => hasClass(b.attrs, klass)); }
function sourcePage(value) {
  try {
    const u = new URL(value, ORIGIN);
    const match = u.pathname.match(PAGE_RX);
    if (u.origin === ORIGIN && !u.username && !u.password && !u.search && !u.hash && match) {
      return { url: ORIGIN + u.pathname, video_id: match[1] };
    }
  } catch (_) {}
  return null;
}
function mediaUrl(value, extensions) {
  try {
    const u = new URL(value);
    if (u.origin === CDN && !u.username && !u.password && !u.search && !u.hash &&
        extensions.some(ext => u.pathname.toLowerCase().endsWith(ext))) return u.href;
  } catch (_) {}
  return null;
}
function normalizeDuration(value) {
  const val = clean(value, 40);
  if (/^\d+:\d{2}:\d{2}$/.test(val)) {
    const [h,m,s] = val.split(":").map(Number);
    return (h * 3600 + m * 60 + s) + " s";
  }
  return val;
}

function parseSearch(raw) {
  const html = stripIgnored(raw);
  const count = text(classBlock(html, "p", "sub")?.inner).match(/^([\d,]+)\s+clips?$/i);
  if (!count || !starts(html, "div").some(a => hasClass(a, "grid"))) {
    throw new UserError("The stock site's search format has changed; try again later.");
  }
  const found = new Map();
  for (const card of blocks(html, "a")) {
    if (!hasClass(card.attrs, "card")) continue;
    const page = sourcePage(card.attrs.href || "");
    if (!page || found.has(page.video_id)) continue;
    const title = text(classBlock(card.inner, "span", "cap")?.inner) || clean(starts(card.inner, "img")[0]?.alt);
    const badge = text(classBlock(card.inner, "span", "badge")?.inner, 80).match(/^(.{1,20}?)\s*·\s*(\d+(?:\.\d+)?\s*s|\d+:\d{2}:\d{2})$/i);
    if (!title || !badge) continue;
    found.set(page.video_id, { ...page, title, quality: clean(badge[1],20), duration: normalizeDuration(badge[2]) });
    if (found.size >= SEARCH_WINDOW) break;
  }
  if (!found.size && Number(count[1].replace(/,/g, "")) > 0) {
    throw new UserError("The stock site returned unreadable search results; try again later.");
  }
  return [...found.values()];
}

function parseDetail(raw, videoId) {
  const html = stripIgnored(raw);
  const canonical = starts(html, "link").find(a => (a.rel || "").toLowerCase() === "canonical");
  const page = sourcePage(canonical?.href || "");
  const title = text(blocks(html, "h1")[0]?.inner);
  if (!page || page.video_id !== videoId || !title) throw new UserError("That video is unavailable; search for another clip.");
  const specs = Object.create(null);
  // Match only the source's flat spec boxes, not outer/nested divs.
  for (const m of html.matchAll(/<div\b((?:[^>"']|"[^"]*"|'[^']*')*)>\s*<span\b[^>]*>([\s\S]*?)<\/span\s*>\s*<b\b[^>]*>([\s\S]*?)<\/b\s*>\s*<\/div\s*>/gi)) {
    if (hasClass(attributes(m[1]), "spec")) specs[text(m[2], 40)] = text(m[3], 40);
  }
  if (!specs.Quality || !specs.Duration) throw new UserError("The stock site's video detail format has changed; try again later.");
  const result = {
    ...page, title, quality: specs.Quality, duration: normalizeDuration(specs.Duration),
    format: specs.Format || "", description: text(classBlock(html, "p", "desc")?.inner, 500),
    license: LICENSE_NOTE, license_url: LICENSE_URL
  };
  const player = starts(html, "video")[0] || {};
  const preview = mediaUrl(player.src, [".mp4"]);
  const thumbnail = mediaUrl(player.poster, [".jpg", ".jpeg", ".png", ".webp"]);
  if (preview) result.preview_url = preview;
  if (thumbnail) result.thumbnail_url = thumbnail;
  return result;
}

async function fetchHtml(path, query, progress) {
  if (path !== "/search" && !/^\/v\/clip-[1-9][0-9]{0,11}$/.test(path)) {
    throw new UserError("The requested source path is not supported.");
  }
  const url = ORIGIN + path + (query === undefined ? "" : "?q=" + encodeURIComponent(query));
  const controller = new AbortController();
  let deadline, heartbeat, ticks = 0;
  try {
    progress(0, "Contacting the stock video catalog");
    heartbeat = setInterval(() => progress(++ticks, "Waiting for the catalog"), 3000);
    const timeout = new Promise((_, reject) => {
      deadline = setTimeout(() => {
        controller.abort();
        reject(new UserError("The stock site took too long to respond; try again later."));
      }, TIMEOUT_MS);
    });
    const request = (async () => {
      const response = await fetch(url, {
        method: "GET",
        redirect: "manual",
        headers: { "Accept": "text/html", "User-Agent": "BatiyaoStockVideoPlugin/1.0 (read-only catalog search)" },
        signal: controller.signal,
      });
      if (path !== "/search" && (response.status === 404 || response.status === 410 || (response.status >= 300 && response.status < 400))) {
        throw new UserError("That video is unavailable; search for another clip.");
      }
      if ([401,403,429].includes(response.status)) throw new UserError("The stock site is limiting access; try again later.");
      if (!response.ok) throw new UserError("The stock site is temporarily unavailable; try again later.");
      if (!/^text\/html\b/i.test(response.headers.get("content-type") || "")) {
        throw new UserError("The stock site returned an unexpected response; try again later.");
      }
      if (Number(response.headers.get("content-length")) > MAX_HTML) throw new UserError("The stock site's response was too large; try a narrower search.");
      const body = await response.text();
      // Character and UTF-8 byte limit. The sandbox also provides its own fetch cap.
      if (body.length > MAX_HTML || new TextEncoder().encode(body).length > MAX_HTML) {
        throw new UserError("The stock site's response was too large; try a narrower search.");
      }
      return body;
    })();
    const body = await Promise.race([request, timeout]);
    progress(++ticks, "Reading catalog results");
    return body;
  } catch (error) {
    if (error instanceof UserError) throw error;
    if (controller.signal.aborted) throw new UserError("The stock site took too long to respond; try again later.");
    throw new UserError("The stock site could not be reached; try again later.");
  } finally {
    clearTimeout(deadline);
    clearInterval(heartbeat);
  }
}

async function cached(key, work) {
  const now = Date.now();
  for (const [k,v] of cache) if (v.expires <= now) cache.delete(k);
  if (cache.has(key)) return cache.get(key).value;
  const value = await work();
  cache.set(key, { value, expires: Date.now() + TTL_MS });
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  return value;
}

function requireObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new UserError("Provide the tool's arguments as an object.");
}
function validateKeys(args, keys) {
  requireObject(args);
  if (Object.keys(args).some(key => !keys.includes(key))) throw new UserError("Use only the arguments declared by this tool.");
}
function integer(value, name, min, max, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw new UserError(name + " must be an integer from " + min + " to " + max + ".");
  return value;
}
async function search(args, progress) {
  validateKeys(args, ["query","limit","offset","quality"]);
  if (typeof args.query !== "string" || args.query.length > 120 || !clean(args.query,120)) throw new UserError("Enter a keyword or short phrase of 1 to 120 characters.");
  const query = clean(args.query,120);
  const limit = integer(args.limit,"limit",1,6,6), offset = integer(args.offset,"offset",0,59,0);
  const quality = args.quality;
  if (quality !== undefined && !["HD","4K"].includes(quality)) throw new UserError("quality must be HD or 4K; leave it out for all results.");
  const results = await cached("search:" + query, async () => parseSearch(await fetchHtml("/search",query,progress)));
  const filtered = quality ? results.filter(x => x.quality.toUpperCase() === quality) : results;
  const selected = filtered.slice(offset,offset+limit);
  const next = offset + selected.length;
  return {
    query, results:selected, available_count:filtered.length, offset,
    next_offset:selected.length && next < filtered.length ? next : null,
    message:selected.length ? "Showing " + selected.length + " source matches." : "No matching clips in this result window; try a shorter keyword or different filter."
  };
}
async function detail(args, progress) {
  validateKeys(args,["video_id"]);
  if (typeof args.video_id !== "string" || !ID_RX.test(args.video_id)) throw new UserError("Use the numeric video_id returned by search_stock_videos.");
  return cached("detail:" + args.video_id, async () => parseDetail(await fetchHtml("/v/clip-" + args.video_id,undefined,progress),args.video_id));
}

const success = result => ({ content:[{type:"text",text:JSON.stringify(result)}], structuredContent:result, isError:false });
const failure = message => ({ content:[{type:"text",text:message}], isError:true });
function notifier(token) {
  return (progress,message) => {
    if (token === undefined || token === null || typeof batiyao.plugin.notify !== "function") return;
    try { batiyao.plugin.notify({jsonrpc:"2.0",method:"notifications/progress",params:{progressToken:token,progress,message}}); } catch (_) {}
  };
}
function rpcError(id,code,message) { return {jsonrpc:"2.0",id:id ?? null,error:{code,message}}; }

batiyao.plugin.serve(async message => {
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") return rpcError(message?.id,-32600,"Invalid request");
  const {id,method,params} = message;
  if (id === undefined) return null;
  let result;
  if (method === "initialize") {
    const version = params?.protocolVersion;
    if (typeof version !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(version) || version < "2025-06-18") {
      return rpcError(id,-32602,"Use MCP protocol 2025-06-18 or later.");
    }
    result = {protocolVersion:version,capabilities:{tools:{}},serverInfo:SERVER_INFO};
  } else if (method === "ping") {
    result = {};
  } else if (method === "tools/list") {
    result = {tools:TOOLS};
  } else if (method === "tools/call") {
    try {
      const progress = notifier(params?._meta?.progressToken);
      const args = params?.arguments ?? {};
      if (params?.name === "search_stock_videos") result = success(await search(args,progress));
      else if (params?.name === "get_stock_video") result = success(await detail(args,progress));
      else result = failure("Choose search_stock_videos or get_stock_video.");
    } catch (error) {
      result = failure(error instanceof UserError ? error.message : "The stock video search failed; try again later.");
    }
  } else return rpcError(id,-32601,"Method not found");
  return {jsonrpc:"2.0",id,result};
});
