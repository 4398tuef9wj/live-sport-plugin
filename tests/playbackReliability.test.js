const http = require('http');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');

const LOGS = fs.mkdtempSync(path.join(os.tmpdir(), 'playlog-'));
process.env.PLAYBACK_LOG_DIR = LOGS;
process.env.PORT = '17992';
process.env.PROXY_PLAIN_TS = 'on';
jest.mock('../src/services/OutboundUrlGuard', () => ({
  ...jest.requireActual('../src/services/OutboundUrlGuard'),
  checkOutboundUrl: async (url) => (url.includes('blocked') ? { ok: false, reason: 'blocked_address' } : { ok: true })
}));
const streamProxy = require('../src/routes/streamProxy');
const { Timeline, parseLive } = require('../src/services/BestStreamService');

const VIDEO = Buffer.alloc(188 * 6000);
for (let i = 0; i < VIDEO.length; i++) VIDEO[i] = i % 188 ? (i * 7) % 251 : 0x47;
let source; let addon; let hits; let base; let origin;
const read = (name, headers = {}) => fetch(`${base}/api/hlschunk?url=${encodeURIComponent(`${origin}/${name}`)}`, { headers });

beforeAll(async () => {
  source = http.createServer(async (req, res) => {
    const name = req.url.slice(1); hits[name] = (hits[name] || 0) + 1;
    if (name === 'gone') { res.statusCode = 404; return res.end(); }
    if (name === 'busy' && hits[name] < 3) { res.statusCode = 503; return res.end(); }
    if (name === 'drop' && hits[name] < 3) { res.setHeader('Content-Length', VIDEO.length); res.write(VIDEO.subarray(0, 188 * 1000 * hits[name])); return setTimeout(() => res.destroy(), 50); }
    if (name === 'dies') { res.setHeader('Content-Length', VIDEO.length); res.write(VIDEO.subarray(0, 188 * 1000)); return setTimeout(() => res.destroy(), 20); }
    if (name === 'png') { return res.end(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), Buffer.from('IEND1234'), VIDEO])); }
    for (let at = 0; at < VIDEO.length; at += 188 * 1500) { res.write(VIDEO.subarray(at, at + 188 * 1500)); await new Promise((r) => setTimeout(r, 30)); }
    return res.end();
  }).listen(0, '127.0.0.1');
  addon = express().use(streamProxy).listen(0, '127.0.0.1');
  await new Promise((r) => setTimeout(r, 50));
  origin = `http://127.0.0.1:${source.address().port}`; base = `http://127.0.0.1:${addon.address().port}`;
});
afterAll(() => { for (const s of [source, addon]) { s.closeAllConnections(); s.close(); } fs.rmSync(LOGS, { recursive: true, force: true }); });
beforeEach(() => { hits = {}; });
afterEach(() => jest.restoreAllMocks());
const bytes = async (response) => Buffer.from(await response.arrayBuffer());

test('twelve viewers share one download and all get the whole segment', async () => {
  const results = await Promise.all(Array.from({ length: 12 }, () => read('shared').then(async (r) => [r.status, (await bytes(r)).equals(VIDEO)])));
  expect(results).toEqual(Array(12).fill([200, true]));
  expect(hits.shared).toBe(1);
  expect((await bytes(await read('shared'))).equals(VIDEO)).toBe(true);
  expect(hits.shared).toBe(1);
});

test('thirty different segments at once queue instead of being refused', async () => {
  const results = await Promise.all(Array.from({ length: 30 }, (_, i) => read(`many${i}`).then(async (r) => [r.status, (await bytes(r)).length])));
  expect(results).toEqual(Array(30).fill([200, VIDEO.length]));
});

test('a source that drops mid-segment is continued without a gap', async () => {
  expect((await bytes(await read('drop'))).equals(VIDEO)).toBe(true);
  expect(hits.drop).toBe(3);
});

test('a busy source is retried; a missing segment fails quickly', async () => {
  expect((await bytes(await read('busy'))).equals(VIDEO)).toBe(true);
  const gone = await read('gone');
  expect(gone.status).toBe(404);
  expect(hits.gone).toBe(2);
});

test('a segment that never completes is cut off, not passed as complete', async () => {
  await expect(read('dies').then(bytes)).rejects.toThrow();
});

test('the .ts name serves the same segment', async () => {
  const response = await fetch(`${base}/api/hlschunk/video.ts?url=${encodeURIComponent(`${origin}/named`)}`);
  expect((await bytes(response)).equals(VIDEO)).toBe(true);
});

test('disguised segments are cleaned; blocked addresses stay blocked', async () => {
  expect((await bytes(await read('png'))).equals(VIDEO)).toBe(true);
  expect((await read('blocked')).status).toBe(403);
  expect(hits.blocked).toBeUndefined();
});

