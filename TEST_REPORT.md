# Validation report

Validated 2026-12-17 with Node.js 24.24.0 and the unmodified Batiyao plugin
simulator retrieved from the official plugin-sample repository.

| Check | Result |
| --- | --- |
| Manifest version, required metadata, host purpose, file size, icon format and tool rules | Passed official simulator |
| MCP initialization (2025-11-25) and tool listing | Passed official simulator |
| Exact full tool schema/annotation parity between manifest and runtime | Passed independent test |
| Search, card fields, linked source IDs, 4K/HD filters, pagination, both duration forms | Passed independent tests |
| Empty search versus upstream/layout failure | Passed independent tests |
| Error result shape, invalid arguments, unknown tools | Passed independent tests |
| Host/media allowlist, URL encoding, secret-free headers, redirect handling | Passed independent tests |
| Structured output schema, JSON fallback, progress token behavior | Passed independent tests |
| Live search through official simulator | Passed: coffee returned 28 matches (3 shown) |
| Live detail through official simulator | Passed: ID 2271 returned original page, duration 19.18 s, 4K label, source MP4 and thumbnail URLs |
| Live empty search through official simulator | Passed: returned an empty list without an error |
| Live network permission checks | Passed: activity listed only https://free-stock.video |
| Device-level Android/iOS test | Not performed |
| Public GitHub repository / marketplace review | Not performed |

Automated offline suite: **10 tests passed, zero failed**.

The official simulator is a desktop approximation of the phone sandbox.
Tests verified provider metadata and returned links, not media file playback
or the accuracy of the resolution labels. Source results can vary over time.
The published repository/privacy URL will become valid once the maintainer
creates the public repository. Public launch should follow a real-device
installation test and confirmation of source terms for automated access.
