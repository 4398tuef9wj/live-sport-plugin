'use strict';

/**
 * Homelab fork: a delayed copy of Best Stream with commercial breaks covered.
 *
 * One session per game downloads the chosen source, shows its keyframes to the
 * picture model, and publishes HOLD_S behind it, at playing speed. The delay is
 * what makes it accurate: when a part is published it is already known what
 * followed it. The older scoreboard detector is off unless NO_ADS_SCOREBOARD=on.
 *
 * Playback starts at once, with whatever delay the source's past video allows.
 * The rest of HOLD_S is made up behind the first cover screen, never by waiting.
 *
 * What counts as a break is decided in BreakJudge. It fails open: when unsure the
 * game is shown, and anything unsupported falls back to the plain Best Stream.
 */
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { bestSnapshot, localFetch } = require('../BestStreamService');
const { ScoreboardDetector, W, H } = require('./ScoreboardDetector');
const { BreakJudge, BREAK_S, MAX_BREAK_S } = require('./BreakJudge');
const vision = require('./VisionClient');
const { SecondOpinion } = require('./SecondOpinion');
const library = require('./ScoreboardLibrary');
const playbackLog = require('../PlaybackLog');
const ts = require('./TsParser');

const HOLD_S = BREAK_S + 10;    // the extra also evens out sources that deliver in bursts
const VOTE_STEP_S = 1.4;       // picture model: at most one picture per this many seconds
const COLOURS = 8;
const START_S = 12;            // published before playback starts
const WINDOW_S = 60;           // length of the published playlist
const KEEP_S = 120;            // files stay this long after leaving it
const MIN_PART_S = 1;
const POLL_MS = 2000;
const IDLE_MS = 45000;
const STALL_MS = 60000;
const READY_TIMEOUT_MS = 25000;
const FAILED_TTL_MS = 5 * 60 * 1000;
const SLOW_START_TTL_MS = 15000; // sources still being looked up, e.g. just after a restart
const MAX_SEGMENT_BYTES = 48 * 1024 * 1024;
const MAX_SESSIONS = Math.max(1, parseInt(process.env.NO_ADS_MAX_GAMES || '2', 10) || 2);
const ROOT = path.join(process.env.NO_ADS_DIR || os.tmpdir(), 'nuvio-no-ads');
const NO_ADS_PATH = '/api/manifest/noads/';
const sessions = new Map();    // eventId -> Session

const useScoreboard = () => process.env.NO_ADS_SCOREBOARD === 'on';

function enabled() {
  return process.env.NO_ADS === 'on';
}

// Joined by hand: the bundler rewrites path.join() with literal folders to its own output.
function assetPath(name) {
  const file = [process.env.NO_ADS_IMAGES || `${process.cwd()}/public/noads`, name].join('/');
  if (!fs.statSync(file).isFile()) throw new Error(`cover image missing: ${name}`);
  return file;
}

/** Resolves with stdout, or with [stdout, pipe:3] when `second` is set. */
function run(command, args, { second = false, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe', ...(second ? ['pipe'] : [])] });
    const out = [];
    const extra = [];
    if (second) child.stdio[3].on('data', (chunk) => extra.push(chunk));
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => { if (err.length < 500) err += chunk; });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(second ? [Buffer.concat(out), Buffer.concat(extra)] : Buffer.concat(out));
      else reject(new Error(`${command} exited ${code}: ${err.slice(0, 200)}`));
    });
  });
}

/**
 * "Be right back" bouncing around like the DVD idle screen, new colour on every
 * hit. Position depends only on the time into the break, so pieces join up. It
 * crosses in 7 s and falls in 5 s: a perfect corner every 35 s, the first at 30 s.
 */
