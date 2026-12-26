'use strict';

/**
 * Decides which parts of a broadcast are commercials.
 *
 * Normally the picture model alone decides (every part has seen: null):
 *  - "commercial" for RUN_S: covered from the first commercial.
 *  - "game" for CLIP_BACK while covered: shown again from the start of that stretch.
 *    Shorter stretches are the network's own promos between commercials and stay covered.
 *  - No answer from the model: shown.
 *
 * With NO_ADS_SCOREBOARD=on the scoreboard is in charge while it is visible, and:
 *  - Missing, model says "game": shown, however long (injury, interview, wrong scoreboard).
 *  - Missing for BREAK_S and no model: covered.
 *  - Covered, but the model keeps seeing the game: shown again. Quickly while the scoreboard is
 *    new (before kickoff any fixed graphic can be taken for one), slower once it has proven itself.
 *
 * A part's `ad` stays undefined while it is still open.
 */
const BREAK_S = 35;
const MAX_BREAK_S = 300;
const RUN_S = 22;              // longer than a sponsor clip or a full-screen statistic (16 s) during play
const RUN_VOTES = 6;
const RUN_SHARE = 0.75;
const PROVEN_S = 240;          // on screen this long in total = really the scoreboard
const NEW_BACK = { seconds: 12, votes: 4, share: 0.8 };
const PROVEN_BACK = { seconds: 30, votes: 8, share: 0.8 };
const CLIP_BACK = { seconds: 20, votes: 5, share: 0.8 };
const SILENT_S = 10;           // no answer from the model for this long: stop covering
const WAIT_S = BREAK_S - 5;    // a run must start within this; must stay below the hold

class BreakJudge {
  constructor({ onBreak = () => {}, onLost = () => {} } = {}) {
    this.onBreak = onBreak;    // (seconds) a break ended with the scoreboard back
    this.onLost = onLost;      // the scoreboard was missing too long to be believed
    this.visibleS = 0;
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
      this.visibleS += part.duration;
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
    const scoreboard = this.covering === 'scoreboard' && this.coveredS < MAX_BREAK_S;
    if (part.vote === null) {
      if (scoreboard) { this.close(true); return; }
      // Too long for a break and no second opinion: show it, and learn the scoreboard again.
      if (this.covering === 'scoreboard') { this.close(false); this.covering = null; this.onLost(); return; }
      let from = this.open.length;
      let silent = 0;
      while (from > 0 && this.open[from - 1].vote === null) silent += this.open[--from].duration;
      if (silent >= SILENT_S) this.uncover(from);
      return;
    }
    let need = CLIP_BACK;
    if (scoreboard) need = this.visibleS >= PROVEN_S ? PROVEN_BACK : NEW_BACK;
    const back = this.run((vote) => vote <= 0, need);
    if (back >= 0) { this.uncover(back); return; }
    while (this.openS > need.seconds / need.share) this.close(true, 1);
  }

  /** The game is back since open part `from`. */
  uncover(from) {
    this.close(true, from);
    this.close(false);
    if (this.covering === 'model') this.onBreak(this.coveredS);
    this.covering = null;
  }

  adRun() {
    return this.run((vote) => vote > 0, { seconds: RUN_S, votes: RUN_VOTES, share: RUN_SHARE });
  }

  /** Index of the first part of a run of matching votes that reaches the newest part, or -1. */
  run(matches, need) {
    const { open } = this;
    const last = open[open.length - 1];
    if (!last || last.vote === null || !matches(last.vote)) return -1;
    let hits = 0;
    let votes = 0;
    let seconds = 0;
    let best = -1;
    for (let i = open.length - 1; i >= 0; i--) {
      seconds += open[i].duration;
      if (open[i].vote === null) continue;
      votes += 1;
      if (!matches(open[i].vote)) continue;
      hits += 1;
      if (votes >= need.votes && seconds >= need.seconds && hits / votes >= need.share) best = i;
    }
    return best;
  }
}

module.exports = { BreakJudge, BREAK_S, MAX_BREAK_S };
