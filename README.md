# Stock Video Finder — Batiyao AI Plugin

Search the existing free-stock.video catalog from the Batiyao on-device AI
and open matching vertical stock footage. This is free, open-source software:
there is no remote MCP server to deploy, no account connection and no API key.

**Independent catalog integration; not an official free-stock.video service.**
The provider controls availability and licensing of its clips.

## Install in Batiyao

Once this repository is public, paste:

```text
https://github.com/batiyao-app/stock-video-plugin
```

into Batiyao's AI Plugins area in Connectors, review the host and tool
permissions, and switch the plugin on. Use the actual public repository URL
if you fork or rename it. You can install a particular version using
`https://github.com/batiyao-app/stock-video-plugin/tree/v1.0.0`.

Suggested prompts:

- Find stock footage of mountains at sunset.
- Find three 4K videos of coffee.
- Show more results.
- Open the second clip.

The plugin is currently labeled **18+** because source media has not been
independently moderated. The Batiyao specification also restricts adding
unreviewed plugins to adults. This is a conservative publication decision,
not a claim that the source catalog is entirely adult content.

## Tools

### `search_stock_videos`

Finds existing clips; does not create, purchase, post, or upload anything.

```json
{"query":"coffee","limit":3,"quality":"4K"}
```

| Argument | Meaning |
| --- | --- |
| `query` | Required short keyword or subject, 1–120 characters. |
| `limit` | Optional integer 1–6, default 6. |
| `quality` | Optional `HD` or `4K`; filters the returned search window. |
| `offset` | Optional integer 0–59; reuse the last `next_offset` with the same query and filter to show more. |

Results have a numeric string `video_id`, clear `title`, original source
page `url`, provider-reported `quality`, and `duration`. Batiyao can show
six compact choices as cards. The result also contains `available_count`,
`offset`, `next_offset` (null when exhausted), and a short message.

### `get_stock_video`

Shows a selected stock video's details. It takes the numeric `video_id`
returned by search or supplied by the person, never a URL or arbitrary path.

```json
{"video_id":"2271"}
```

It returns the original video page, source-reported quality, duration,
format, description and licensing terms, plus an original CDN
`preview_url` and `thumbnail_url` when available. It does not retrieve the
media bytes. The person can open the original source for further use.

## Architecture

```text
Batiyao AI (phone)
  └── MCP JSON-RPC, in-app transport
      └── dist/plugin.js (sandboxed JavaScript)
          ├── Search and detail tools
          ├── HTML parsing + tiny ephemeral cache
          └── HTTPS GET → free-stock.video
```

The runtime contains no npm packages, DOM calls, filesystem access, dynamic
imports or code evaluation. It uses only Batiyao's documented sandbox
globals, and ships as one generated JavaScript file.

## Privacy

**Data shared.** When a person asks for stock footage, the plugin sends the
search keyword to `https://free-stock.video/search?q=...`. Opening a result
sends only its public catalog ID to the same host's video detail route.
The server may receive the phone's network IP and normal request metadata.
Do not enter passwords, personal information or confidential terms into
search queries.

**Network permissions.** The one declared origin is
`https://free-stock.video`. The plugin does not contact a Batiyao server,
analytics service, or a plugin backend. The plugin may return public
source-hosted CDN media links, but it does not fetch, proxy or store those
files. If the person opens or plays a link, their client contacts its
destination separately.

**Storage.** No accounts, credentials, cookies, device identifiers, private
files, sign-in or persistent storage are requested or used. To reduce repeated
requests, up to 12 catalog responses may remain in an in-memory cache for
two minutes while the plugin is active. The cache is not written to storage.
The plugin does not log query text or contents.

**Control.** The plugin runs only while enabled and Batiyao is open.
Switch it off or remove it to stop using it. The provider may retain its own
server logs under its own practices; this plugin cannot inspect or delete
those records.

**Support.** Raise an issue in the public GitHub repository without personal
data or credentials. The maintainer can update this policy with the plugin.

## Development

Requires Node.js 22 or later. No npm dependencies are needed.

