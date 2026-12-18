import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const manifest = JSON.parse(readFileSync(new URL("../batiyao-plugin.json", import.meta.url), "utf8"));
const code = readFileSync(new URL("../dist/plugin.js", import.meta.url), "utf8");
const origin = "https://free-stock.video";
const SEARCH = '<p class="sub">4 clips</p><div class="grid">' +
  '<a class="card" href="/v/waves-11"><img alt="Waves"><span class="badge">HD · 5.21 s</span><span class="cap">Ocean &amp; waves</span></a>' +
  '<a href="https://free-stock.video/v/sunset-12" class="card"><span class="badge">4K · 0:01:02</span><span class="cap">Sunset &#x2600;</span></a>' +
  '<a class="card" href="/v/sunset-12"><span class="badge">4K · 62 s</span><span class="cap">Duplicate</span></a>' +
  '<a class="card" href="https://evil.invalid/v/evil-13"><span class="badge">HD · 1 s</span><span class="cap">External</span></a>' +
  '</div>';
const EMPTY = '<p class="sub">0 clips</p><div class="grid"></div>';
const DETAIL = '<link href="https://free-stock.video/v/waves-11" rel="canonical">' +
  '<video src="https://cdn.free-stock.video/example/waves.mp4" poster="https://cdn.free-stock.video/example/waves.jpg"></video>' +
  '<h1>Ocean &amp; waves</h1><p class="desc">Waves on a beach</p>' +
  '<div class="spec"><span>Format</span><b>Vertical 9:16</b></div>' +
  '<div class="spec"><span>Quality</span><b>HD</b></div>' +
  '<div class="spec"><span>Duration</span><b>5.21 s</b></div>';
const html = (code, body, type="text/html") => new Response(body,{status:code,headers:{"content-type":type}});

function sandbox(fetcher = (url) => {
  if (new URL(url).pathname === "/v/clip-11") return html(200,DETAIL);
  if (new URL(url).searchParams.get("q") === "nothing") return html(200,EMPTY);
  return html(200,SEARCH);
}) {
  let handler, id=0;
  const calls=[], notifications=[];
  const fetch = async (url,options) => {
    calls.push({url,options});
    assert.equal(new URL(url).origin,origin);
    assert.equal(options.method,"GET");
    assert.equal(options.redirect,"manual");
    assert.ok(!("Cookie" in options.headers));
    assert.ok(!("Authorization" in options.headers));
    return fetcher(url,options);
  };
  const ctx=vm.createContext({
    batiyao:{plugin:{serve:h=>handler=h,notify:n=>notifications.push(structuredClone(n)),config:{}}},
    fetch,URL,AbortController,TextEncoder,TextDecoder,setTimeout,clearTimeout,setInterval,clearInterval,
  },{codeGeneration:{strings:false,wasm:false}});
  vm.runInContext(code,ctx);
  assert.equal(typeof handler,"function");
  const rpc=async(method,params)=>structuredClone(await handler({jsonrpc:"2.0",id:++id,method,params}));
  const call=async(name,args,token="test-token")=>(await rpc("tools/call",{name,arguments:args,_meta:{progressToken:token}})).result;
  return {rpc,call,calls,notifications,handler};
}

// Independent validation of all output-schema keywords used by this plugin.
function checkSchema(schema,value) {
  const typ=value===null?"null":Array.isArray(value)?"array":Number.isInteger(value)?"integer":typeof value;
  assert.ok([schema.type].flat().includes(typ), "type " + typ);
  if (schema.type==="object") {
    for(const key of schema.required||[]) assert.ok(Object.hasOwn(value,key),"missing "+key);
    for(const [key,val] of Object.entries(value)) {
      if(schema.additionalProperties===false) assert.ok(Object.hasOwn(schema.properties,key),"extra "+key);
      if(schema.properties[key]) checkSchema(schema.properties[key],val);
    }
  }
  if(schema.type==="array") {
    if(schema.maxItems!==undefined) assert.ok(value.length<=schema.maxItems);
    for(const val of value) checkSchema(schema.items,val);
  }
  if(typ==="integer") {
    if(schema.minimum!==undefined) assert.ok(value>=schema.minimum);
    if(schema.maximum!==undefined) assert.ok(value<=schema.maximum);
  }
  if(typ==="string") {
    if(schema.pattern) assert.match(value,new RegExp(schema.pattern));
    if(schema.format==="uri") assert.doesNotThrow(()=>new URL(value));
  }
}
function validated(tool,result) {
  assert.equal(result.isError,false);
  const schema=manifest.tools.find(t=>t.name===tool).outputSchema;
  checkSchema(schema,result.structuredContent);
  assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent);
  return result.structuredContent;
}

