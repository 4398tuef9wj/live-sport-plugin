'use strict';

/**
 * Homelab fork: picks the best WORKING direct stream for an event.
 * Candidates keep the add-on's own ranking (language, then quality score); each
 * is probed down to the first bytes of a real media segment, so expired links
 * and playlists whose segments are refused are both skipped.
 */
const { PORT } = require('../config');

const PROBE_TIMEOUT_MS = 9000;
const NEGATIVE_TTL_MS = 10000;
const PICK_IDLE_MS = 10 * 60 * 1000;
const MAX_FAILURES = 2;
const MAX_PICKS = 200;
const MAX_PROBES = 500;
const LIST_BUDGET_MS = 5000;
const FROZEN_MS = 30000;
const BEST_PATH = '/api/manifest/best/';
const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/132.0.0.0 Mobile Safari/537.36';

const picks = new Map(); // `${base}|${id}` -> { working, index, failures, usedAt, emptyUntil }
const inFlight = new Map();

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
    return value && value.length ? 'ok' : 'dead';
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
      return url ? Promise.race([checkStream(url, baseUrl), deadline]) : 'unchecked';
    }));
    return {
      kept: streams.filter((_, index) => states[index] !== 'dead' && !(requireProof && states[index] === 'unknown')),
      unsure: states.includes('unknown'),
    };
  } finally {
    clearTimeout(timer);
  }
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
  const candidates = (Array.isArray(payload.streams) ? payload.streams : [])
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

async function choose(key, eventId, requestBase, avoidUrl = null) {
  if (inFlight.has(key)) return inFlight.get(key);
  const job = (async () => {
    let working = [];
    try { ({ working } = await findWorkingStreams(eventId, requestBase, Boolean(avoidUrl))); } catch (_) {}
    const now = Date.now();
    prune(now);
    // A source that just failed or froze is only reused when nothing else works.
    const next = working.find((item) => item.url !== avoidUrl) || working[0];
    const pick = { url: next ? next.url : null, childUrl: null, tail: '', tailAt: now, failures: 0, usedAt: now, emptyUntil: now + NEGATIVE_TTL_MS };
    picks.set(key, pick);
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

/** True when a live playlist has not gained a segment for FROZEN_MS. */
function isFrozen(pick, text) {
  if (text.includes('#EXT-X-STREAM-INF') || text.includes('#EXT-X-ENDLIST')) return false;
  const sequence = (text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1] || '';
  const tail = `${sequence}|${uris(text).pop()}`;
  if (tail !== pick.tail) {
    pick.tail = tail;
    pick.tailAt = Date.now();
    return false;
  }
  return Date.now() - pick.tailAt > FROZEN_MS;
}

/**
 * Current playlist text of the best stream, or null when nothing works.
 * The choice is sticky, because live players re-request this every few seconds
 * and hopping between sources would break playback. It is only re-made after
 * repeated failures or when the feed freezes.
 */
async function bestPlaylist(eventId, requestBase) {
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
      return text;
    }
    pick.failures += 1;
    if (text || pick.failures >= MAX_FAILURES) pick = await choose(key, eventId, requestBase, pick.url);
  }
  return null;
}

module.exports = { BEST_PATH, bestPlaylist, dropDeadStreams, findWorkingStreams, normalizeCandidateUrl };
