# Fork notes

Base: upstream `rajhodedara/live-sport-plugin` at commit `61d8207` (2026-12-14).

## Local patches

1. **Segment proxy mode (`PROXY_PLAIN_TS=on`)**
   - `src/services/HlsRewriteService.js`: plain MPEG-TS segment URIs are rewritten to the local `/api/hlschunk` proxy when `PROXY_PLAIN_TS=on`. A server-side proxy can attach the Referer, Origin, Sec-Fetch and User-Agent headers required by header-gated CDNs; players such as Roku/Web Video Caster cannot send them.
   - `src/routes/streamProxy.js`: `/api/hlschunk` now forwards `hlsua` as User-Agent plus the browser fetch headers (`Sec-Fetch-Site: cross-site`, `Sec-Fetch-Mode: cors`, `Sec-Fetch-Dest: empty`, `Accept: */*`), returns upstream error statuses cleanly, and caps concurrent segment streams with `MAX_HLSCHUNK_CONCURRENT` (default 8).

2. **One-click `/play/:id` page**
   - New `src/routes/play.js`, mounted in `src/index.js`.
   - Loads the event stream list, drops the donation row and dead links, probes all candidate playlists, and plays the first working source in hls.js with buttons for other working sources and a direct stream URL.
   - Works over the public HTTPS URL; all segments come from the add-on origin, so no custom header support is needed on the client.

3. **Best Stream row and no donation row**
   - `src/services/BestStreamService.js`, `src/routes/play.js`, `src/streams.js`: every live event starts with a `⭐ Best Stream` row at `/api/manifest/best/<event-id>.m3u8`. When opened it probes all direct sources down to a real segment and serves the first working one. The choice is sticky and re-made after repeated failures. Replays and web-only channels do not get the row.
   - `/play` is mounted before `PublicResolverApiGate` in `src/index.js`; after it, the gate returns 404 for the best route.
   - The upstream `Support Us` row is removed.

4. **US sports and F1, English only (`SPORTS_PROFILE=us-f1`)**
   - `src/services/SportsProfile.js`, applied in `CacheService`: keeps NFL, NCAA, NBA, WNBA, MLB, NHL, Formula 1 and an allowlist of US/Canadian sports channels plus Sky Sports F1. Known non-English sources are dropped; unlabelled ones are kept.
   - Unset the variable to get the full upstream list back.

5. **Dead rows, SportsBite and reliability**
   - `SportsBiteProvider`: embeds now carry `/k/<token>`; requesting it under `/selfhost/cdn/` answered 410, so every SportsBite row looked dead. Uses the path as given.
   - `HlsRewriteService`: the line after `#EXT-X-STREAM-INF` is always treated as a playlist, even without `.m3u8`.
   - `BestStreamService.dropDeadStreams`: each proxied HLS row is probed to its first segment before listing. Proven dead rows are hidden; busy or slow ones stay and the list is cached for 2 s only.
   - Best Stream: replaces feeds frozen for 30 s, flattens single-variant masters so expired variant tokens refresh, avoids the source that just failed.
   - `/api/hlschunk`: follows up to 3 redirects (each through the SSRF gate), tears down when the CDN drops mid-segment, claims its concurrency slot before the first await.
   - Tests: `tests/homelabFork.test.js`. Upstream tests `ak47PlayerHeaderChain`, `pr61PlaybackScenarios`, `recoveryCanonicalIdentity` and `replayHubs` fail by design: they expect no Best row or a donation row.

6. **Games with no streams or the wrong day**
   - `src/services/EventId.js`: ids containing colons (`cdn_daddy:<date>:<teams>`) were cut at the first colon, so those games listed no streams.
   - `CdnLiveProvider`: US night games in `daddy:` rows were dated 24 h early and showed as live the night before.
   - Before kickoff only rows proven to work are listed.
   - Set `MATCHES_CACHE_PATH` to a mounted path, or the game list is empty for about a minute after each rebuild.

## Deploy

Build with the repository Dockerfile and set:

```
ADDON_URL=https://your-addon.example.com
APP_SECRET=<random 32-byte hex>
PROXY_PLAIN_TS=on
MAX_HLSCHUNK_CONCURRENT=8
SPORTS_PROFILE=us-f1
MATCHES_CACHE_PATH=/app/data/matches_cache.json
```

`PROXY_PLAIN_TS=on` sends all video through your server: about 3 to 8 Mbps of upload per viewer. The add-on has no login.
