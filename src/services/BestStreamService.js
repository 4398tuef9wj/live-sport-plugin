'use strict';

/**
 * Homelab fork: picks the best WORKING direct stream for an event.
 * Candidates keep the add-on's own ranking (language, then quality score); each
 * is probed down to the first bytes of a real media segment, so expired links
 * and playlists whose segments are refused are both skipped.
 */
const { PORT } = require('../config');
const playbackLog = require('./PlaybackLog');
const segmentRelay = require('./SegmentRelay');
const smoothness = require('./StreamSmoothness');

const PROBE_TIMEOUT_MS = 9000;
const NEGATIVE_TTL_MS = 10000;
const PICK_IDLE_MS = 10 * 60 * 1000;
const MAX_FAILURES = 2;
const MAX_PICKS = 200;
const MAX_PROBES = 500;
const LIST_BUDGET_MS = 5000;
const FROZEN_MIN_MS = 12000;     // or 2.5 segments, whichever is longer
const STALE_AFTER_MS = 2500;     // how long a player waits for a fresh playlist
const GIVE_UP_MS = 45000;
const REFRESH_MS = 1000;
const SMOOTH_BUDGET_MS = 3500;   // how long a first start may wait for the smoothness check
const SMOOTH_EVERY_MS = 30000;
const SMOOTH_REST_MS = 3 * 60 * 1000;
const SWITCH_SEGMENTS = 3;
const CUSHION_S = 12;            // held back, so sources that deliver in bursts play evenly
const MIN_PUBLISHED = 3;
const BEST_PATH = '/api/manifest/best/';
const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/132.0.0.0 Mobile Safari/537.36';

const picks = new Map(); // `${base}|${id}` -> { working, index, failures, usedAt, emptyUntil }
const inFlight = new Map();

// Betting and talk channels that sources list under a game they only talk about.
const OFF_GAME_CHANNEL = /\b(?:sports ?grid|vsin|fanduel tv|draftkings network)\b/i;

/** True for a row that names a channel which never carries the game itself. */
function isOffGameChannel(stream) {
  return OFF_GAME_CHANNEL.test(`${(stream && stream.title) || ''} ${(stream && stream.name) || ''}`);
}

function normalizeCandidateUrl(raw, requestBase) {
  try {
    const parsed = new URL(raw, requestBase);
    if (!/^\/api\/manifest(?:\.m3u8)?$/.test(parsed.pathname)) return null;
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    return parsed.toString();
  } catch (_) {
    return null;
  }
}

