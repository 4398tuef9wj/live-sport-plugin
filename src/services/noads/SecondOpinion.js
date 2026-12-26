'use strict';

/**
 * Optional paid second opinion for moments the picture model is unsure about.
 *
 * Sends one small 2x2 picture of the last seconds to a decision model behind an
 * OpenAI-compatible /v1/decisions route (LiteLLM). Off without a URL and key.
 * Any failure means: keep the picture model's own vote.
 */
const { spawn } = require('child_process');

const SIDE = 224;
const PICTURE_BYTES = SIDE * SIDE * 3;
const TIMEOUT_MS = 4000;
const REST_MS = 60000;
const UNSURE = 3;              // votes between -3 and 3
const UNSURE_SHARE = 0.25;
const REUSE_S = 6;             // one answer covers this much video
const MAX_CALLS = Math.max(0, parseInt(process.env.NO_ADS_SECOND_MAX_CALLS || '1500', 10) || 0); // per game
let restUntil = 0;

const QUESTION = (sport) => 'The image is a 2x2 grid of four consecutive frames (about 8 seconds, left to right, top to bottom) '
  + `from the TV channel showing a live ${sport} game. Is the channel showing a commercial break here? `
  + 'Yes: paid advertisements, sports-betting or sponsor segments, trailers, promos for other shows, games or channels. '
  + 'No: anything from the event itself, such as play, replays, close-ups, coaches, crowd, arena or halftime shows, the national anthem, '
  + 'sideline reporters, commentators, and full-screen statistics or graphics about these teams.';

const enabled = () => Boolean(process.env.NO_ADS_SECOND_URL && process.env.NO_ADS_SECOND_KEY && process.env.NO_ADS_SECOND_MODEL) && Date.now() >= restUntil;

/** Are enough of these votes too close to call? */
function unsure(votes) {
  return votes.length > 0 && votes.filter((vote) => Math.abs(vote) < UNSURE).length / votes.length >= UNSURE_SHARE;
}

/** Four pictures, evenly spread over the list, as one JPEG. */
function grid(pictures) {
  const pick = [0, 1, 2, 3].map((i) => pictures[Math.round((i * (pictures.length - 1)) / 3)]);
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${SIDE}x${SIDE}`, '-i', 'pipe:0',
      '-vf', 'scale=448:252:flags=bicubic,tile=2x2', '-frames:v', '1', '-q:v', '4', '-f', 'mjpeg', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const out = [];
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && out.length) resolve(Buffer.concat(out));
      else reject(new Error(`grid exited ${code}`));
    });
    child.stdin.end(Buffer.concat(pick));
  });
}

/** @returns {Promise<number|null>} log odds: above 0 commercial, below 0 game; null when there is no answer */
async function ask(pictures, sport) {
  if (!pictures.length || !enabled()) return null;
  try {
    const image = await grid(pictures);
    const response = await fetch(process.env.NO_ADS_SECOND_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.NO_ADS_SECOND_KEY}` },
      body: JSON.stringify({
        model: process.env.NO_ADS_SECOND_MODEL,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Frames:' }, { type: 'input_image', image_url: `data:image/jpeg;base64,${image.toString('base64')}` }] }],
        questions: [{ type: 'predicate', name: 'ad', instructions: QUESTION(sport) }],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const chance = (await response.json()).answers?.[0]?.probability;
    if (typeof chance !== 'number' || !(chance >= 0 && chance <= 1)) throw new Error('no answer');
    const safe = Math.min(0.999, Math.max(0.001, chance));
    return Math.log(safe / (1 - safe));
  } catch (error) {
    restUntil = Date.now() + REST_MS;
    console.warn(`[noads] second opinion unavailable, using the picture model alone: ${error.message}`);
    return null;
  }
}

/** One game's use of the second opinion: remembers recent pictures and answers. */
class SecondOpinion {
  constructor(sport, deps = {}) {
    this.sport = sport;
    this.ask = deps.ask || ask;
    this.enabled = deps.enabled || enabled;
    this.recent = [];          // { time, picture } of the last seconds
    this.answer = null;        // { at, score }
    this.calls = 0;
  }

  reset() {
    this.recent = [];
    this.answer = null;
  }

  /**
   * Replaces the scores of `looks` when they are unsure.
   * @param looks [{ time, score }] of one source segment, `pictures` their raw pictures one after another
   */
  async review(looks, pictures) {
    looks.forEach((item, i) => this.recent.push({ time: item.time, picture: Buffer.from(pictures.subarray(i * PICTURE_BYTES, (i + 1) * PICTURE_BYTES)) }));
    const end = looks.length ? looks[looks.length - 1].time : 0;
    this.recent = this.recent.filter((item) => item.time > end - 8);
    const voted = looks.filter((item) => item.score !== null);
    if (!this.enabled() || !unsure(voted.map((item) => item.score))) return;
    if (!this.answer || end - this.answer.at >= REUSE_S) {
      if (this.calls >= MAX_CALLS) return;
      this.calls += 1;
      const score = await this.ask(this.recent.map((item) => item.picture), this.sport);
      this.answer = score === null ? null : { at: end, score };
    }
    if (this.answer) for (const item of voted) item.score = this.answer.score;
  }
}

module.exports = { SecondOpinion, unsure, enabled, UNSURE, REUSE_S };