function bounce({ width, height }, length, at) {
  const even = (value) => Math.round(value / 2) * 2;
  const w = even((width * 520) / 1920);
  const h = even((w * 190) / 520);
  const time = `(t+${(at + 5).toFixed(3)})`;
  const sweep = (seconds) => `abs(mod(${time}/${seconds}\\,2)-1)`;
  const hits = `mod(floor(${time}/7)+floor(${time}/5)\\,${COLOURS})`;
  const inputs = ['-f', 'lavfi', '-t', length, '-i', `color=black:s=${width}x${height}:r=30`];
  let filter = '';
  let below = '[0:v]';
  for (let i = 0; i < COLOURS; i++) {
    inputs.push('-i', assetPath(`bounce${i}.png`));
    filter += `[${i + 1}:v]scale=${w}:${h}[l${i}];${below}[l${i}]overlay=x='${width - w}*${sweep(7)}':y='${height - h}*${sweep(5)}':eval=frame:enable='eq(${hits}\\,${i})'[v${i}];`;
    below = `[v${i}]`;
  }
  return { inputs, filter: `${filter}${below}format=yuv420p[out]` };
}

function parsePlaylist(text) {
  const segments = [];
  let sequence = 0;
  let target = 0;
  let duration = 0;
  let discontinuity = false;
  let supported = true;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) sequence = parseInt(line.slice(22), 10) || 0;
    else if (line.startsWith('#EXT-X-TARGETDURATION:')) target = parseInt(line.slice(22), 10) || 0;
    else if (line.startsWith('#EXTINF:')) duration = parseFloat(line.slice(8)) || 0;
    else if (line === '#EXT-X-DISCONTINUITY') discontinuity = true;
    else if (/^#EXT-X-(MAP|BYTERANGE):/.test(line) || (line.startsWith('#EXT-X-KEY:') && !line.includes('METHOD=NONE'))) supported = false;
    else if (!line.startsWith('#')) {
      segments.push({ url: line, duration, discontinuity, sequence: sequence + segments.length });
      discontinuity = false;
    }
  }
  return { segments, target, supported };
}

class Session {
  constructor(eventId, requestBase, deps = {}) {
    this.eventId = eventId;
    this.requestBase = requestBase;
    this.snapshot = deps.snapshot || bestSnapshot;
    this.fetch = deps.fetch || localFetch;
    this.now = deps.now || Date.now;
    this.id = crypto.randomBytes(8).toString('hex');
    this.dir = path.join(ROOT, this.id);
    this.scoreboard = useScoreboard();
    this.detector = new ScoreboardDetector(library.load(), () => playbackLog.log('scoreboard_learned', { game: eventId, afterS: Math.round(this.clock) }));
    this.parts = [];       // analysed, not yet published
    this.judge = new BreakJudge({
      onBreak: (seconds) => {
        playbackLog.log('break_covered', { game: eventId, seconds: Math.round(seconds) });
        // It left for a break and came back: a real scoreboard, worth remembering.
        for (const template of this.detector.templates) library.add(template);
      },
      onLost: () => {
        playbackLog.log('break_too_long', { game: eventId });
        this.detector.reset();
        this.judge.visibleS = 0;
      },
    });
    this.second = new SecondOpinion(deps.sport || 'NFL or NBA');
    this.vote = null;      // last answer of the picture model: { at, score }
    this.holdS = HOLD_S;   // how far behind the source this session is
    this.breakS = 0;       // how far into its bounce the cover screen is
    this.entries = [];     // published
    this.files = [];       // { file, until } to remove
    this.nextEntry = Math.floor(Date.now() / 1000); // never lower than before a restart
    this.droppedDiscontinuities = 0;
    this.clock = 0;        // seconds of source received
    this.published = 0;    // seconds published
    this.target = 0;
    this.source = null;
    this.lastSequence = null;
    this.format = null;
    this.errors = 0;
    this.hiddenS = 0;
    this.usedAt = Date.now();
    this.progressAt = Date.now();
    this.stopped = false;
    this.failed = null;
  }

  start() {
    fs.mkdirSync(this.dir, { recursive: true });
    this.loop = this.work().catch((error) => this.fail(error.message));
    return this;
  }

  fail(reason, retryMs = FAILED_TTL_MS) {
    if (this.failed || this.stopped) return;
    this.retryMs = retryMs;
    this.failed = reason;
    this.failedAt = Date.now();
    playbackLog.log('no_ads_fallback', { game: this.eventId, reason });
    console.warn(`[noads] ${this.eventId}: falling back to the normal stream (${reason})`);
    this.cleanup();
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (!this.failed) console.log(`[noads] ${this.eventId}: stopped after ${Math.round(this.clock)} s, covered ${Math.round(this.hiddenS)} s, ${this.second.calls} second opinions`);
    this.cleanup();
  }

