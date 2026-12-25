'use strict';

/**
 * Splits "<matchId>[:<season|hub_n>:<episode>]". Match ids may contain colons
 * themselves (cdn_daddy:2026-12-25:teama-teamb), so only a trailing episode
 * suffix is removed. Cutting at the first colon left those games without streams.
 */
function parseEventId(rawId) {
  const raw = String(rawId || '');
  const suffix = raw.match(/^(.+?):(hub_[^:]+|\d{1,3}):(\d+)$/);
  if (!suffix) return { matchId: raw, episodeIndex: null, isHubEpisode: false };
  return { matchId: suffix[1], episodeIndex: parseInt(suffix[3], 10), isHubEpisode: suffix[2].startsWith('hub_') };
}

module.exports = { parseEventId };
