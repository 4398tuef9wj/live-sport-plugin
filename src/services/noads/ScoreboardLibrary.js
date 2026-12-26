'use strict';

/** Scoreboards learned in earlier games, kept in NO_ADS_LIBRARY (one JSON file). */
const fs = require('fs');
const { alike } = require('./ScoreboardDetector');

const MAX = 24;
let list = null;

function load() {
  if (list) return list;
  list = [];
  try {
    list = JSON.parse(fs.readFileSync(process.env.NO_ADS_LIBRARY, 'utf8')).map((item) => {
      const bytes = Buffer.from(item.values, 'base64');
      return { ...item, values: new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length)) };
    });
  } catch (_) {}
  return list;
}

/** Called once a learned scoreboard has proven itself over a whole break. */
function add(template) {
  if (!process.env.NO_ADS_LIBRARY || load().includes(template) || load().some((item) => alike(item, template))) return;
  list = [template, ...load()].slice(0, MAX);
  const data = list.map((item) => ({ box: item.box, mean: item.mean, norm: item.norm, values: Buffer.from(item.values.buffer, item.values.byteOffset, item.values.byteLength).toString('base64') }));
  const file = process.env.NO_ADS_LIBRARY;
  fs.writeFile(`${file}.tmp`, JSON.stringify(data), (error) => { if (!error) fs.rename(`${file}.tmp`, file, () => {}); });
}

module.exports = { load, add };
