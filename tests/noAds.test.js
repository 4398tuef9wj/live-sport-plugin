process.env.NO_ADS = 'on';
const fs = require('fs');
const { ScoreboardDetector, W, H } = require('../src/services/noads/ScoreboardDetector');
const { Session, parsePlaylist, supportsNoAds } = require('../src/services/noads/NoAdsService');
const { BreakJudge, BREAK_S, MAX_BREAK_S } = require('../src/services/noads/BreakJudge');
const { isOffGameChannel } = require('../src/services/BestStreamService');
const { elapsed } = require('../src/services/noads/TsParser');

// A moving scene of random blocks, with an optional fixed graphic on top.
let seed = 7;
const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
function frame(graphic) {
  const pixels = new Uint8Array(W * H).fill(90);
  for (let n = 0; n < 60; n++) {
    const x0 = (random() * W) | 0; const y0 = (random() * H) | 0; const shade = (random() * 255) | 0;
    for (let y = y0; y < Math.min(H, y0 + 24); y++) for (let x = x0; x < Math.min(W, x0 + 40); x++) pixels[y * W + x] = shade;
  }
  if (graphic) {
    for (let y = graphic.y; y < graphic.y + 14; y++) for (let x = graphic.x; x < graphic.x + graphic.w; x++) pixels[y * W + x] = ((x >> 2) + (y >> 2)) % 2 ? 235 : 20;
  }
  return pixels;
}
const board = { x: 170, y: 240, w: 180 };
const watermark = { x: 10, y: 8, w: 90 };
function both(a, b) { const p = frame(a); const q = frame(b); for (let y = b.y; y < b.y + 14; y++) for (let x = b.x; x < b.x + b.w; x++) p[y * W + x] = q[y * W + x]; return p; }

test('learns the scoreboard by itself, ignores a short absence, sees a break', () => {
  const detector = new ScoreboardDetector();
  let t = 0;
  for (; t < 40; t += 2) expect(detector.push(frame(board), t)).toBeNull();
  for (; t < 58; t += 2) detector.push(frame(null), t); // replay
  for (; t < 110; t += 2) detector.push(frame(board), t);
  expect(detector.ready).toBe(true);
  expect(detector.push(frame(board), t += 2)).toBe(true);
  for (let i = 0; i < 40; i++) expect(detector.push(frame(null), t += 2)).toBe(false);
  expect(detector.push(frame(board), t += 2)).toBe(true);
});

test('a remembered scoreboard is recognised quickly, and a different one never hides the game', () => {
  const first = new ScoreboardDetector();
  let t = 0;
  for (; !first.ready && t < 200; t += 2) first.push(frame(board), t);
  const known = first.templates;
  const again = new ScoreboardDetector(known);
  for (t = 0; t < 12; t += 2) again.push(frame(board), t);
  expect(again.ready).toBe(true);
  expect(again.push(frame(null), t)).toBe(false);
  const other = new ScoreboardDetector(known);
  for (t = 0; t < 60; t += 2) expect(other.push(frame({ x: 40, y: 20, w: 150 }), t)).toBeNull();
});

test('one long commercial with a fixed logo is not learned as a scoreboard', () => {
  const detector = new ScoreboardDetector();
  for (let t = 0; t < 60; t += 2) detector.push(frame({ x: 380, y: 240, w: 90 }), t);
  for (let t = 60; t < 180; t += 2) detector.push(frame(null), t);
  expect(detector.ready).toBe(false);
});

test('a permanent watermark is not taken for a second scoreboard', () => {
  const detector = new ScoreboardDetector();
  let t = 0;
  for (; t < 140; t += 2) detector.push(both(board, watermark), t);
  expect(detector.ready).toBe(true);
  const before = detector.templates.length;
  let results = [];
  for (; t < 380; t += 2) results.push(detector.push(frame(watermark), t));
  expect(detector.templates.length).toBe(before);
  expect(results.every((seen) => seen === false)).toBe(true);
});

const session = () => new Session('nuvio_sport_x', 'https://a.test', { snapshot: async () => null, fetch: async () => null });
const feeder = (judge) => (count, seen, vote = null) => Array.from({ length: count }, () => { const p = { duration: 2, seen, vote }; judge.push(p); return p; });
const all = (parts, value) => expect(parts.map((p) => p.ad)).toEqual(parts.map(() => value));

test('without the model: short gaps are shown, long gaps covered from their start, endless gaps shown', () => {
  const onLost = jest.fn(); const onBreak = jest.fn();
  const feed = feeder(new BreakJudge({ onLost, onBreak }));
  all(feed(3, true), false);
  const replay = feed(11, false);
  all(replay, undefined);
  feed(1, true);
  all(replay, false);
  const pod = feed(Math.ceil(BREAK_S / 2) + 20, false);
  all(pod, true);
  feed(1, true);
  expect(onBreak).toHaveBeenCalledTimes(1);
  all(feed(5, null), false);
  const endless = feed(MAX_BREAK_S / 2 + 5, false);
  expect(endless[0].ad).toBe(true);
  expect(endless[endless.length - 1].ad).toBe(false);
  expect(onLost).toHaveBeenCalled();
});