test('changing source continues the numbering and marks the cut', () => {
  const t = new Timeline('nuvio_sport_x', 'https://a.test');
  t.warm = () => {};
  t.next = 100;
  const list = (start, count, name) => parseLive(`#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:${start}\n` + Array.from({ length: count }, (_, i) => `#EXTINF:4,\n${name}${start + i}.ts`).join('\n'));
  const start = Date.now();
  t.add(list(900, 5, 'a'), 's1', 'https://a.test/x');
  t.add(list(901, 5, 'a'), 's1', 'https://a.test/x');
  t.add(list(7, 5, 'b'), 's2', 'https://a.test/x');
  jest.spyOn(Date, 'now').mockImplementation(() => start + 24000);
  const text = t.render();
  expect(text).toMatch(/#EXT-X-MEDIA-SEQUENCE:10\d\n/);
  expect(text.match(/[ab]\d+\.ts/g).join(' ')).toContain('a904.ts a905.ts b9.ts b10.ts');
  expect(text).toMatch(/a905\.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:4,\nhttps:\/\/a\.test\/b9\.ts/);
});

test('a source that delivers in bursts is published evenly', () => {
  const t = new Timeline('nuvio_sport_y', 'https://a.test');
  t.warm = () => {};
  const start = Date.now();
  let now = start;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  const list = (first) => parseLive(`#EXTM3U\n#EXT-X-TARGETDURATION:3\n#EXT-X-MEDIA-SEQUENCE:${first}\n` + Array.from({ length: 14 }, (_, i) => `#EXTINF:3,\na${first + i}.ts`).join('\n'));
  t.add(list(0), 's', 'https://a.test/x');
  // Three pieces at once, then nothing for 9 s. A player holding 9 s must never run dry.
  let longest = 0; let last = start; let seen = t.entries[t.entries.length - 1].number;
  for (let second = 1; second <= 90; second++) {
    now = start + second * 1000;
    if (second % 9 === 0) t.add(list(second / 3), 's', 'https://a.test/x');
    t.render();
    const newest = t.entries[t.entries.length - 1].number;
    if (newest !== seen) { seen = newest; last = now; }
    longest = Math.max(longest, now - last);
  }
  expect(longest).toBeLessThanOrEqual(3000);
});

test('a source with little past video starts without a pause', () => {
  const t = new Timeline('nuvio_sport_z', 'https://a.test');
  t.warm = () => {};
  const start = Date.now(); let now = start;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  const list = (first) => parseLive(`#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:${first}\n` + Array.from({ length: 5 }, (_, i) => `#EXTINF:4,\na${first + i}.ts`).join('\n'));
  t.add(list(0), 's', 'https://a.test/x');
  // A player that starts with everything published must always get the next piece in time.
  let buffer = t.publishedS; let lowest = buffer; let had = t.publishedS;
  for (let second = 1; second <= 60; second++) {
    now = start + second * 1000;
    if (second % 4 === 0) t.add(list(second / 4), 's', 'https://a.test/x');
    t.render();
    buffer += t.publishedS - had - 1; had = t.publishedS;
    lowest = Math.min(lowest, buffer);
  }
  expect(lowest).toBeGreaterThanOrEqual(4);
});

test('log holds events but no links, tokens or addresses', async () => {
  await read('drop?token=SECRET').then((r) => r.arrayBuffer());
  await new Promise((r) => setTimeout(r, 1300));
  const text = fs.readdirSync(LOGS).map((name) => fs.readFileSync(path.join(LOGS, name), 'utf8')).join('');
  expect(text).toContain('segment_retry');
  expect(text).not.toMatch(/SECRET|http:\/\/|\/drop/);
});

test('sources that lose frames or repeat them come after smooth ones', () => {
  const { timing, order, losesFrames } = require('../src/services/StreamSmoothness');
  const steady = Array.from({ length: 180 }, (_, i) => i / 60);
  expect(timing(steady)).toMatchObject({ fps: 60, lost: 0 });
  const holes = steady.filter((_, i) => ![60, 61, 62].includes(i));
  expect(timing(holes)).toMatchObject({ fps: 60, lost: 3 });
  expect(losesFrames(timing(holes))).toBe(true);
  const items = [
    { n: 'choppy 1080', v: { lost: 3, height: 1080, fresh: 0.7 } }, { n: 'smooth 720', v: { lost: 0, height: 720, fresh: 1 } },
    { n: 'repeats', v: { lost: 0, height: 1080, fresh: 0.5 } }, { n: 'unknown', v: null }, { n: 'smooth 1080', v: { lost: 0, height: 1080, fresh: 1 } }];
  expect(order(items, (item) => item.v).map((item) => item.n)).toEqual(['smooth 1080', 'smooth 720', 'unknown', 'repeats', 'choppy 1080']);
});
