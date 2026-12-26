'use strict';

/**
 * Homelab fork: playback events as JSON lines, one file per day, kept 7 days.
 * Off unless PLAYBACK_LOG_DIR is set. Never holds a stream link, token or
 * viewer address: sources are host names, viewers a hash that changes daily.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const KEEP_DAYS = 7;
const MAX_BYTES = 20 * 1024 * 1024;
const SUMMARY_MS = 60000;
const salt = crypto.randomBytes(16);
const viewers = new Map();
let file = null;
let size = 0;
let queue = [];
let timer = null;

const dir = () => process.env.PLAYBACK_LOG_DIR || '';

function host(url) {
  try {
    const parsed = new URL(url);
    const inner = parsed.searchParams.get('url');
    return inner ? new URL(inner).host : parsed.host;
  } catch (_) { return undefined; }
}

function flush() {
  timer = null;
  const lines = queue.join('');
  queue = [];
  if (!lines) return;
  const name = path.join(dir(), `playback-${new Date().toISOString().slice(0, 10)}.jsonl`);
  try {
    if (name !== file) {
      fs.mkdirSync(dir(), { recursive: true });
      file = name;
      size = fs.existsSync(name) ? fs.statSync(name).size : 0;
      const old = fs.readdirSync(dir()).filter((entry) => /^playback-\d{4}-\d\d-\d\d\.jsonl$/.test(entry)).sort().slice(0, -KEEP_DAYS);
      for (const entry of old) fs.rmSync(path.join(dir(), entry), { force: true });
    }
    if (size > MAX_BYTES) return;
    size += lines.length;
    fs.appendFile(name, lines, () => {});
  } catch (_) {}
}

function log(event, data = {}) {
  if (!dir()) return;
  queue.push(JSON.stringify({ t: new Date().toISOString(), event, ...data }) + '\n');
  if (!timer) { timer = setTimeout(flush, 1000); timer.unref(); }
}

function viewerId(req) {
  const address = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '';
  return crypto.createHash('sha256').update(salt).update(new Date().toISOString().slice(0, 10)).update(String(address)).update(String(req.headers['user-agent'] || '')).digest('hex').slice(0, 10);
}

/** Per-viewer totals, written once a minute instead of once a segment. */
function served(req, { bytes = 0, ms = 0, ok = true, cut = false, kind }) {
  if (!dir() || req.headers['x-no-stale']) return; // the add-on's own checks
  const id = viewerId(req);
  let entry = viewers.get(id);
  if (!entry) {
    entry = { since: Date.now(), app: String(req.headers['user-agent'] || '').slice(0, 60), playlists: 0, segments: 0, failed: 0, cut: 0, bytes: 0, ms: 0, slowestMs: 0 };
    viewers.set(id, entry);
  }
  if (kind === 'playlist') entry.playlists += 1;
  else { entry.segments += 1; entry.bytes += bytes; entry.ms += ms; entry.slowestMs = Math.max(entry.slowestMs, ms); }
  if (!ok) entry.failed += 1;
  if (cut) entry.cut += 1; // the viewer's side closed first
}

const summary = setInterval(() => {
  for (const [viewer, entry] of viewers) {
    viewers.delete(viewer);
    log('viewer_minute', { viewer, app: entry.app, playlists: entry.playlists, segments: entry.segments, failed: entry.failed, cut: entry.cut,
      mbps: entry.ms ? Number(((entry.bytes * 8) / entry.ms / 1000).toFixed(1)) : 0, slowestMs: entry.slowestMs });
  }
}, SUMMARY_MS);
summary.unref();

module.exports = { log, served, host };
