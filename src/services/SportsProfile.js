'use strict';

/**
 * Homelab fork: keeps only the major US leagues, NCAA and Formula 1, in English.
 * Applied to the match cache, so catalogs, search, replays and pre-warming all
 * see the slim list. Set SPORTS_PROFILE=us-f1 to enable; unset = upstream.
 */
const { canonicalLanguage, ENGLISH } = require('./LanguagePriorityService');

const enabled = () => process.env.SPORTS_PROFILE === 'us-f1';
const SPORTS = ['american_football', 'college', 'basketball', 'baseball', 'hockey', 'motorsport'];
const GENRES = ['American Football', 'Basketball', 'Baseball', 'Hockey', 'Motorsport'];

const TEAMS = {
  basketball: /\b(?:hawks|celtics|nets|hornets|bulls|cavaliers|mavericks|nuggets|pistons|warriors|rockets|pacers|clippers|lakers|grizzlies|heat|bucks|timberwolves|pelicans|knicks|thunder|magic|76ers|suns|trail blazers|kings|spurs|raptors|jazz|wizards)\b/gi,
  hockey: /\b(?:ducks|bruins|sabres|flames|hurricanes|blackhawks|avalanche|blue jackets|stars|red wings|oilers|panthers|kings|wild|canadiens|predators|devils|islanders|rangers|senators|flyers|penguins|sharks|kraken|blues|lightning|maple leafs|mammoth|canucks|golden knights|capitals|jets)\b/gi,
  baseball: /\b(?:diamondbacks|braves|orioles|red sox|cubs|white sox|reds|guardians|rockies|tigers|astros|royals|angels|dodgers|marlins|brewers|twins|mets|yankees|athletics|phillies|pirates|padres|giants|mariners|cardinals|rays|rangers|blue jays|nationals)\b/gi,
};
const LEAGUES = {
  basketball: /\b(?:W?NBA|NCAA\w*)\b/i,
  hockey: /\b(?:NHL|NCAA\w*)\b/i,
  baseball: /\b(?:MLB|NCAA\w*)\b/i,
};
const CHANNELS = new RegExp('^(?:' + [
  'ABC', 'NBC', 'CBS', 'FOX', 'TNT', 'TBS', 'Tru ?TV', 'USA(?: Network)?',
  'ESPN(?: ?2| ?News| ?U)?', '(?:ESPN )?SEC Network', 'ACC (?:Digital )?Network', 'Big Ten Network|BTN',
  'FOX Sports [12]', 'FS ?[12]', 'CBS Sports Network', 'NBC Sports.*', 'NBCSN',
  'NFL .*', 'MLB .*', 'NBA TV', 'NHL Network', 'MASN.*', 'MSG.*', 'NESN.*', 'YES(?: Network)?',
  'Marquee Sports.*', 'Monumental Sports.*', 'Altitude Sports.*', 'Chicago Sports Network.*',
  'Space City Home Network', 'SportsNet.*', 'Spectrum Sports.*', 'Bally Sports.*', 'FanDuel Sports.*',
  'ROOT Sports.*', 'TSN.*', 'Sky Sports F1',
].join('|') + ')$', 'i');

function isEnglishOrUnknown(source) {
  const language = canonicalLanguage(source && source.language);
  return !language || language === ENGLISH;
}

function isWantedEvent(match) {
  const title = String(match.title || '');
  const league = String(match.league || '');
  const text = `${league} ${title}`;
  switch (match.category) {
    case 'networks': return CHANNELS.test(title.trim());
    case 'american_football': return true;
    case 'college': return !/\bG[ -]League\b/i.test(text);
    case 'motorsport':
      return /\b(?:formula ?(?:1|one)|f1)\b/i.test(text) &&
        !/\b(?:academy|formula ?[2-4e]|f[2-4]|motogp|moto[23])\b/i.test(text);
    case 'basketball': case 'hockey': case 'baseball':
      if (/\bG[ -]League\b/i.test(text)) return false;
      if (LEAGUES[match.category].test(league)) return true;
      // Team names only decide when the provider gave no real league: overseas
      // clubs share nicknames (Sydney Kings, Illawarra Hawks).
      if (league && !/^(?:(?:ice )?hockey|basketball|baseball|USA|United States)$/i.test(league.trim())) return false;
      return new Set((title.match(TEAMS[match.category]) || []).map((name) => name.toLowerCase())).size >= 2;
    default: return false;
  }
}

function applyProfile(matches) {
  if (!enabled() || !Array.isArray(matches)) return matches;
  const kept = [];
  for (const match of matches) {
    if (!match || !isWantedEvent(match)) continue;
    const all = Array.isArray(match.sources) ? match.sources : [];
    const sources = all.filter(isEnglishOrUnknown);
    if (all.length && !sources.length) continue;
    kept.push(sources.length === all.length ? match : { ...match, sources });
  }
  return kept;
}

module.exports = { enabled, applyProfile, SPORTS, GENRES };