/** Fetch an add-on URL over loopback while keeping the public host for rewrites. */
function localFetch(url, requestBase, timeoutMs = PROBE_TIMEOUT_MS) {
  const target = new URL(url);
  const base = new URL(requestBase);
  return fetch(`http://127.0.0.1:${PORT}${target.pathname}${target.search}`, {
    headers: {
      'Accept': '*/*',
      'User-Agent': UA,
      'X-Forwarded-Host': base.host,
      'X-Forwarded-Proto': base.protocol.replace(':', ''),
      'X-No-Stale': '1',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function fetchPlaylist(url, requestBase) {
  const response = await localFetch(url, requestBase);
  const text = await response.text();
  if (!response.ok || !text.trimStart().startsWith('#EXTM3U')) return null;
  return text;
}

function uris(playlist) {
  return playlist.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
}

/** 'ok', 'dead' (definite refusal) or 'unknown' (slow, busy: not evidence). */
const newestSegment = new Map(); // source url -> newest segment url seen by probe()

async function probe(url, requestBase) {
  const verdict = (response) => ([429, 503].includes(response.status) ? 'unknown' : 'dead');
  const host = new URL(requestBase).host;
  try {
    let from = url;
    let text = '';
    for (let depth = 0; depth < 2; depth++) {
      const response = await localFetch(from, requestBase);
      text = await response.text();
      if (!response.ok) return verdict(response);
      if (!text.trimStart().startsWith('#EXTM3U')) return 'dead';
      if (!text.includes('#EXT-X-STREAM-INF')) break;
      const variant = uris(text)[0];
      if (!variant) return 'dead';
      from = new URL(variant, from).toString();
      // Only add-on URLs are fetched here; never follow an upstream host directly.
      if (new URL(from).host !== host) return 'ok';
    }
    const segment = uris(text).pop();
    if (!segment) return 'dead';
    const segmentUrl = new URL(segment, from);
    if (segmentUrl.host !== host) return 'ok';
    const response = await localFetch(segmentUrl.toString(), requestBase);
    if (!response.ok || !response.body) return verdict(response);
    const reader = response.body.getReader();
    const { value } = await reader.read();
    await reader.cancel().catch(() => {});
    if (!value || !value.length) return 'dead';
    newestSegment.set(url, segmentUrl.toString());
    if (newestSegment.size > MAX_PROBES) newestSegment.delete(newestSegment.keys().next().value);
    return 'ok';
  } catch (_) {
    return 'unknown';
  }
}

const probes = new Map(); // path+query -> { state, until } | { promise }

function checkStream(url, requestBase, fresh = false) {
  const parsed = new URL(url);
  const key = parsed.pathname + parsed.search;
  const now = Date.now();
  const cached = probes.get(key);
  if (cached && cached.promise) return cached.promise;
  if (cached && !fresh && now < cached.until) return Promise.resolve(cached.state);
  const promise = probe(url, requestBase).then((state) => {
    const ttl = state === 'ok' ? 60000 : state === 'dead' ? 20000 : 0;
    if (ttl) probes.set(key, { state, until: Date.now() + ttl });
    else probes.delete(key);
    if (probes.size > MAX_PROBES) {
      for (const [k, v] of probes) if (!v.promise && (Date.now() > v.until || probes.size > MAX_PROBES)) probes.delete(k);
    }
    return state;
  });
  probes.set(key, { promise });
  return promise;
}

/**
 * Removes rows proven dead. Rows not answered within the budget are kept, unless
 * requireProof is set (games that have not started, where most rows are dead).
 */
async function dropDeadStreams(streams, baseUrl, { budgetMs = LIST_BUDGET_MS, requireProof = false } = {}) {
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(resolve, budgetMs, 'unknown'); });
  try {
    const states = await Promise.all(streams.map((stream) => {
      const url = stream && stream.url && normalizeCandidateUrl(stream.url, baseUrl);
      if (!url) return 'unchecked';
      const state = checkStream(url, baseUrl);
      // Whoever opened this list is about to press play: have the answer ready.
      if (!requireProof && !isOffGameChannel(stream)) state.then((value) => value === 'ok' && smooth(url)).catch(() => {});
      return Promise.race([state, deadline]);
    }));
    return {
      kept: streams.filter((_, index) => states[index] !== 'dead' && !(requireProof && states[index] === 'unknown')),
      unsure: states.includes('unknown'),
    };
  } finally {
    clearTimeout(timer);
  }
}

function smooth(url) {
  const segment = newestSegment.get(url);
  const target = segment && relayTarget(segment, segment);
  return target && target.url ? smoothness.check(sourceKey(url), target) : Promise.resolve(null);
}

const sourceKey = (url) => { const parsed = new URL(url); return parsed.pathname + parsed.search; };

/** Smooth, sharp sources first. Unfinished checks count as unknown and are ready next time. */
async function smoothFirst(items, budgetMs = SMOOTH_BUDGET_MS) {
  if (items.length < 2) return items;
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, budgetMs, null); });
  const values = await Promise.all(items.map((item) => Promise.race([smooth(item.url), late])));
  clearTimeout(timer);
  return smoothness.order(items, (item) => values[items.indexOf(item)]);
}