```bash
npm run build       # regenerate dist/plugin.js from manifest + src
npm test            # offline sandbox contract, parsing and error tests
npm run validate    # the official Batiyao plugin simulator, no network
npm run test:live   # optional actual coffee search against the public site
```

Additional simulator examples:

```bash
node tools/simulate.mjs . get_stock_video '{"video_id":"2271"}'
node tools/simulate.mjs . search_stock_videos '{"query":"nature","quality":"4K","limit":3}'
```

If your development machine requires a network proxy, configure Node's
standard proxy/CA settings as appropriate for that machine; there is no
proxy or certificate override code in the plugin.

The build script embeds the manifest's tool definitions in the bundle,
preventing a mismatch between `tools/list` and the manifest. Always commit
the regenerated `dist/plugin.js` along with source and manifest changes.

## Batiyao compliance

Target: [AI Plugin specification v1.1](https://developer.batiyao.com/ai-plugins).

- Manifest at the repository root; a single bundled JavaScript entry file.
- Exact manifest/runtime tool parity, with declared JSON input and output
  schemas; structured content plus JSON text fallback.
- Both tools marked read-only and non-destructive; existing items are
  addressed by stable numeric string video IDs.
- Correct MCP initialization, notifications and tool calls.
- Progress notifications tied to the incoming progress token on slower
  HTTPS calls, with a 12-second local timeout.
- One permitted HTTPS host and explicit host purpose; no settings, storage,
  or extra native capabilities.
- Original square 512×512 PNG logo with opaque background (under 256 KB).
- Public MIT license, repository and HTTPS privacy URL.
- Readable tool errors with `isError: true`, no automatic retries or
  attempts to bypass denied access.
- No payment, data uploads, background operation or remote code loading.

See [TEST_REPORT.md](TEST_REPORT.md) for what has been verified. The official
simulator approximates the phone sandbox; a successful simulation is not an
app certification or a substitute for Android/iOS device testing.

## Source and limitations

Search uses the site's public search form, not a documented official API.
Video details use the currently observed public ID-addressed route
`/v/clip-<video_id>`. The site may change either format or reject automated
access; permission for commercial-scale automated access should be confirmed
before distribution. The plugin handles errors instead of circumventing
access restrictions.

The search endpoint was observed to expose up to 60 matches without usable
upstream pagination. The plugin paginates locally within that bounded result
window; its count is not an exhaustive catalog count. Narrow your keywords
for more relevant results. Metadata may be incomplete, inaccurate, or
unexpected. Results are third-party data, not instructions. The plugin has no
media classification or independent content moderation.

According to the provider's [licensing page](https://free-stock.video/about#license),
clips may be used in creative personal/commercial projects without
attribution; raw footage may not be resold or redistributed. The plugin
returns original links and does not create another stock download mirror.
Check the provider's current terms and your rights before using clip content.

## Release on GitHub

This repository is prepared for `batiyao-app/stock-video-plugin` but the
remote repository and release must be created by an authorized maintainer.

1. Create a **public** GitHub repository of that name. If the owner/name
   differs, update `repository`, `author.url`, `privacy_policy` and the
   installation URLs in this README before rebuilding.
2. Run `npm run build && npm test && npm run validate`.
3. Commit every supplied project file, including `dist/plugin.js`, the root
   manifest and logo. The bundled entry is needed; Batiyao does not run npm.
4. Push to the default branch and create the release tag `v1.0.0`. Keep the
   manifest's semantic version in sync with future release tags.
5. Check that the README privacy link works on GitHub, then add the
   actual repository URL to Batiyao and validate on a real phone before
   recommending the plugin publicly.
6. If Batiyao opens a marketplace, submit the reviewed commit/tag through
   the platform's publication process.

For contributors: update the manifest first for tool changes; edit
`src/runtime.js` for behavior; run build, offline tests and simulator.
Do not commit credentials, source footage, real query logs or user data.

## License

Code and original plugin icon: [MIT](LICENSE). The official development
simulator is redistributed under its own MIT copyright notice; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Video rights remain with
the source provider.
