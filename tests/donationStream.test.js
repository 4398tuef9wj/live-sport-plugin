'use strict';

const fs = require('fs');
const path = require('path');
const container = require('../src/container');
const { handleStream } = require('../src/streams');

describe('Donation Modal & Pinned Stream Wiring', () => {
  const sampleMatches = [
    {
      id: 'test_match_1',
      title: 'Arsenal vs Chelsea',
      category: 'football',
      sources: [{ source: 'replayzone', id: 'https://example.com/stream', name: 'Stream 1' }]
    }
  ];

  beforeAll(() => {
    container.resolve('matchAggregator').syncMatches = async () => [];
    container.resolve('cronService').syncing = true;
    container.resolve('cacheService').setMatches(sampleMatches);
  });

  test('public/index.html contains auto-open logic for #donate and ?donate', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    expect(html).toContain("window.location.hash === '#donate'");
    expect(html).toContain("document.getElementById('donate-modal')");
    expect(html).toContain('checkDonateParam');
  });

  test('homelab fork never lists a donation row, even when DONATION_URL is set', async () => {
    process.env.DONATION_URL = 'https://buymeacoffee.com/rajodedara';
    jest.spyOn(container.resolve('replayzoneProvider'), 'resolveStream').mockResolvedValue([
      { name: '1080p Stream', title: 'Stream 1', url: '/api/fastmp4?url=test', behaviorHints: { notWebReady: false } }
    ]);

    const res = await handleStream('tv', 'nuvio_sport_test_match_1', {});
    expect(res.streams.map(s => s.name)).toEqual(['⚡ Direct Stream']);
    delete process.env.DONATION_URL;
  });

  test('handleStream omits donation link when DONATION_URL is disabled', async () => {
    process.env.DONATION_URL = 'disabled';
    jest.spyOn(container.resolve('replayzoneProvider'), 'resolveStream').mockResolvedValue([
      { name: '1080p Stream', title: 'Stream 1', url: '/api/fastmp4?url=test', behaviorHints: { notWebReady: false } }
    ]);

    const res = await handleStream('tv', 'nuvio_sport_test_match_1', {});
    expect(res.streams.length).toBe(1);
    expect(res.streams[0].name).toBe('⚡ Direct Stream');
    delete process.env.DONATION_URL;
  });
});