/** Every working stream for an event, best first. Throws if the lookup fails. */
async function findWorkingStreams(eventId, requestBase, fresh = false) {
  const response = await fetch(`http://127.0.0.1:${PORT}/stream/tv/${encodeURIComponent(eventId)}.json`, {
    headers: { 'Accept': 'application/json', 'User-Agent': 'NuvioLiveSports-Play/1.0' },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error('stream lookup HTTP ' + response.status);
  const payload = await response.json();
  const base = new URL(requestBase);
  const isChannel = /_ch_/.test(eventId);
  const candidates = (Array.isArray(payload.streams) ? payload.streams : [])
    .filter((stream) => isChannel || !isOffGameChannel(stream))
    .map((stream) => {
      const url = stream && normalizeCandidateUrl(stream.url, requestBase);
      if (!url) return null;
      const publicUrl = new URL(url);
      publicUrl.protocol = base.protocol;
      publicUrl.host = base.host;
      return {
        name: String(stream.name || 'Direct Stream').replace(/^⚡\s*/, '').trim(),
        title: String(stream.title || '').split('\n').filter(Boolean).slice(0, 2).join(' · '),
        url: publicUrl.toString(),
      };
    })
    .filter(Boolean);
  const results = await Promise.all(candidates.map((item) => checkStream(item.url, requestBase, fresh)));
  return { total: candidates.length, working: candidates.filter((_, index) => results[index] === 'ok') };
}

function prune(now) {
  for (const [key, pick] of picks) {
    if (now - pick.usedAt > PICK_IDLE_MS || picks.size > MAX_PICKS) picks.delete(key);
  }
}

async function choose(key, eventId, requestBase, avoidUrl = null, reason = 'start') {
  if (inFlight.has(key)) return inFlight.get(key);
  const job = (async () => {
    let working = [];
    try { ({ working } = await findWorkingStreams(eventId, requestBase, Boolean(avoidUrl))); } catch (_) {}
    working = await smoothFirst(working).catch(() => working);
    const now = Date.now();
    prune(now);
    // A source that just failed or froze is only reused when nothing else works.
    const next = working.find((item) => item.url !== avoidUrl) || working[0];
    const pick = { url: next ? next.url : null, childUrl: null, tail: '', tailAt: now, failures: 0, usedAt: now, emptyUntil: now + NEGATIVE_TTL_MS };
    picks.set(key, pick);
    playbackLog.log(avoidUrl ? 'source_switch' : 'source_pick', { game: eventId, reason, from: avoidUrl ? playbackLog.host(avoidUrl) : undefined,
      to: next ? playbackLog.host(next.url) : null, label: next && next.title, smooth: next ? await smooth(next.url).then((v) => v && { height: v.height, fps: v.fps, lost: v.lost, fresh: v.fresh && Number(v.fresh.toFixed(2)) }).catch(() => null) : null, working: working.length, same: Boolean(next && next.url === avoidUrl) });
    return pick;
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, job);
  return job;
}

/**
 * Playlist text for a chosen source. A master with a single variant is served as
 * that variant, so an expired variant token or a frozen feed is seen here and
 * can be replaced; otherwise the player would poll the child on its own.
 */
async function readPick(pick, requestBase) {
  if (pick.childUrl) {
    const child = await fetchPlaylist(pick.childUrl, requestBase).catch(() => null);
    if (child && !child.includes('#EXT-X-STREAM-INF')) return child;
    pick.childUrl = null;
  }
  const text = await fetchPlaylist(pick.url, requestBase).catch(() => null);
  if (!text || !text.includes('#EXT-X-STREAM-INF') || text.includes('#EXT-X-MEDIA:')) return text;
  const variants = uris(text);
  if (variants.length !== 1) return text;
  const childUrl = new URL(variants[0], pick.url).toString();
  if (!normalizeCandidateUrl(childUrl, requestBase)) return text;
  const child = await fetchPlaylist(childUrl, requestBase).catch(() => null);
  if (child) pick.childUrl = childUrl;
  return child;
}

/** True when a live playlist has not gained a segment for two and a half segments. */
function isFrozen(pick, text) {
  if (text.includes('#EXT-X-STREAM-INF') || text.includes('#EXT-X-ENDLIST')) return false;
  const sequence = (text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1] || '';
  const tail = `${sequence}|${uris(text).pop()}`;
  if (tail !== pick.tail) {
    pick.tail = tail;
    pick.tailAt = Date.now();
    return false;
  }
  const target = Number((text.match(/#EXT-X-TARGETDURATION:(\d+)/) || [])[1]) || 0;
  return Date.now() - pick.tailAt > Math.max(FROZEN_MIN_MS, target * 2500);
}

/**
 * Current playlist of the best stream as { text, source, url }, or null when nothing works.
 * The choice is sticky, because live players re-request this every few seconds
 * and hopping between sources would break playback. It is only re-made after
 * repeated failures or when the feed freezes.
 */
async function bestSnapshot(eventId, requestBase) {
  const key = `${requestBase}|${eventId}`;
  let pick = picks.get(key);
  const now = Date.now();
  if (!pick || now - pick.usedAt > PICK_IDLE_MS || (!pick.url && now > pick.emptyUntil)) {
    pick = await choose(key, eventId, requestBase);
  }
  for (let attempt = 0; attempt < MAX_FAILURES + 1; attempt++) {
    if (!pick.url) return null;
    pick.usedAt = Date.now();
    const text = await readPick(pick, requestBase);
    if (text && !isFrozen(pick, text)) {
      pick.failures = 0;
      return { text, source: pick.url, url: pick.childUrl || pick.url };
    }
    pick.failures += 1;
    if (text || pick.failures >= MAX_FAILURES) pick = await choose(key, eventId, requestBase, pick.url, text ? 'frozen' : 'playlist failed');
  }
  return null;
}

/** Called when the chosen source lists video that cannot be downloaded. */
async function abandonSource(eventId, requestBase, source, reason = 'video failed') {
  const key = `${requestBase}|${eventId}`;
  const pick = picks.get(key);
  if (pick && pick.url === source) await choose(key, eventId, requestBase, source, reason);
}

function parseLive(text) {
  const segments = [];
  let sequence = 0;
  let target = 0;
  let tags = [];
  let key = '';
  let map = '';
  let discontinuity = false;
  let duration = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^#(?:EXTM3U|EXT-X-(?:VERSION|START|DISCONTINUITY-SEQUENCE|INDEPENDENT-SEGMENTS|PLAYLIST-TYPE|ALLOW-CACHE|SERVER-CONTROL|PART-INF|PART|PRELOAD-HINT|RENDITION-REPORT)\b)/.test(line)) continue;
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) sequence = parseInt(line.slice(22), 10) || 0;
    else if (line.startsWith('#EXT-X-TARGETDURATION:')) target = parseInt(line.slice(22), 10) || 0;
    else if (line.startsWith('#EXT-X-KEY:')) key = line;
    else if (line.startsWith('#EXT-X-MAP:')) map = line;
    else if (line === '#EXT-X-DISCONTINUITY') discontinuity = true;
    else if (line.startsWith('#')) {
      if (line.startsWith('#EXTINF:')) duration = parseFloat(line.slice(8)) || 0;
      tags.push(line);
    }
    else {
      segments.push({ upstream: sequence + segments.length, uri: line, duration, tags, key, map, discontinuity });
      tags = [];
      discontinuity = false;
    }
  }
  return { segments, target };
}

const relayTarget = (uri, from) => {
  try {
    const url = new URL(uri, from);
    if (!url.pathname.startsWith('/api/hlschunk')) return null;
    const get = (name) => url.searchParams.get(name) || undefined;
    return { url: get('url'), referer: get('referer'), origin: get('origin'), userAgent: get('hlsua') };
  } catch (_) { return null; }
};

/**
 * One continuous playlist per game. Its numbering is our own, so changing source
 * is a marked cut in the same stream instead of numbers that jump, which
 * players treat as a broken stream. While a source hiccups, the last playlist
 * is repeated. Many sources deliver in bursts (3 s pieces, then nothing for 8 s);
 * the newest CUSHION_S are held back and published at playing speed.
 */
class Timeline {
  constructor(eventId, requestBase) {
    this.eventId = eventId;
    this.requestBase = requestBase;
    this.entries = [];   // published
    this.pending = [];   // received, waiting for their turn
    this.receivedS = 0;
    this.publishedS = 0;
    this.anchor = null;  // { at, base }: base seconds were due at time at
    // Later than any number used before a restart of the add-on.
    this.next = Math.floor(Date.now() / 1000);
    this.dropped = 0;
    this.target = 0;
    this.source = null;
    this.last = null;
    this.raw = null;
    this.checkedAt = 0;
    this.usedAt = Date.now();
    this.progressAt = Date.now();
    this.badSegments = 0;
    this.smoothAt = Date.now();
    this.choppy = 0;
  }

  refresh() {
    if (!this.refreshing) {
      this.refreshing = this.update().catch(() => {}).finally(() => { this.refreshing = null; this.checkedAt = Date.now(); });
    }
    return this.refreshing;
  }

  async update() {
    const snapshot = await bestSnapshot(this.eventId, this.requestBase);
    if (!snapshot) return;
    let { text, url } = snapshot;
    if (text.includes('#EXT-X-STREAM-INF')) {
      const variants = [...text.matchAll(/#EXT-X-STREAM-INF:([^\n]*)\n\s*([^#\s]+)/g)]
        .map((match) => ({ rate: Number((match[1].match(/(?:^|,)BANDWIDTH=(\d+)/) || [])[1]) || 0, uri: match[2] }))
        .sort((a, b) => b.rate - a.rate);
      const child = variants.length && new URL(variants[0].uri, url).toString();
      if (/#EXT-X-MEDIA:.*URI=/.test(text) || !child || !normalizeCandidateUrl(child, this.requestBase)) { this.raw = text; this.progressAt = Date.now(); return; }
      url = child;
      text = await fetchPlaylist(child, this.requestBase).catch(() => null);
      if (!text) return;
    }
    this.raw = null;
    this.add(parseLive(text), snapshot.source, url);
  }

  add({ segments, target }, source, from) {
    if (!segments.length) return;
    const newest = segments[segments.length - 1].upstream;
    const switched = this.source !== null && this.source !== source;
    const restarted = this.last !== null && newest < this.last - 3;
    let fresh = segments;
    if (switched || restarted) {
      // Enough to cover the time the old source was silent, at least a few pieces.
      const silentS = (Date.now() - this.progressAt) / 1000;
      let from = segments.length;
      for (let seconds = 0; from > 0 && (segments.length - from < SWITCH_SEGMENTS || seconds < Math.min(silentS, 40)); ) seconds += segments[--from].duration;
      fresh = segments.slice(from).map((item, index) => (index ? item : { ...item, discontinuity: true }));
    }
    else if (this.last !== null) {
      fresh = segments.filter((item) => item.upstream > this.last);
      if (fresh.length && fresh[0].upstream > this.last + 1) fresh[0] = { ...fresh[0], discontinuity: true };
    }
    this.source = source;
    this.target = Math.max(this.target, target);
    if (!fresh.length) return;
    this.last = newest;
    this.progressAt = Date.now();
    for (const item of fresh) {
      this.pending.push({ ...item, uri: new URL(item.uri, from).toString(), number: this.next++ });
      this.receivedS += item.duration;
    }
    this.keep = Math.max(6, segments.length);
    this.release();
    this.warm(source);
  }

  publishNext() {
    const entry = this.pending.shift();
    this.publishedS += entry.duration;
    this.entries.push(entry);
  }

  /** Publish what is due by now. */
  release() {
    const now = Date.now();
    const cushion = Math.min(20, Math.max(CUSHION_S, this.target * 2));
    if (!this.anchor) {
      // Playback starts from what is published here, so the clock starts here too.
      // A source that keeps little past video gets a smaller cushion, not a pause.
      while (this.pending.length && (this.entries.length < MIN_PUBLISHED || this.publishedS + this.pending[0].duration <= this.receivedS - cushion)) this.publishNext();
      this.anchor = { at: now, base: this.publishedS };
    }
    // Never drift further behind than the source's own unevenness needs.
    const due = () => this.anchor.base + (now - this.anchor.at) / 1000;
    if (this.receivedS - due() > cushion * 2) this.anchor = { at: now, base: this.receivedS - cushion * 1.5 };
    while (this.pending.length && (this.publishedS + this.pending[0].duration <= due() + 0.05 || this.entries.length < MIN_PUBLISHED)) this.publishNext();
    while (this.entries.length > this.keep) if (this.entries.shift().discontinuity) this.dropped += 1;
  }

  /** Download the newest segment before players ask, and leave a source whose video fails. */
  warm(source) {
    const newest = this.pending[this.pending.length - 1] || this.entries[this.entries.length - 1];
    const wanted = relayTarget(newest.uri, this.requestBase);
    if (!wanted || !wanted.url) return;
    segmentRelay.prefetch(wanted).then((ok) => {
      this.badSegments = ok ? 0 : this.badSegments + 1;
      if (ok) this.watchSmoothness(source, wanted);
      if (this.badSegments < 2 || this.source !== source) return undefined;
      this.badSegments = 0;
      return abandonSource(this.eventId, this.requestBase, source);
    }).catch(() => {});
  }

  /** A source can turn choppy during a game. Two bad looks in a row: move, but not again for a while. */
  watchSmoothness(source, target) {
    const now = Date.now();
    if (now - this.smoothAt < SMOOTH_EVERY_MS) return;
    this.smoothAt = now;
    smoothness.check(sourceKey(source), target, { repeats: false, fresh: true }).then((value) => {
      this.choppy = smoothness.losesFrames(value) ? this.choppy + 1 : 0;
      if (this.choppy < 2 || this.source !== source || now < (this.restUntil || 0)) return undefined;
      this.choppy = 0;
      this.restUntil = now + SMOOTH_REST_MS;
      playbackLog.log('source_choppy', { game: this.eventId, source: playbackLog.host(target.url), lost: value.lost, longestMs: value.longestMs });
      return abandonSource(this.eventId, this.requestBase, source, 'choppy');
    }).catch(() => {});
  }

  render() {
    if (this.raw) return this.raw;
    if (!this.entries.length || Date.now() - this.progressAt > GIVE_UP_MS) return null;
    this.release();
    const lines = ['#EXTM3U', '#EXT-X-VERSION:6', `#EXT-X-TARGETDURATION:${this.target || 10}`, `#EXT-X-MEDIA-SEQUENCE:${this.entries[0].number}`, `#EXT-X-DISCONTINUITY-SEQUENCE:${this.dropped}`];
    let key = '';
    let map = '';
    for (const entry of this.entries) {
      if (entry.discontinuity) lines.push('#EXT-X-DISCONTINUITY');
      if (entry.key !== key) { lines.push(entry.key || '#EXT-X-KEY:METHOD=NONE'); key = entry.key; }
      if (entry.map !== map && entry.map) { lines.push(entry.map); map = entry.map; }
      lines.push(...entry.tags, entry.uri);
    }
    return lines.join('\n') + '\n';
  }
}

const timelines = new Map();

/** Playlist text for players, or null when nothing works. */
async function bestPlaylist(eventId, requestBase) {
  const key = `${requestBase}|${eventId}`;
  const now = Date.now();
  for (const [other, item] of timelines) if (now - item.usedAt > PICK_IDLE_MS || timelines.size > MAX_PICKS) timelines.delete(other);
  let timeline = timelines.get(key);
  if (!timeline) timelines.set(key, timeline = new Timeline(eventId, requestBase));
  timeline.usedAt = now;
  if (now - timeline.checkedAt < REFRESH_MS && timeline.entries.length) return timeline.render();
  const update = timeline.refresh();
  if (timeline.entries.length && now - timeline.progressAt < GIVE_UP_MS) {
    let timer;
    await Promise.race([update, new Promise((resolve) => { timer = setTimeout(resolve, STALE_AFTER_MS); })]);
    clearTimeout(timer);
  } else await update;
  return timeline.render();
}

module.exports = { BEST_PATH, bestPlaylist, bestSnapshot, Timeline, parseLive, localFetch, dropDeadStreams, findWorkingStreams, isOffGameChannel, normalizeCandidateUrl };
