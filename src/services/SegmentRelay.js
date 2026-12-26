'use strict';

/**
 * Homelab fork: downloads each live segment once and hands it to every viewer.
 *
 * Before this, every viewer opened their own connection to the source and all of
 * them shared 8 slots; a ninth request was refused, which a player shows as a
 * stall. Sources also refuse servers that open too many connections. Here only
 * downloads are limited, waiting downloads queue, and a dropped or refused
 * download is retried and continued without the player noticing.
 */
const http = require('http');
const https = require('https');
const { checkOutboundUrl, rejectBlockedUrl } = require('./OutboundUrlGuard');
const { createSegmentUncloakStream } = require('./SegmentUncloak');
const playbackLog = require('./PlaybackLog');

const MAX_DOWNLOADS = Math.max(4, parseInt(process.env.MAX_SEGMENT_DOWNLOADS || '16', 10) || 16);
const MAX_CACHE_BYTES = Math.max(64, parseInt(process.env.SEGMENT_CACHE_MB || '256', 10) || 256) * 1024 * 1024;
const MAX_SEGMENT_BYTES = 64 * 1024 * 1024;
const TTL_MS = 90000;
const QUIET_MS = 8000;       // no bytes for this long = dropped
const QUEUE_MS = 12000;
const ABANDON_MS = 1500;     // nobody is reading any more
const RETRY_DELAYS = [400, 1000, 2000];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36';
const options = { keepAlive: true, keepAliveMsecs: 30000, maxSockets: 100, maxFreeSockets: 20, timeout: 15000 };
const agents = { 'https:': new https.Agent(options), 'http:': new http.Agent(options) };

const segments = new Map();
const waiting = [];
let downloads = 0;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function takeSlot() {
  if (downloads < MAX_DOWNLOADS) { downloads += 1; return Promise.resolve(true); }
  return new Promise((resolve) => {
    const ticket = { resolve };
    ticket.timer = setTimeout(() => { waiting.splice(waiting.indexOf(ticket), 1); resolve(false); }, QUEUE_MS);
    waiting.push(ticket);
  });
}

function freeSlot() {
  const next = waiting.shift();
  if (!next) { downloads -= 1; return; }
  clearTimeout(next.timer);
  next.resolve(true);
}

function wake(segment) {
  const { listeners } = segment;
  segment.listeners = [];
  for (const listener of listeners) listener();
}

/** One request. Resolves when the body ended; bytes already held are skipped. */
function request(segment, url, redirectsLeft) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const headers = { 'User-Agent': segment.userAgent || UA, 'Accept': '*/*', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' };
    if (segment.referer) headers.Referer = segment.referer;
    if (segment.origin) headers.Origin = segment.origin;
    const upstream = (parsed.protocol === 'https:' ? https : http).get(url, { agent: agents[parsed.protocol], headers, timeout: QUIET_MS }, (response) => {
      const status = response.statusCode;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        response.resume();
        const next = new URL(response.headers.location, url).toString();
        (redirectsLeft > 0 ? checkOutboundUrl(next) : Promise.resolve({ ok: false, reason: 'too_many_redirects' }))
          .then((verdict) => (verdict.ok ? request(segment, next, redirectsLeft - 1) : Promise.reject(Object.assign(new Error('blocked'), { verdict }))))
          .then(resolve, reject);
        return;
      }
      if (status !== 200 && status !== 206) {
        response.resume();
        reject(Object.assign(new Error(`HTTP ${status}`), { status }));
        return;
      }
      const expected = Number(response.headers['content-length']) || 0;
      let received = 0;
      let skip = segment.size;
      const clean = createSegmentUncloakStream();
      let live = true;
      const fail = (error) => { live = false; clean.destroy(); reject(error); };
      clean.on('data', (chunk) => {
        if (!live) return;
        const part = skip >= chunk.length ? null : chunk.subarray(skip);
        skip = Math.max(0, skip - chunk.length);
        if (!part) return;
        segment.chunks.push(part);
        segment.size += part.length;
        if (segment.size > MAX_SEGMENT_BYTES) upstream.destroy(new Error('segment too large'));
        wake(segment);
      });
      clean.on('end', () => (expected && received < expected ? reject(new Error('source closed early')) : resolve()));
      clean.on('error', fail);
      response.on('data', (chunk) => { received += chunk.length; });
      response.on('error', fail);
      response.on('aborted', () => fail(new Error('source dropped the connection')));
      response.pipe(clean);
    });
    segment.cancel = () => upstream.destroy(new Error('abandoned'));
    upstream.on('timeout', () => upstream.destroy(new Error('source went quiet')));
    upstream.on('error', reject);
  });
}

