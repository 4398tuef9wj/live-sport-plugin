'use strict';

/** Minimal MPEG-TS reading: keyframe positions, timing, and cutting at them. */
const PACKET = 188;
const CLOCK = 90000;
const WRAP = 2 ** 33;

function syncOffset(buffer) {
  const limit = Math.min(buffer.length - PACKET * 2, 64 * 1024);
  for (let i = 0; i < limit; i++) {
    if (buffer[i] === 0x47 && buffer[i + PACKET] === 0x47 && buffer[i + PACKET * 2] === 0x47) return i;
  }
  return -1;
}

function readPts(buffer, at) {
  return ((buffer[at] >> 1) & 7) * 2 ** 30 + (buffer[at + 1] << 22) + ((buffer[at + 2] >> 1) << 15) + (buffer[at + 3] << 7) + (buffer[at + 4] >> 1);
}

function hasKeyframe(buffer, from, to) {
  for (let i = from; i + 3 < to; i++) {
    if (buffer[i] === 0 && buffer[i + 1] === 0 && buffer[i + 2] === 1) {
      const type = buffer[i + 3] & 31;
      if (type === 5 || type === 7) return true;
      if (type === 1) return false;
    }
  }
  return false;
}

/**
 * @returns {null | {start:number, tables:Buffer, pts:number, videoPid:number, audioPid:number, keyframes:{offset:number,pts:number}[]}}
 */
function parse(buffer) {
  const start = syncOffset(buffer);
  if (start < 0) return null;
  let pmtPid = -1;
  let videoPid = -1;
  let audioPid = -1;
  let pat = null;
  let pmt = null;
  const keyframes = [];
  let pts = null;
  for (let at = start; at + PACKET <= buffer.length; at += PACKET) {
    if (buffer[at] !== 0x47) return null;
    const pid = ((buffer[at + 1] & 31) << 8) | buffer[at + 2];
    if (!(buffer[at + 1] & 0x40)) continue;
    const field = (buffer[at + 3] >> 4) & 3;
    if (!(field & 1)) continue;
    let body = at + 4 + (field & 2 ? 1 + buffer[at + 4] : 0);
    const end = at + PACKET;
    if (body >= end) continue;
    if (pid === 0 && !pat) {
      body += 1 + buffer[body];
      if (body + 12 > end) continue;
      pmtPid = ((buffer[body + 10] & 31) << 8) | buffer[body + 11];
      pat = buffer.subarray(at, end);
    } else if (pid === pmtPid && !pmt) {
      body += 1 + buffer[body];
      const length = ((buffer[body + 1] & 15) << 8) | buffer[body + 2];
      const stop = Math.min(body + 3 + length - 4, end - 4);
      let i = body + 12 + (((buffer[body + 10] & 15) << 8) | buffer[body + 11]);
      for (; i < stop; i += 5 + (((buffer[i + 3] & 15) << 8) | buffer[i + 4])) {
        const es = ((buffer[i + 1] & 31) << 8) | buffer[i + 2];
        if (buffer[i] === 0x1b && videoPid < 0) videoPid = es;
        if ((buffer[i] === 0x0f || buffer[i] === 0x11) && audioPid < 0) audioPid = es;
      }
      pmt = buffer.subarray(at, end);
    } else if (pid === videoPid && body + 14 < end && buffer[body + 2] === 1 && (buffer[body + 7] & 0x80)) {
      const stamp = readPts(buffer, body + 9);
      if (pts === null) pts = stamp;
      const random = field & 2 && buffer[at + 4] > 0 && buffer[at + 5] & 0x40;
      if (random || hasKeyframe(buffer, body + 9 + buffer[body + 8], end)) keyframes.push({ offset: at, pts: stamp });
    }
  }
  if (!pat || !pmt || videoPid < 0 || pts === null) return null;
  return { start, tables: Buffer.concat([pat, pmt]), pts, videoPid, audioPid, keyframes };
}

/** Seconds from a to b on the wrapping 33-bit clock; negative when b is earlier. */
function elapsed(a, b) {
  const ticks = (((b - a) % WRAP) + WRAP) % WRAP;
  return (ticks > WRAP / 2 ? ticks - WRAP : ticks) / CLOCK;
}

module.exports = { parse, elapsed, CLOCK, WRAP };