test('with the model: a break is covered from its first commercial, live moments before it stay', () => {
  const feed = feeder(new BreakJudge());
  feed(130, true, null);
  const arena = feed(4, false, -6);
  const ads = feed(13, false, 7);
  all(arena, false);
  const promo = feed(6, false, -3); // the network's own dunks inside the break
  all(feed(2, true), false);
  all(ads, true);
  all(promo, true);
});

test('live pictures behind a wrongly learned scoreboard come back (tonight: the anthem)', () => {
  const feed = feeder(new BreakJudge());
  feed(35, true); // a pregame graphic, on screen 70 s
  const ads = feed(15, false, 6);
  const anthem = [-3, -4, -3, 2, -1, -3, -5, -3, -2, -1, -3, -2, -3, -3, 4, -1, -2, -1, -2, -2].flatMap((vote) => feed(1, false, vote));
  feed(1, true);
  all(ads, true);
  all(anthem, false);
});

test('a proven scoreboard: promos inside a break stay covered, a long live stretch does not', () => {
  const judge = new BreakJudge(); const feed = feeder(judge);
  feed(150, true);
  feed(13, false, 6);
  const promo = feed(12, false, -3);
  feed(5, false, 6);
  const live = feed(30, false, -4);
  feed(1, true);
  all(promo, true);
  all(live, false);
});

test('with the model: play without a scoreboard is never hidden, however long', () => {
  const feed = feeder(new BreakJudge());
  feed(3, true);
  const injury = feed(120, false, -5);
  feed(1, true);
  all(injury, false);
  const flicker = [...feed(6, false, -5), ...feed(2, false, 4), ...feed(6, false, -5)];
  feed(1, true);
  all(flicker, false);
});

test('with the model: ads are covered before a scoreboard is known, and play brings the game back', () => {
  const feed = feeder(new BreakJudge());
  const ads = feed(20, null, 6);
  const game = feed(20, null, -6);
  all(ads, true);
  all(game.slice(0, 5), false); // the newest 30 s stay open
});

test('model alone: promo inside a break stays covered, sponsor clip in play stays visible, no answer shows the game', () => {
  const feed = feeder(new BreakJudge());
  const play = feed(30, null, -5);
  const clip = feed(8, null, 6); // also a 16 s full-screen statistic
  const more = feed(30, null, -5);
  const ads = feed(13, null, 6);
  const promo = feed(7, null, -3);
  const rest = feed(10, null, 6);
  const back = feed(20, null, -5);
  [play, clip, more, back.slice(0, 10)].forEach((parts) => all(parts, false));
  [ads, promo, rest].forEach((parts) => all(parts, true));
  feed(20, null, -5);
  feed(13, null, 6);
  const down = feed(10, null, null);
  all(down.slice(5), false);
});

test('halftime: after five minutes only what looks like commercials is covered', () => {
  const feed = feeder(new BreakJudge());
  feed(2, true);
  feed(MAX_BREAK_S / 2, false, 6);
  const studio = feed(30, false, -4);
  const more = feed(15, false, 6);
  feed(1, true);
  all(studio.slice(0, 20), false);
  all(more, true);
});

test('another source: the old scoreboard must be seen again before it counts', () => {
  const detector = new ScoreboardDetector();
  let t = 0;
  for (; !detector.ready && t < 200; t += 2) detector.push(frame(board), t);
  detector.sourceChanged();
  expect(detector.ready).toBe(false);
  expect(detector.push(frame({ x: 40, y: 20, w: 150 }), t += 2)).toBeNull();
  for (let i = 0; i < 5; i++) detector.push(frame(board), t += 2);
  expect(detector.ready).toBe(true);
});

