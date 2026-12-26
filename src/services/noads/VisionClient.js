'use strict';

/** The small picture model in vision/, which tells commercials from the game. Optional: null when absent or slow. */
const SIDE = 224;
const PICTURE_BYTES = SIDE * SIDE * 3;
const TIMEOUT_MS = 4000;
const REST_MS = 30000;
let restUntil = 0;

const enabled = () => Boolean(process.env.NO_ADS_VISION_URL) && Date.now() >= restUntil;

/** @returns {Promise<number[]|null>} above 0 looks like a commercial, below 0 like the game */
async function scores(pictures) {
  if (!pictures.length || !enabled()) return null;
  try {
    const response = await fetch(`${process.env.NO_ADS_VISION_URL}/score`, { method: 'POST', body: Buffer.concat(pictures), signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json();
    return Array.isArray(body.scores) && body.scores.length === pictures.length ? body.scores : null;
  } catch (error) {
    restUntil = Date.now() + REST_MS;
    console.warn(`[noads] picture model unavailable, showing everything: ${error.message}`);
    return null;
  }
}

module.exports = { enabled, scores, SIDE, PICTURE_BYTES };