test("initialize, notification, tools/list exact manifest parity, ping",async()=>{
  const s=sandbox();
  const init=await s.rpc("initialize",{protocolVersion:"2025-11-25"});
  assert.deepEqual(init.result,{protocolVersion:"2025-11-25",capabilities:{tools:{}},serverInfo:{name:manifest.name,version:manifest.version}});
  assert.equal(await s.handler({jsonrpc:"2.0",method:"notifications/initialized"}),null);
  const list=await s.rpc("tools/list",{});
  assert.deepEqual(list.result.tools,manifest.tools);
  assert.deepEqual((await s.rpc("ping",{})).result,{});
  assert.equal((await s.rpc("unknown",{})).error.code,-32601);
  assert.equal((await s.rpc("initialize",{protocolVersion:"2024-11-05"})).error.code,-32602);
  assert.equal(s.calls.length,0);
});
test("search, schema, numeric IDs, URL allowlist, entities, durations and de-duplication",async()=>{
  const s=sandbox();
  const r=validated("search_stock_videos",await s.call("search_stock_videos",{query:"ocean"}));
  assert.equal(r.available_count,2);
  assert.deepEqual(r.results.map(x=>[x.video_id,x.title,x.duration]),[["11","Ocean & waves","5.21 s"],["12","Sunset ☀","62 s"]]);
  assert.equal(r.next_offset,null);
  assert.equal(s.calls.length,1);
  assert.equal(s.notifications[0].params.progressToken,"test-token");
  assert.equal(s.notifications[0].method,"notifications/progress");
  assert.ok(s.notifications.every((n,i,a)=>i===0||n.params.progress>a[i-1].params.progress));
});
test("filter, pagination and in-memory cache",async()=>{
  const s=sandbox();
  const page=validated("search_stock_videos",await s.call("search_stock_videos",{query:"ocean",limit:1}));
  assert.equal(page.next_offset,1);
  const next=validated("search_stock_videos",await s.call("search_stock_videos",{query:"ocean",limit:1,offset:page.next_offset}));
  assert.equal(next.results[0].video_id,"12");
  assert.equal(next.next_offset,null);
  const filtered=validated("search_stock_videos",await s.call("search_stock_videos",{query:"ocean",quality:"4K"}));
  assert.equal(filtered.available_count,1);
  assert.equal(filtered.results[0].quality,"4K");
  assert.equal(s.calls.length,1);
});
test("detail returns original source URL, CDN preview and license metadata",async()=>{
  const s=sandbox();
  const result=validated("get_stock_video",await s.call("get_stock_video",{video_id:"11"}));
  assert.equal(result.url,origin+"/v/waves-11");
  assert.equal(result.preview_url,"https://cdn.free-stock.video/example/waves.mp4");
  assert.equal(result.thumbnail_url,"https://cdn.free-stock.video/example/waves.jpg");
  assert.equal(result.format,"Vertical 9:16");
  assert.match(result.license,/Do not resell/);
  assert.equal(s.calls.length,1);
  assert.equal(s.calls[0].url,origin+"/v/clip-11");
});
test("empty, invalid arguments and no accidental contact",async()=>{
  const s=sandbox();
  const empty=validated("search_stock_videos",await s.call("search_stock_videos",{query:"nothing"}));
  assert.deepEqual(empty.results,[]);
  for (const [tool,args] of [
    ["search_stock_videos",{}],["search_stock_videos",{query:" "}],
    ["search_stock_videos",{query:"ocean",quality:"8K"}],
    ["search_stock_videos",{query:"ocean",limit:7}],["search_stock_videos",{query:"ocean",offset:-1}],
    ["search_stock_videos",{query:"ocean",url:"https://evil.invalid"}],
    ["get_stock_video",{video_id:"https://evil.invalid"}],["get_stock_video",{video_id:"../search"}],
    ["get_stock_video",{video_id:11}],["unknown",{}]
  ]) {
    const r=await s.call(tool,args);
    assert.equal(r.isError,true);
    assert.equal(typeof r.content[0].text,"string");
    assert.equal(r.structuredContent,undefined);
  }
  assert.equal(s.calls.length,1);
});
test("query is encoded, not interpreted as a URL or extra parameter",async()=>{
  const s=sandbox();
  const q="ocean&redirect=https://evil.invalid/#";
  validated("search_stock_videos",await s.call("search_stock_videos",{query:q}));
  const u=new URL(s.calls[0].url);
  assert.equal(u.pathname,"/search");
  assert.deepEqual([...u.searchParams.entries()],[["q",q]]);
});
test("layout changes, unavailable clips, upstream errors and non-HTML return plain errors",async()=>{
  const cases=[
    ["/search",()=>html(200,"<h1>Access denied</h1>"),/format has changed/],
    ["/search",()=>html(200,'<p class="sub">2 clips</p><div class="grid"></div>'),/unreadable/],
    ["/search",()=>html(403,"Denied"),/limiting access/],
    ["/search",()=>html(429,"Rate limit"),/limiting access/],
    ["/search",()=>html(503,"Unavailable"),/temporarily unavailable/],
    ["/search",()=>html(200,"{}", "application/json"),/unexpected response/],
    ["/search",()=>html(200,"x".repeat(1500001)),/too large/],
    ["/search",()=>{throw new Error("private diagnostic");},/could not be reached/],
    ["/v",()=>new Response(null,{status:302,headers:{location:"https://evil.invalid"}}),/unavailable/],
    ["/v",()=>html(200,DETAIL.replace("waves-11","other-12")),/unavailable/],
  ];
  for (const [path,fetcher,expected] of cases) {
    const s=sandbox(fetcher);
    const result=path==="/search"?await s.call("search_stock_videos",{query:"ocean"}):await s.call("get_stock_video",{video_id:"11"});
    assert.equal(result.isError,true);
    assert.match(result.content[0].text,expected);
    assert.equal(s.calls.length,1);
  }
});
test("foreign and credential-bearing media links are discarded",async()=>{
  const s=sandbox(()=>html(200,DETAIL.replace("https://cdn.free-stock.video/example/waves.mp4","https://cdn.free-stock.video.evil.invalid/a.mp4").replace("https://cdn.free-stock.video/example/waves.jpg","https://user@cdn.free-stock.video/a.jpg")));
  const r=validated("get_stock_video",await s.call("get_stock_video",{video_id:"11"}));
  assert.ok(!("preview_url" in r));
  assert.ok(!("thumbnail_url" in r));
});
test("progress token absent means no notifications",async()=>{
  const s=sandbox();
  validated("search_stock_videos",await s.call("search_stock_videos",{query:"ocean"},null));
  assert.equal(s.notifications.length,0);
});
test("manifest has least privilege and bundled entry only",()=>{
  assert.equal(manifest.batiyao_plugin,"1.1");
  assert.deepEqual(manifest.allowed_hosts,[origin]);
  assert.deepEqual(Object.keys(manifest.host_purposes),[origin]);
  assert.deepEqual(manifest.capabilities,[]);
  assert.deepEqual(manifest.user_config,{});
  assert.notEqual(manifest.storage,true);
  assert.deepEqual(manifest.files,["dist/plugin.js"]);
  for(const tool of manifest.tools) {
    assert.equal(tool.annotations.readOnlyHint,true);
    assert.equal(tool.annotations.destructiveHint,false);
    assert.ok(tool.outputSchema);
  }
});