test('playlist numbers and discontinuity count stay consistent as it slides', () => {
  const s = session();
  s.target = 6;
  s.nextEntry = 0;
  const add = (kind) => s.append({ kind, duration: 6, file: 'f', start: 0, end: null, discontinuity: false });
  for (let i = 0; i < 5; i++) add('game');
  for (let i = 0; i < 5; i++) add('cover');
  add('game');
  expect(s.playlist().match(/#EXT-X-DISCONTINUITY\n/g)).toHaveLength(2);
  for (let i = 0; i < 9; i++) add('game');
  const text = s.playlist();
  expect(text).toContain('#EXT-X-MEDIA-SEQUENCE:10\n');
  expect(text).toContain('#EXT-X-DISCONTINUITY-SEQUENCE:1\n');
  expect(text.trim().endsWith(`${s.id}/19.ts`)).toBe(true);
  expect(s.entry(3)).toMatchObject({ number: 3 });
});

test('encrypted and fragmented-MP4 streams are refused', () => {
  expect(parsePlaylist('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:4\n#EXTINF:4,\na.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:5,\nb.ts')).toMatchObject({ supported: true, segments: [{ sequence: 4 }, { sequence: 5, discontinuity: true, duration: 5 }] });
  expect(parsePlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:4,\na.ts').supported).toBe(false);
  expect(parsePlaylist('#EXTM3U\n#EXT-X-MAP:URI="i.mp4"\n#EXTINF:4,\na.m4s').supported).toBe(false);
});

test('clock differences survive the 33-bit wrap', () => {
  expect(elapsed(2 ** 33 - 90000, 90000)).toBeCloseTo(2);
  expect(elapsed(180000, 90000)).toBeCloseTo(-1);
});

test('row only for NFL and NBA; betting channels are recognised', () => {
  expect(supportsNoAds({ league: 'NFL' })).toBe(true);
  expect(supportsNoAds({ league: 'NBA' })).toBe(true);
  expect(supportsNoAds({ league: 'Formula 1' })).toBe(false);
  expect(isOffGameChannel({ title: '🏈 SportsBite | 🎬 06:00 | 📺 SPORTSGRID\n📺 Quality: HD' })).toBe(true);
  expect(isOffGameChannel({ title: '🏈 SportsBite | 📺 FanDuel Sports Network' })).toBe(false);
});

// Plays a source with little past video through the real publishing code, second by second.
async function simulate({ past, vote, seconds }) {
  let now = 1e12;
  const s = new Session('nuvio_sport_x', 'https://a.test', { snapshot: async () => null, fetch: async () => null, now: () => now });
  fs.mkdirSync(s.dir, { recursive: true });
  s.slate = async () => ({ file: 'cover', record: {} });
  const piece = (n) => {
    const p = { file: `f${n}`, record: {}, info: { tables: null }, format: {}, pts: 0, start: 0, end: 1, duration: 4, seen: vote(n) === null, vote: vote(n), discontinuity: false };
    s.parts.push(p); s.judge.push(p); s.clock += 4;
  };
  const list = Array.from({ length: past / 4 }, (_, i) => ({ sequence: i, duration: 4, url: 'x', discontinuity: false }));
  s.selectNew(list, 's');
  s.edge = past;
  for (let i = 0; i < past / 4; i++) piece(i);
  await s.publish();
  const total = () => s.sum; s.sum = 0;
  const seen = new Set();
  const timeline = [];
  const collect = () => { for (const e of s.entries) if (!seen.has(e.number)) { seen.add(e.number); s.sum += e.duration; timeline.push(e.kind); } };
  collect();
  const start = total(); let lowest = start;
  for (let t = 1; t <= seconds; t++) {
    now += 1000;
    if (t % 4 === 0) { s.edge = s.clock + 4; piece(past / 4 + t / 4 - 1); }
    await s.publish(); collect();
    lowest = Math.min(lowest, total() - t);
  }
  return { start, lowest, timeline, hold: s.holdS };
}

test('a source with 20 s of past video starts with the game at once and never runs dry', async () => {
  const result = await simulate({ past: 20, seconds: 240, vote: (n) => (n >= 20 && n < 45 ? 6 : null) });
  expect(result.start).toBeGreaterThanOrEqual(12);
  expect(result.timeline.slice(0, 3)).toEqual(['game', 'game', 'game']);
  expect(result.lowest).toBeGreaterThanOrEqual(4);
  expect(result.timeline).toContain('cover');
  expect(result.hold).toBeCloseTo(45); // full delay reached behind the first break
  expect(result.timeline[result.timeline.length - 1]).toBe('game');
});

test('a source with plenty of past video starts with the full delay', async () => {
  const result = await simulate({ past: 60, seconds: 60, vote: () => null });
  expect(result.hold).toBe(45);
  expect(result.lowest).toBeGreaterThanOrEqual(4);
});

describe('second opinion', () => {
  const { SecondOpinion, unsure } = require('../src/services/noads/SecondOpinion');
  const pictures = (n) => Buffer.alloc(n * 224 * 224 * 3);
  const looks = (from, scores) => scores.map((score, i) => ({ time: from + i * 2, score }));

  test('only unsure moments are asked, one answer covers the next seconds', async () => {
    const ask = jest.fn(async () => 4);
    const second = new SecondOpinion('NFL', { ask, enabled: () => true });
    const clear = looks(0, [-7, -6]); await second.review(clear, pictures(2));
    expect(ask).not.toHaveBeenCalled();
    const a = looks(4, [-1, 0.5]); await second.review(a, pictures(2));
    const b = looks(8, [-2, -1]); await second.review(b, pictures(2));
    expect(ask).toHaveBeenCalledTimes(1);
    expect([...a, ...b].every((item) => item.score === 4)).toBe(true);
    await second.review(looks(12, [-1, -1]), pictures(2));
    expect(ask).toHaveBeenCalledTimes(2);
  });

  test('no answer, or switched off: the picture model keeps its vote', async () => {
    const down = looks(0, [-1, 1]);
    await new SecondOpinion('NFL', { ask: async () => null, enabled: () => true }).review(down, pictures(2));
    expect(down.map((item) => item.score)).toEqual([-1, 1]);
    const ask = jest.fn();
    await new SecondOpinion('NFL', { ask, enabled: () => false }).review(looks(0, [0]), pictures(1));
    expect(ask).not.toHaveBeenCalled();
    expect(unsure([])).toBe(false);
  });
});
