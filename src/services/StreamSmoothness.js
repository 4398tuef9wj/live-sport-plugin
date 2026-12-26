'use strict';

/**
 * Homelab fork: is a source's video smooth? A link can work and still look bad:
 * some restreams lose a few frames at every cut and repeat others to fill up.
 * Looks at one segment that was downloaded anyway. Needs ffmpeg; without it
 * every source counts as smooth.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const segmentRelay = require('./SegmentRelay');

const TTL_MS = 5 * 60 * 1000;
const MAX_JOBS = 2;
const results = new Map();  // source url -> { until, value } | { promise }
const queue = [];
let jobs = 0;

function run(command, args, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => { clearTimeout(timer); if (code === 0) resolve(out); else reject(new Error(`${command} exited ${code}`)); });
  });
}

async function slot(work) {
  if (jobs >= MAX_JOBS) await new Promise((resolve) => queue.push(resolve));
  jobs += 1;
  try { return await work(); } finally { jobs -= 1; const next = queue.shift(); if (next) next(); }
}

/** From frame times: { fps, longestMs, lost } where lost is the frames missing in gaps. */
function timing(times) {
  const sorted = [...times].sort((a, b) => a - b);
  const steps = sorted.slice(1).map((time, i) => time - sorted[i]);
  if (steps.length < 10) return null;
  const usual = [...steps].sort((a, b) => a - b)[steps.length >> 1];
  if (!(usual > 0)) return null;
  let lost = 0;
  for (const step of steps) if (step > usual * 2.2) lost += Math.round(step / usual) - 1;
  return { fps: Math.round(1 / usual), longestMs: Math.round(Math.max(...steps) * 1000), lost, frames: sorted.length };
}

async function measure(target, repeats) {
  const data = await segmentRelay.buffer(target);
  if (!data) return null;
  const file = path.join(os.tmpdir(), `smooth-${crypto.randomBytes(6).toString('hex')}.ts`);
  try {
    await fs.promises.writeFile(file, data);
    const json = JSON.parse(await run('ffprobe', ['-v', 'quiet', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time:stream=height', '-of', 'json', file]));
    const result = timing((json.packets || []).map((packet) => Number(packet.pts_time)).filter(Number.isFinite));
    if (!result) return null;
    result.height = (json.streams && json.streams[0] && json.streams[0].height) || 0;
    if (repeats) {
      const text = await run('ffmpeg', ['-hide_banner', '-nostats', '-threads', '1', '-i', file, '-an', '-vf', 'scale=320:-2,mpdecimate=hi=200:lo=100:frac=0.1', '-f', 'null', '-']);
      const kept = Number(([...text.matchAll(/frame=\s*(\d+)/g)].pop() || [])[1]);
      if (kept) result.fresh = Math.min(1, kept / result.frames);
    }
    return result;
  } finally {
    fs.rm(file, { force: true }, () => {});
  }
}

/** Measured once per source every few minutes. Null = could not tell. */
function check(source, target, { repeats = true, fresh = false } = {}) {
  const known = results.get(source);
  if (known && known.promise) return known.promise;
  if (known && !fresh && Date.now() < known.until) return Promise.resolve(known.value);
  const promise = slot(() => measure(target, repeats)).catch(() => null).then((value) => {
    results.set(source, { value, until: Date.now() + (value ? TTL_MS : 20000) });
    if (results.size > 300) results.delete(results.keys().next().value);
    return value;
  });
  results.set(source, { promise });
  return promise;
}

const losesFrames = (value) => Boolean(value && value.lost >= 2);

/** Smooth first, then resolution; the add-on's own order decides between equals. */
function order(items, valueOf) {
  const values = items.map(valueOf);
  const best = Math.max(0, ...values.map((value) => (value && value.fresh) || 0));
  const rank = (value) => {
    if (!value) return 1;
    if (losesFrames(value)) return 3;
    if (best >= 0.95 && value.fresh !== undefined && value.fresh < 0.7) return 2;
    return value.height >= 720 ? 0 : 1;
  };
  return items.map((item, index) => ({ item, index, rank: rank(values[index]), height: Math.min(1080, (values[index] && values[index].height) || 0) }))
    .sort((a, b) => a.rank - b.rank || b.height - a.height || a.index - b.index).map(({ item }) => item);
}

module.exports = { check, order, timing, losesFrames };