  cleanup() {
    fs.rm(this.dir, { recursive: true, force: true }, () => {});
  }

  get active() { return !this.stopped && !this.failed; }

  async work() {
    while (this.active) {
      const began = Date.now();
      if (began - this.usedAt > IDLE_MS) return this.stop();
      if (began - this.progressAt > STALL_MS) return this.fail('no new video');
      await this.poll();
      await new Promise((resolve) => setTimeout(resolve, Math.max(250, POLL_MS - (Date.now() - began))));
    }
    return undefined;
  }

  async poll() {
    const snapshot = await this.snapshot(this.eventId, this.requestBase).catch(() => null);
    if (!snapshot) return;
    let { text } = snapshot;
    let from = snapshot.url;
    if (text.includes('#EXT-X-STREAM-INF')) {
      if (/#EXT-X-MEDIA:.*TYPE=AUDIO.*URI=/.test(text)) return this.fail('separate audio track');
      const variants = [...text.matchAll(/#EXT-X-STREAM-INF:([^\n]*)\n\s*([^#\s]+)/g)]
        .map((m) => ({ rate: Number((m[1].match(/(?:^|,)BANDWIDTH=(\d+)/) || [])[1]) || 0, url: m[2] }))
        .sort((a, b) => b.rate - a.rate);
      if (!variants.length) return undefined;
      from = this.localUrl(variants[0].url, from);
      if (!from) return this.fail('video is not served through the add-on');
      const response = await this.fetch(from, this.requestBase).catch(() => null);
      if (!response || !response.ok) return undefined;
      text = await response.text();
    }
    const playlist = parsePlaylist(text);
    if (!playlist.supported) return this.fail('unsupported stream format');
    if (!playlist.segments.length) return undefined;
    this.target = Math.max(this.target, playlist.target);
    const list = this.selectNew(playlist.segments, snapshot.source);
    this.edge = this.clock + list.reduce((sum, item) => sum + item.duration, 0);
    // Two downloads ahead; analysis stays in order.
    const pending = [];
    const ahead = (index) => {
      if (index < list.length && !pending[index]) {
        pending[index] = this.download(list[index], from);
        pending[index].catch(() => {});
      }
    };
    for (let i = 0; i < list.length && this.active; i++) {
      ahead(i); ahead(i + 1); ahead(i + 2);
      try {
        await this.ingest(list[i], await pending[i]);
        this.errors = 0;
      } catch (error) {
        this.errors += 1;
        this.breakNext = true;
        if (this.errors >= 4) return this.fail(error.message);
      }
      await this.publish();
    }
    await this.publish();
    this.sweep();
    return undefined;
  }

  localUrl(uri, from) {
    const url = new URL(uri, from);
    return url.host === new URL(this.requestBase).host ? url.toString() : null;
  }

  selectNew(segments, source) {
    const newest = segments[segments.length - 1].sequence;
    const switched = this.source !== null && this.source !== source;
    const restarted = this.lastSequence !== null && newest < this.lastSequence - 5;
    let list;
    if (this.lastSequence === null) {
      // First look: enough past video to publish at once, without a long download.
      list = [];
      let seconds = 0;
      for (let i = segments.length - 1; i >= 0 && seconds < HOLD_S + START_S; i--) {
        list.unshift(segments[i]);
        seconds += segments[i].duration;
      }
      this.holdS = Math.max(0, Math.min(HOLD_S, seconds - START_S));
    } else if (switched || restarted) {
      list = segments.slice(-2);
      this.breakNext = true;
      this.format = null;
      // Another feed can carry another scoreboard. Without this the old one would
      // count as missing and the game would be hidden.
      this.detector.sourceChanged();
      this.judge.reset();
      this.judge.visibleS = 0;
      this.second.reset();
      this.vote = null;
    } else {
      list = segments.filter((item) => item.sequence > this.lastSequence);
      if (list.length && list[0].sequence > this.lastSequence + 1) this.breakNext = true;
    }
    this.source = source;
    if (list.length) this.lastSequence = newest;
    return list;
  }

  async download(segment, from) {
    const url = this.localUrl(segment.url, from);
    if (!url) throw new Error('video is not served through the add-on');
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await this.fetch(url, this.requestBase, 20000);
        if (!response.ok) throw new Error(`segment HTTP ${response.status}`);
        const data = Buffer.from(await response.arrayBuffer());
        if (data.length > MAX_SEGMENT_BYTES) throw new Error('segment too large');
        return data;
      } catch (error) {
        if (attempt >= 2 || !this.active) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }

  async ingest(segment, data) {
    const info = ts.parse(data);
    if (!info) throw new Error('not a plain MPEG-TS video');
    const file = path.join(this.dir, `s${segment.sequence}-${crypto.randomBytes(3).toString('hex')}.ts`);
    await fs.promises.writeFile(file, data);
    if (!this.format) this.format = await this.probe(file, info);
    const look = vision.enabled();
    const [frames, pictures] = await run('ffmpeg', ['-v', 'error', '-threads', '1', '-skip_frame', 'nokey', '-i', file, '-an',
      '-filter_complex', `[0:v]split[a][b];[a]scale=${W}:${H},format=gray[g];[b]scale=${vision.SIDE}:${vision.SIDE}:flags=bicubic,format=rgb24[c]`,
      '-map', '[g]', '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1',
      '-map', '[c]', '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:3'], { second: true });
    const total = Math.floor(frames.length / (W * H));
    const looks = [];
    for (let i = 0; i < total; i++) {
      const at = info.keyframes[i] ? ts.elapsed(info.pts, info.keyframes[i].pts) : (segment.duration * i) / total;
      const time = this.clock + Math.max(0, at);
      looks.push({ at, time, visible: this.scoreboard ? this.detector.push(frames.subarray(i * W * H, (i + 1) * W * H), time) : null, score: null });
    }
    if (look) {
      await this.ask(looks, pictures);
      // Not while starting: the viewer is waiting.
      if (this.playable) await this.second.review(looks, pictures);
    }

    // Cut points: keyframes at least MIN_PART_S apart. The first part starts with the segment.
    const cuts = [{ at: 0, offset: info.start, pts: info.pts, seen: null, votes: [] }];
    looks.forEach(({ at, visible, score }, i) => {
      const key = info.keyframes[i];
      let last = cuts[cuts.length - 1];
      if (total === info.keyframes.length && key && i > 0 && at - last.at >= MIN_PART_S && segment.duration - at >= MIN_PART_S / 2) {
        last = { at, offset: key.offset, pts: key.pts, seen: visible, votes: [] };
        cuts.push(last);
      } else if (visible !== null) last.seen = last.seen || visible;
      if (score !== null) last.votes.push(score);
    });
    this.files.push({ file, until: null });
    const record = this.files[this.files.length - 1];
    cuts.forEach((cut, i) => {
      const next = cuts[i + 1];
      const part = {
        file, record, info, format: this.format, pts: cut.pts,
        start: i === 0 ? 0 : cut.offset,
        end: next ? next.offset : data.length,
        duration: (next ? next.at : segment.duration) - cut.at,
        seen: cut.seen,
        vote: cut.votes.length ? cut.votes.reduce((sum, value) => sum + value, 0) / cut.votes.length : null,
        discontinuity: i === 0 && (segment.discontinuity || Boolean(this.breakNext)),
      };
      this.parts.push(part);
      this.judge.push(part);
    });
    this.breakNext = false;
    this.clock += segment.duration;
    this.progressAt = Date.now();
  }

  /** Ask the picture model about frames without a visible scoreboard. */
  async ask(looks, pictures) {
    const asked = [];
    let last = this.vote ? this.vote.at : -Infinity;
    looks.forEach((item, i) => {
      if (item.visible === true || item.time - last < VOTE_STEP_S) return;
      asked.push(i);
      last = item.time;
    });
    const scores = await vision.scores(asked.map((i) => pictures.subarray(i * vision.PICTURE_BYTES, (i + 1) * vision.PICTURE_BYTES)));
    if (asked.length && !scores) { this.vote = null; return; }
    asked.forEach((i, n) => { looks[i].score = scores[n]; });
    // Frames in between share the answer of the frame before them.
    for (const item of looks) {
      if (item.score !== null) this.vote = { at: item.time, score: item.score };
      else if (item.visible !== true && this.vote && item.time - this.vote.at < VOTE_STEP_S * 2) item.score = this.vote.score;
    }
  }

  async probe(file, info) {
    const json = JSON.parse(await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height,sample_rate,channels', '-of', 'json', file]));
    const video = json.streams.find((item) => item.codec_type === 'video' && item.width);
    const audio = json.streams.find((item) => item.codec_type === 'audio' && Number(item.sample_rate) > 0);
    if (!video) throw new Error('no video in the stream');
    return { width: video.width, height: video.height, rate: audio ? Number(audio.sample_rate) : 0, channels: audio && audio.channels === 1 ? 1 : 2, info };
  }

  /** One piece of cover screen, continuing the source's clock. `bounceAt`: seconds into the break. */
  async slate(format, pts, duration, bounceAt) {
    const file = path.join(this.dir, `c${crypto.randomBytes(6).toString('hex')}.ts`);
    const length = duration.toFixed(3);
    const sound = format.rate > 0;
    const { inputs, filter } = bounce(format, length, bounceAt);
    const soundInput = COLOURS + 1;
    await run('ffmpeg', ['-v', 'error', '-y', '-threads', '1', ...inputs,
      ...(sound ? ['-f', 'lavfi', '-t', length, '-i', `anullsrc=r=${format.rate}:cl=${format.channels === 1 ? 'mono' : 'stereo'}`] : []),
      '-filter_complex', filter, '-map', '[out]', ...(sound ? ['-map', `${soundInput}:a`] : []), '-t', length,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-bf', '0', '-g', '60', '-threads', '1',
      ...(sound ? ['-c:a', 'aac', '-b:a', '64k'] : []),
      '-muxdelay', '0', '-muxpreload', '0', '-output_ts_offset', (pts / ts.CLOCK).toFixed(6), '-f', 'mpegts', file]);
    this.files.push({ file, until: null });
    return { file, record: this.files[this.files.length - 1] };
  }

  /** Seconds of source that may be out by now: the source's clock, holdS late, at playing speed. */
  due() {
    const edge = Math.max(this.edge || 0, this.clock);
    if (!this.anchor) this.anchor = { at: this.now(), base: edge - this.holdS };
    const due = this.anchor.base + (this.now() - this.anchor.at) / 1000;
    if (edge - due <= this.holdS + 20) return due;
    this.anchor = { at: this.now(), base: edge - this.holdS - 10 };
    return this.anchor.base;
  }

  async publish() {
    while (this.parts.length && this.active) {
      const head = this.parts[0];
      if (this.published + head.duration > this.due() + 0.01) return;
      // Too little delay yet to know: never let the player run dry over it.
      for (const part of this.parts) {
        if (part.file !== head.file) break;
        if (part.ad === undefined) part.ad = Boolean(this.judge.covering);
      }
      // Join neighbouring parts of one source segment that share a verdict.
      let count = 1;
      while (count < this.parts.length && this.parts[count].file === head.file && this.parts[count].ad === head.ad) count++;
      const group = this.parts.splice(0, count);
      const duration = group.reduce((sum, part) => sum + part.duration, 0);
      const base = { duration, discontinuity: head.discontinuity };
      if (head.ad) {
        await this.cover(head, duration, base);
        this.hiddenS += duration;
        // Behind the cover the delay can grow without anybody missing a second.
        const extra = Math.min(HOLD_S - this.holdS, duration);
        if (extra >= 1) {
          await this.cover(head, extra, { duration: extra, discontinuity: true });
          this.holdS += extra;
          this.anchor.base -= extra;
        }
      } else {
        this.breakS = 0;
        this.append({ ...base, kind: 'game', file: head.file, record: head.record, start: head.start, end: group[count - 1].end, tables: head.start > 0 ? head.info.tables : null });
      }
      this.published += duration;
    }
  }

  async cover(head, duration, entry) {
    const { file, record } = await this.slate(head.format, head.pts, duration, this.breakS);
    this.breakS += duration;
    this.append({ ...entry, kind: 'cover', file, record, start: 0, end: null });
  }

  append(entry) {
    const previous = this.entries[this.entries.length - 1];
    if (previous && previous.kind !== entry.kind) entry.discontinuity = true;
    entry.number = this.nextEntry++;
    this.target = Math.max(this.target, Math.ceil(entry.duration));
    this.entries.push(entry);
    let total = this.entries.reduce((sum, item) => sum + item.duration, 0);
    while (this.entries.length > 4 && total - this.entries[0].duration >= WINDOW_S) {
      const old = this.entries.shift();
      total -= old.duration;
      if (old.discontinuity) this.droppedDiscontinuities += 1;
      this.recent = [...(this.recent || []), { ...old, until: Date.now() + KEEP_S * 1000 }];
    }
  }

  /** Remove files no published or waiting part needs any more. */
  sweep() {
    const now = Date.now();
    this.recent = (this.recent || []).filter((entry) => entry.until > now);
    const needed = new Set([...this.parts, ...this.entries, ...this.recent].map((item) => item.file));
    this.files = this.files.filter(({ file }) => {
      if (needed.has(file)) return true;
      fs.rm(file, { force: true }, () => {});
      return false;
    });
  }

  get playable() {
    return this.entries.length >= 2 && this.entries.reduce((sum, item) => sum + item.duration, 0) >= 8;
  }

  playlist() {
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${Math.max(1, this.target)}`,
      `#EXT-X-MEDIA-SEQUENCE:${this.entries[0].number}`, `#EXT-X-DISCONTINUITY-SEQUENCE:${this.droppedDiscontinuities}`];
    for (const entry of this.entries) {
      if (entry.discontinuity) lines.push('#EXT-X-DISCONTINUITY');
      lines.push(`#EXTINF:${entry.duration.toFixed(3)},`, `${this.id}/${entry.number}.ts`);
    }
    return lines.join('\n') + '\n';
  }

  entry(number) {
    return [...this.entries, ...(this.recent || [])].find((item) => item.number === number) || null;
  }
}

/** Playlist text, or null when the plain Best Stream should be served instead. */
async function noAdsPlaylist(eventId, requestBase) {
  let session = sessions.get(eventId);
  if (session && (session.stopped || (session.failed && Date.now() - session.failedAt > session.retryMs))) {
    sessions.delete(eventId);
    session = null;
  }
  if (!session) {
    for (const [key, other] of sessions) if (!other.active && other.stopped) sessions.delete(key);
    if ([...sessions.values()].filter((item) => item.active).length >= MAX_SESSIONS) return null;
    session = new Session(eventId, requestBase).start();
    sessions.set(eventId, session);
  }
  if (session.failed) return null;
  session.usedAt = Date.now();
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (session.active && !session.playable) {
    if (Date.now() > deadline) { session.fail('took too long to start', SLOW_START_TTL_MS); return null; }
    session.usedAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return session.active ? session.playlist() : null;
}

function noAdsEntry(sessionId, number) {
  for (const session of sessions.values()) {
    if (session.id === sessionId && session.active) {
      session.usedAt = Date.now();
      return session.entry(number);
    }
  }
  return null;
}

/** Only leagues whose broadcasts carry a permanent scoreboard and were tested. */
function supportsNoAds(match) {
  if (!enabled() || !match) return false;
  const league = String(match.league || '').trim().toUpperCase();
  return league === 'NFL' || league === 'NBA';
}

// Leftovers of an earlier run.
if (enabled()) fs.rmSync(ROOT, { recursive: true, force: true });

module.exports = { NO_ADS_PATH, HOLD_S, BREAK_S, MAX_BREAK_S, Session, noAdsPlaylist, noAdsEntry, parsePlaylist, supportsNoAds };
