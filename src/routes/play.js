'use strict';

/**
 * routes/play.js - one-click "play the best working source" page.
 *
 * GET /play/:id
 *   Resolves the event's stream list, drops dead links,
 *   probes each candidate playlist, then renders a full-screen player using the
 *   first working source. Works with the public HTTPS URL and with
 *   PROXY_PLAIN_TS=on so Roku/Web Video Caster can fetch every segment from the
 *   add-on origin without custom headers.
 */
const express = require('express');
const fs = require('fs');
const router = express.Router();
const { getRequestBaseUrl } = require('../config');
const { bestPlaylist, findWorkingStreams } = require('../services/BestStreamService');
const playbackLog = require('../services/PlaybackLog');
const { noAdsPlaylist, noAdsEntry } = require('../services/noads/NoAdsService');

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function page(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; min-height: 100%; background: #09090b; color: #fafafa; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    body { display: flex; flex-direction: column; min-height: 100vh; }
    header { padding: 12px 16px; display: flex; align-items: center; justify-content: space-between; gap: 12px; background: #111114; border-bottom: 1px solid #27272a; }
    header strong { font-size: 16px; }
    header a { color: #fca5a5; text-decoration: none; font-size: 13px; }
    main { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; padding: 16px; }
    video { width: min(100%, 1200px); aspect-ratio: 16 / 9; background: #000; border-radius: 10px; }
    .status { color: #a1a1aa; font-size: 14px; text-align: center; }
    .error { color: #fca5a5; max-width: 640px; text-align: center; line-height: 1.45; }
    .sources { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; max-width: 900px; }
    .sources button, .btn { border: 1px solid #3f3f46; background: #18181b; color: #fafafa; border-radius: 8px; padding: 8px 12px; cursor: pointer; font-size: 13px; text-decoration: none; }
    .sources button.active { border-color: #f87171; color: #fecaca; }
    .links { display: flex; gap: 10px; flex-wrap: wrap; justify-content: center; }
  </style>
</head>
<body>
  <header>
    <strong>${escapeHtml(title)}</strong>
    <a href="/">All matches</a>
  </header>
  <main>${body}</main>
</body>
</html>`;
}

function errorPage(message) {
  return page('Live Sports', `<p class="error">${escapeHtml(message)}</p><div class="links"><a class="btn" href="/">Back to matches</a></div>`);
}

// Playable by any HLS player: always serves the best working source.
router.get('/api/manifest/best/:file', async (req, res) => {
  const eventId = String(req.params.file || '').replace(/\.m3u8$/, '');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (!eventId.startsWith('nuvio_sport_') || eventId.length > 300) return res.status(400).type('text').send('Invalid match id');
  const playlist = await bestPlaylist(eventId, getRequestBaseUrl(req)).catch(() => null);
  playbackLog.served(req, { ok: Boolean(playlist), kind: 'playlist' });
  if (!playlist) return res.status(404).type('text').send('No working stream right now');
  res.type('application/vnd.apple.mpegurl').send(playlist);
});

// Best Stream about a minute late with commercial breaks covered (NoAdsService).
router.get('/api/manifest/noads/:file', async (req, res) => {
  const eventId = String(req.params.file || '').replace(/\.m3u8$/, '');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (process.env.NO_ADS !== 'on') return res.status(404).type('text').send('Not enabled');
  if (!eventId.startsWith('nuvio_sport_') || eventId.length > 300) return res.status(400).type('text').send('Invalid match id');
  const base = getRequestBaseUrl(req);
  let playlist = await noAdsPlaylist(eventId, base).catch(() => null);
  if (!playlist) playlist = await bestPlaylist(eventId, base).catch(() => null);
  playbackLog.served(req, { ok: Boolean(playlist), kind: 'playlist' });
  if (!playlist) return res.status(404).type('text').send('No working stream right now');
  res.type('application/vnd.apple.mpegurl').send(playlist);
});

router.get('/api/manifest/noads/:session/:file', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const number = /^(\d{1,12})\.ts$/.exec(String(req.params.file));
  const entry = number && noAdsEntry(String(req.params.session), Number(number[1]));
  if (!entry) return res.status(404).type('text').send('Expired');
  fs.stat(entry.file, (error, stat) => {
    if (error) return res.status(404).type('text').send('Expired');
    const end = entry.end === null ? stat.size : entry.end;
    const tables = entry.tables || Buffer.alloc(0);
    res.setHeader('Content-Type', 'video/mp2t');
    res.setHeader('Cache-Control', 'public, max-age=120');
    res.setHeader('Content-Length', tables.length + end - entry.start);
    if (req.method === 'HEAD') return res.end();
    if (tables.length) res.write(tables);
    const began = Date.now();
    let done = false;
    res.on('finish', () => { done = true; });
    res.on('close', () => playbackLog.served(req, { bytes: end - entry.start, ms: Date.now() - began, cut: !done, kind: 'segment' }));
    const file = fs.createReadStream(entry.file, { start: entry.start, end: end - 1 });
    file.on('error', () => res.destroy());
    res.on('close', () => file.destroy());
    return file.pipe(res);
  });
});

router.get('/play/:id', async (req, res) => {
  const eventId = String(req.params.id || '').trim();
  const requestBase = getRequestBaseUrl(req);
  if (!eventId) return res.status(400).type('html').send(errorPage('Missing match id.'));

  let found;
  try {
    found = await findWorkingStreams(eventId, requestBase);
  } catch (err) {
    return res.status(200).type('html').send(errorPage('Could not load streams for this match right now. Try again in a moment.'));
  }
  const { total, working } = found;
  if (total === 0) {
    return res.status(200).type('html').send(errorPage('No stream links were returned for this match. They usually appear shortly before kick-off.'));
  }
  if (working.length === 0) {
    return res.status(200).type('html').send(errorPage('No working stream was found for this match right now. Try another match or check back shortly.'));
  }

  const best = working[0];
  const displayTitle = best.title || best.name || 'Live stream';
  const sourcesJson = JSON.stringify(working.map((item, index) => ({
    index,
    name: item.name || ('Source ' + (index + 1)),
    title: item.title,
    url: item.url,
  }))).replace(/</g, '\\u003c');

  const sourceButtons = working.map((item, index) =>
    `<button type="button" data-source="${index}" class="${index === 0 ? 'active' : ''}">${escapeHtml(item.name || ('Stream ' + (index + 1)))}${item.title ? ' · ' + escapeHtml(item.title) : ''}</button>`
  ).join('');
  const directLink = escapeHtml(best.url);

  const body = `
    <video id="video" controls autoplay playsinline></video>
    <div class="status" id="status">Starting best stream…</div>
    ${working.length > 1 ? `<div class="sources" id="sources">${sourceButtons}</div>` : ''}
    <div class="links">
      <a class="btn" id="direct-link" href="${directLink}" target="_blank" rel="noopener noreferrer">Open stream URL</a>
      <button class="btn" id="copy-link" type="button">Copy stream URL</button>
    </div>
    <script src="https://cdn.jsdelivr.net/npm/hls.js@1.5.15/dist/hls.min.js"></script>
    <script>
      (() => {
        const sources = ${sourcesJson};
        const video = document.getElementById('video');
        const status = document.getElementById('status');
        const directLink = document.getElementById('direct-link');
        const copyBtn = document.getElementById('copy-link');
        let hls = null;
        let current = 0;

        function markActive(index) {
          document.querySelectorAll('#sources button').forEach((btn) => {
            btn.classList.toggle('active', Number(btn.dataset.source) === index);
          });
        }

        function playSource(index) {
          if (!sources[index]) return;
          current = index;
          const source = sources[index];
          markActive(index);
          directLink.href = source.url;
          status.textContent = 'Playing ' + (source.name || 'stream') + (source.title ? ' · ' + source.title : '');
          if (hls) { hls.destroy(); hls = null; }
          video.removeAttribute('src');
          if (window.Hls && window.Hls.isSupported()) {
            hls = new window.Hls({
              liveSyncDurationCount: 2,
              liveMaxLatencyDurationCount: 4,
              maxBufferLength: 30,
            });
            hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
              video.play().catch(() => {});
            });
            hls.on(window.Hls.Events.ERROR, (_, data) => {
              if (!data.fatal) return;
              if (index + 1 < sources.length) {
                status.textContent = 'Source failed, trying next…';
                playSource(index + 1);
              } else {
                status.textContent = 'This stream stopped responding. Try another match or source.';
              }
            });
            hls.loadSource(source.url);
            hls.attachMedia(video);
          } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
            video.src = source.url;
            video.addEventListener('loadedmetadata', () => video.play().catch(() => {}), { once: true });
          } else {
            status.textContent = 'This browser cannot play HLS directly. Use the stream URL button.';
          }
        }

        document.querySelectorAll('#sources button').forEach((btn) => {
          btn.addEventListener('click', () => playSource(Number(btn.dataset.source)));
        });
        copyBtn.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(sources[current].url);
            copyBtn.textContent = 'Copied';
            setTimeout(() => { copyBtn.textContent = 'Copy stream URL'; }, 1500);
          } catch (_) {
            copyBtn.textContent = 'Copy failed';
          }
        });
        playSource(0);
      })();
    </script>`;

  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(page(displayTitle, body));
});

module.exports = router;
