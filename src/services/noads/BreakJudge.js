'use strict';

/**
 * Decides which parts of a broadcast are commercials.
 *
 * The scoreboard is in charge: while it is visible, the game is shown. The
 * picture model only speaks when the scoreboard is missing or not known yet.
 *
 *  - Scoreboard missing, model says "commercial" for RUN_S: covered from the first commercial.
 *  - Scoreboard missing, model says "game": shown, however long (injury, interview, wrong scoreboard).
 *  - Scoreboard missing for BREAK_S and no model: covered.
 *  - Scoreboard not known: the model alone decides, with the same RUN_S.
 *
 * A part's `ad` stays undefined while it is still open.
 */
const BREAK_S = 35;
const MAX_BREAK_S = 300;
const RUN_S = 14;              // longer than a sponsor clip during play
const RUN_VOTES = 5;
const RUN_SHARE = 0.75;
const BACK_S = 5;
const BACK_VOTES = 3;
const WAIT_S = BREAK_S - 5;    // a run must start within this; must stay below the hold

class BreakJudge {
  constructor({ onBreak = () => {}, onLost = () => {} } = {}) {
    this.onBreak = onBreak;    // (seconds) a break ended with the scoreboard back
    this.onLost = onLost;      // the scoreboard was missing too long to be believed
    this.reset();
  }

  /** Another source: nothing seen so far says anything about what follows. */
  reset() {
    for (const part of this.open || []) part.ad = Boolean(this.covering);
    this.open = [];
    this.openS = 0;
    this.covering = null;      // null | 'scoreboard' | 'model'
    this.missingS = 0;         // since the scoreboard was last visible
    this.coveredS = 0;
  }

  close(ad, count = this.open.length) {
    for (const part of this.open.splice(0, count)) { part.ad = ad; this.openS -= part.duration; }
  }

  /** @param part { duration, seen: true|false|null, vote: number|null } */
  push(part) {
    if (part.seen === true) {
      this.close(Boolean(this.covering));
      if (this.covering) this.onBreak(this.coveredS);
      part.ad = false;
      this.reset();
      return;
    }
    this.missingS += part.duration;
    this.open.push(part);
    this.openS += part.duration;
    if (this.covering) this.during(part);
    else this.before(part);
  }

  before(part) {
    const start = this.adRun();
    if (start >= 0) {
      this.close(false, start);
      this.cover(part.seen === false ? 'scoreboard' : 'model');
      return;
    }
    const voted = this.open.some((item) => item.vote !== null);
    if (part.seen === null && !voted) { this.close(false); return; }
    if (part.seen === false && !voted && this.openS >= BREAK_S && this.missingS < MAX_BREAK_S) { this.cover('scoreboard'); return; }
    if (!voted && this.missingS >= MAX_BREAK_S) {
      this.close(false);
      this.onLost();
    }
    while (this.openS > (voted ? WAIT_S : BREAK_S)) this.close(false, 1);
  }

  cover(by) {
    this.covering = by;
    this.coveredS = this.openS;
    this.close(true);
  }

  during(part) {
    this.coveredS += part.duration;
    if (this.covering === 'scoreboard' && this.coveredS < MAX_BREAK_S) { this.close(true); return; }
    if (part.vote === null) {
      // Too long for a break and no second opinion: show it, and learn the scoreboard again.
      if (this.covering === 'scoreboard') { this.close(false); this.covering = null; this.onLost(); }
      else if (this.openS >= BACK_S * 2) { this.close(false); this.covering = null; }
      return;
    }
    // Halftime, or no scoreboard yet: covered only for as long as it looks like commercials.
    let from = this.open.length;
    while (from > 0 && this.open[from - 1].vote !== null && this.open[from - 1].vote <= 0) from--;
    this.close(true, from);
    if (this.open.length >= BACK_VOTES && this.openS >= BACK_S) { this.close(false); this.covering = null; }
  }

  /** Index of the first part of a run of commercials that reaches the newest part, or -1. */
  adRun() {
    const { open } = this;
    if (!open.length || !(open[open.length - 1].vote > 0)) return -1;
    let ads = 0;
    let votes = 0;
    let seconds = 0;
    let best = -1;
    for (let i = open.length - 1; i >= 0; i--) {
      seconds += open[i].duration;
      if (open[i].vote === null) continue;
      votes += 1;
      if (open[i].vote > 0) ads += 1;
      if (open[i].vote > 0 && votes >= RUN_VOTES && seconds >= RUN_S && ads / votes >= RUN_SHARE) best = i;
    }
    return best;
  }
}

module.exports = { BreakJudge, BREAK_S, MAX_BREAK_S };