async function download(segment) {
  const began = Date.now();
  if (!(await takeSlot())) {
    segment.error = Object.assign(new Error('too many downloads'), { status: 503 });
  } else {
    segment.queuedMs = Date.now() - began;
    try {
      const verdict = await checkOutboundUrl(segment.url);
      if (!verdict.ok) throw Object.assign(new Error('blocked'), { verdict });
      for (let attempt = 0; ; attempt++) {
        try {
          await request(segment, segment.url, 3);
          if (!segment.size) throw new Error('empty segment');
          break;
        } catch (error) {
          // A missing segment gets one more try: some CDNs list it a moment early.
          const limit = [401, 403, 404, 410].includes(error.status) ? 1 : RETRY_DELAYS.length;
          if (error.verdict || segment.abandoned || error.message === 'segment too large' || attempt >= limit) throw error;
          playbackLog.log('segment_retry', { source: playbackLog.host(segment.url), attempt: attempt + 1, reason: error.message, haveBytes: segment.size });
          await wait(RETRY_DELAYS[attempt]);
          if (segment.abandoned) throw error;
        }
      }
    } catch (error) {
      segment.error = error;
    } finally {
      freeSlot();
    }
  }
  segment.done = true;
  segment.ms = Date.now() - began;
  segment.cancel = null;
  if (segment.error) {
    if (!segment.abandoned) playbackLog.log('segment_fail', { source: playbackLog.host(segment.url), reason: segment.error.message, ms: segment.ms });
    drop(segment);
  } else if (segment.ms > 4000) {
    playbackLog.log('segment_slow', { source: playbackLog.host(segment.url), ms: segment.ms, queuedMs: segment.queuedMs, bytes: segment.size });
  }
  wake(segment);
  trim();
}

function drop(segment) {
  if (segments.get(segment.key) !== segment) return;
  segments.delete(segment.key);
}

function cached() {
  let bytes = 0;
  for (const segment of segments.values()) bytes += segment.size;
  return bytes;
}

function trim() {
  const now = Date.now();
  let bytes = cached();
  for (const segment of segments.values()) {
    if (segment.done && !segment.readers && (now - segment.usedAt > TTL_MS || bytes > MAX_CACHE_BYTES)) {
      bytes -= segment.size;
      drop(segment);
    }
  }
}
setInterval(trim, 15000).unref();

function open({ url, referer = '', origin = '', userAgent = '' }) {
  const key = JSON.stringify([url, referer, origin, userAgent]);
  let segment = segments.get(key);
  if (!segment) {
    segment = { key, url, referer, origin, userAgent, chunks: [], size: 0, done: false, error: null, readers: 0, listeners: [], usedAt: Date.now(), abandoned: false };
    segments.set(key, segment);
    segment.finished = download(segment);
  }
  segments.delete(key); // newest last, so trimming starts with the oldest
  segments.set(key, segment);
  segment.usedAt = Date.now();
  return segment;
}

function leave(segment) {
  segment.readers -= 1;
  segment.usedAt = Date.now();
  if (segment.readers || segment.done) return;
  setTimeout(() => {
    if (segment.readers || segment.done) return;
    segment.abandoned = true;
    if (segments.get(segment.key) === segment) segments.delete(segment.key);
    if (segment.cancel) segment.cancel();
  }, ABANDON_MS).unref();
}

/** Resolves true when the whole segment arrived. */
async function prefetch(target) {
  const segment = open(target);
  segment.readers += 1;
  await segment.finished;
  segment.readers -= 1;
  return !segment.error;
}

/** The whole segment as one buffer, or null. */
async function buffer(target) {
  const segment = open(target);
  segment.readers += 1;
  await segment.finished;
  segment.readers -= 1;
  return segment.error ? null : Buffer.concat(segment.chunks);
}

async function serve(req, res, target) {
  const began = Date.now();
  const segment = open(target);
  segment.readers += 1;
  let closed = false;
  let sent = 0;
  let whole = false;
  let resume = null;
  res.on('close', () => { closed = true; if (resume) resume(); });
  const change = () => new Promise((resolve) => { resume = resolve; segment.listeners.push(resolve); });
  const drained = () => new Promise((resolve) => { resume = resolve; res.once('drain', resolve); });
  try {
    while (!segment.chunks.length && !segment.done && !closed) await change();
    if (closed) return;
    if (!segment.chunks.length) {
      const { error } = segment;
      if (error && error.verdict) return void rejectBlockedUrl(res, error.verdict, 'HLSChunk');
      const status = error && error.status;
      if (status === 503) res.setHeader('Retry-After', '1');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'no-store');
      return void res.status(status >= 400 ? status : 502).type('text').send('Segment unavailable');
    }
    res.status(200);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'video/mp2t');
    if (segment.done && !segment.error) res.setHeader('Content-Length', segment.size);
    for (let index = 0; !closed;) {
      if (index < segment.chunks.length) {
        const chunk = segment.chunks[index++];
        sent += chunk.length;
        if (!res.write(chunk) && !closed) await drained();
      } else if (segment.done) break;
      else await change();
    }
    if (closed) return;
    // A truncated segment must not look complete, or the player skips silently.
    if (segment.error) res.destroy();
    else { whole = true; res.end(); }
  } finally {
    playbackLog.served(req, { bytes: sent, ms: Date.now() - began, ok: !segment.error, cut: closed && !whole, kind: 'segment' });
    leave(segment);
  }
}

module.exports = { serve, prefetch, buffer, stats: () => ({ downloads, waiting: waiting.length, segments: segments.size, cachedBytes: cached() }) };
