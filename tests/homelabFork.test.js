const http = require('http');

const PORT = 17991;
process.env.PORT = String(PORT);
process.env.SPORTS_PROFILE = 'us-f1';
process.env.PROXY_PLAIN_TS = 'on';
const BASE = 'https://sports.test.media';

const { bestPlaylist, dropDeadStreams, findWorkingStreams } = require('../src/services/BestStreamService');
const { applyProfile } = require('../src/services/SportsProfile');
const { rewriteHlsPlaylist } = require('../src/services/HlsRewriteService');
const SportsBiteProvider = require('../src/providers/SportsBiteProvider');

let server; let state; let sequence;
const link = (name) => `${BASE}/api/manifest.m3u8?url=${name}`;
const media = (name) => `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:${sequence[name] = (sequence[name] || 0) + (state.frozen.has(name) ? 0 : 1)}\n#EXTINF:4,\n${BASE}/api/hlschunk?url=${name}\n`;

beforeAll((done) => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, BASE); const name = url.searchParams.get('url');
    if (url.pathname.startsWith('/stream/')) return res.end(JSON.stringify({ streams: state.rows.map((n) => ({ name: '⚡ Direct Stream', title: n, url: link(n) })) }));
    if (state.hang.has(name)) return undefined;
    if (state.dead.has(name)) { res.statusCode = 404; return res.end('Stream not found or expired'); }
    if (url.pathname === '/api/hlschunk') { res.statusCode = state.badSegment.has(name) ? 403 : state.busy.has(name) ? 503 : 200; return res.end('GGGG'); }
    if (name.startsWith('master')) return res.end(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n${BASE}/api/manifest?url=${state.child}\n`);
    return res.end(media(name));
  }).listen(PORT, '127.0.0.1', done);
});
afterAll((done) => { server.closeAllConnections(); server.close(done); });
beforeEach(() => { sequence = {}; state = { rows: [], child: 'child', dead: new Set(), badSegment: new Set(), busy: new Set(), hang: new Set(), frozen: new Set() }; });
afterEach(() => jest.restoreAllMocks());

test('hides dead rows, keeps busy, slow and non-HLS rows', async () => {
  state.dead.add('d1'); state.badSegment.add('d2'); state.busy.add('b1'); state.hang.add('h1');
  const rows = ['a1', 'd1', 'd2', 'b1', 'h1'].map((n) => ({ title: n, url: link(n) })).concat({ title: 'web', externalUrl: 'https://x.y' });
  const started = Date.now();
  const { kept, unsure } = await dropDeadStreams(rows, BASE, { budgetMs: 700 });
  expect(unsure).toBe(true);
  expect(kept.map((r) => r.title)).toEqual(['a1', 'b1', 'h1', 'web']);
  expect(Date.now() - started).toBeLessThan(1500);
  const strict = await dropDeadStreams(rows, BASE, { budgetMs: 300, requireProof: true });
  expect(strict.kept.map((r) => r.title)).toEqual(['a1', 'web']);
});

test('best stream skips dead sources and fails over when the chosen one dies', async () => {
  state.rows = ['e1', 'e2', 'e3']; state.dead.add('e1');
  expect(await bestPlaylist('nuvio_sport_a', BASE)).toContain('url=e2');
  state.dead.add('e2');
  const start = Date.now();
  let text = '';
  for (let poll = 1; poll < 6 && !text.includes('url=e3'); poll++) {
    jest.spyOn(Date, 'now').mockImplementation(() => start + poll * 4000);
    text = await bestPlaylist('nuvio_sport_a', BASE);
    expect(text).toContain('#EXTM3U'); // players never see the failure
  }
  expect(text).toContain('url=e3');
  expect(text).toMatch(/url=e2\n(?:.*\n)*?#EXT-X-DISCONTINUITY\n(?:.*\n)*?.*url=e3/);
});

test('best stream never picks a betting channel listed under a game', async () => {
  state.rows = ['SPORTSGRID', 'z1'];
  expect(await bestPlaylist('nuvio_sport_grid', BASE)).toContain('url=z1');
  state.rows = ['SPORTSGRID'];
  expect(await bestPlaylist('nuvio_sport_grid2', BASE)).toBeNull();
  expect(await bestPlaylist('nuvio_sport_cdn_ch_xx_sportsgrid', BASE)).toContain('url=SPORTSGRID');
});

test('best stream replaces a frozen feed', async () => {
  state.rows = ['f1', 'f2']; state.frozen.add('f1');
  const start = Date.now();
  expect(await bestPlaylist('nuvio_sport_b', BASE)).toContain('url=f1');
  jest.spyOn(Date, 'now').mockImplementation(() => start + 4000);
  await bestPlaylist('nuvio_sport_b', BASE);
  jest.spyOn(Date, 'now').mockImplementation(() => start + 40000);
  expect(await bestPlaylist('nuvio_sport_b', BASE)).toContain('url=f2');
});

test('single-variant master is flattened and an expired variant is refreshed', async () => {
  state.rows = ['master1']; state.child = 'c1';
  expect(await bestPlaylist('nuvio_sport_c', BASE)).toContain('hlschunk?url=c1');
  state.dead.add('c1'); state.child = 'c2'; sequence.c2 = sequence.c1;
  const start = Date.now();
  jest.spyOn(Date, 'now').mockImplementation(() => start + 4000);
  expect(await bestPlaylist('nuvio_sport_c', BASE)).toContain('hlschunk?url=c2');
});

test('returns null when nothing works', async () => {
  state.rows = ['g1']; state.dead.add('g1');
  expect(await bestPlaylist('nuvio_sport_d', BASE)).toBeNull();
  expect((await findWorkingStreams('nuvio_sport_d', BASE)).total).toBe(1);
});

test('extensionless master variants go through the manifest proxy', () => {
  const out = rewriteHlsPlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n/v/tok_en\n', 'https://sportsbite.org/k/abc', { absoluteAddonBaseUrl: BASE });
  expect(out).toContain(`${BASE}/api/manifest?url=${encodeURIComponent('https://sportsbite.org/v/tok_en')}`);
});

test('SportsBite uses the /k/ playlist path from the embed', async () => {
  const provider = new SportsBiteProvider();
  jest.spyOn(provider, 'proxyFetch').mockResolvedValue({ ok: true, text: async () => `var source = window.atob("${Buffer.from('/k/Ab_c-1').toString('base64')}");` });
  const [row] = await provider.resolveStream('s-1', 'american_football', 'A at B', { embedUrl: 'https://sportsbite.org/selfhost/embed/s-1' });
  expect(row.url).toContain(`url=${encodeURIComponent('https://sportsbite.org/k/Ab_c-1')}&`);
});

test('profile keeps US leagues, F1 and English sources only', () => {
  const m = (category, league, title, language) => ({ category, league, title, sources: [{ id: '1', language }] });
  const keep = [m('american_football', 'NFL', 'A at B'), m('basketball', 'NBA', 'A vs B'), m('hockey', '', 'Boston Bruins vs New York Islanders'), m('motorsport', 'Formula 1', 'RACE - F1 2026'), m('networks', '', 'ESPN 2', 'English')];
  const drop = [m('cricket', 'IPL', 'A vs B'), m('basketball', 'NBL', 'Sydney Kings vs. Illawarra Hawks'), m('motorsport', 'Formula 1', 'F1 Academy Dutch'), m('motorsport', 'NASCAR', 'Race'), m('networks', '', 'ESPN Deportes'), m('networks', '', 'ESPN', 'Dutch')];
  expect(applyProfile([...keep, ...drop])).toEqual(keep);
});

test('event ids containing colons keep the whole id; only episode suffixes are cut', () => {
  const { parseEventId } = require('../src/services/EventId');
  expect(parseEventId('cdn_daddy:2026-12-25:a-b')).toEqual({ matchId: 'cdn_daddy:2026-12-25:a-b', episodeIndex: null, isHubEpisode: false });
  expect(parseEventId('cdn_daddy:2026-12-25:a-b:1:2')).toMatchObject({ matchId: 'cdn_daddy:2026-12-25:a-b', episodeIndex: 2 });
  expect(parseEventId('rz_x:hub_1:3')).toEqual({ matchId: 'rz_x', episodeIndex: 3, isHubEpisode: true });
  expect(parseEventId('dami_1')).toMatchObject({ matchId: 'dami_1', episodeIndex: null });
});

test('US night games from the daddy schedule land on the right day', async () => {
  const CdnLiveProvider = require('../src/providers/CdnLiveProvider');
  const provider = new CdnLiveProvider({ circuitBreaker: { wrapSync: () => ({ fire: async () => ({}) }) } });
  const row = (gameID, tournament, start) => ({ gameID, tournament, start, status: 'NS', homeTeam: gameID.split(':')[2], awayTeam: 'Z', channels: [{}] });
  provider.fetchMain = { fire: async () => ({ 'cdn-live-tv': { NFL: [row('daddy:2026-12-25:night', 'NFL', '2026-12-25 01:15'), row('daddy:2026-12-25:day', 'NFL', '2026-12-25 18:00')], Basketball: [row('daddy:2026-12-25:nbl', 'NBL', '2026-12-25 05:30')] } }) };
  const at = Object.fromEntries((await provider.getEventMatches()).filter((m) => m.id.startsWith('cdn_daddy')).map((m) => [m.id.split(':')[2], new Date(Number(m.date)).toISOString().slice(0, 16)]));
  expect(at).toEqual({ night: '2026-12-26T01:15', day: '2026-12-25T18:00', nbl: '2026-12-25T05:30' });
});
