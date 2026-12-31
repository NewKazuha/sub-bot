import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolation: run in a temp working directory BEFORE importing any src module so
// no persistent cache (data/posted.json, data/title-map.json) ever touches the
// repo. node --test runs each test file in its own process.
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-scrapers-test-'));
process.chdir(tempDir);

// Namespace import (NOT named): a missing export must fail per-test at call time
// (TypeError) instead of failing the whole file at link time.
const ss = await import('../src/site-scrapers.mjs');
// The cloud-folder helpers (the Drive/Mega folder handlers) — namespace import
// for the same reason.
const cf = await import('../src/cloud-folders.mjs');

const {
  resolveMugiSubtitleFromWorker,
  scrapePostPage,
  mugiNormalizeTokens,
  isMugiHost,
  __setFetchImpl,
  __resetMugiWorkerState,
  __setMugiCurlPostJson,
  __setMugiBrowserPostJson,
  __setMugiPageFetch,
  __setMugiShortLinkResolver,
  __getMugiWorkerState,
  __setCelestialFetchImpl,
  __resetCelestialIndexState,
  resolveCelestialSubtitleFromIndex,
  isCelestialHost,
  resolveAnimeSanSubtitleFromIndex,
  isAnimeSanHost,
  isAnimeSanDdlHost,
  getAnimeSanDdlCookieHeader,
  __resetAnimeSanIndexState,
  __resetNegativeCache,
  __getNegativeCacheStats,
  __setNowImpl,
  resolveScrapeNegativeTtlMinutes,
} = ss;

// ---------------------------------------------------------------------------
// Worker stub routing (offline; never a real network call)
// ---------------------------------------------------------------------------

const TARGET_FOLDER = 'Bleach - Sennen Kessen-hen S4';
const TARGET_FILE = '[ESPADAS-3ASQ] Bleach Sennen Kessen-hen - 49.ass';
const TARGET_URL = 'https://subs.mugisubs.workers.dev/0:/Bleach%20-%20Sennen%20Kessen-hen%20S4/%5BESPADAS-3ASQ%5D%20Bleach%20Sennen%20Kessen-hen%20-%2049.ass';

function jsonResponse(obj, { contentLength = null } = {}) {
  const text = JSON.stringify(obj);
  return {
    ok: true,
    status: 200,
    url: 'https://subs.mugisubs.workers.dev/0:/',
    headers: {
      get: name => (String(name).toLowerCase() === 'content-length'
        ? (contentLength == null ? String(text.length) : String(contentLength))
        : null),
    },
    text: async () => text,
  };
}

function rootListing() {
  return {
    nextPageToken: null,
    curPageIndex: 0,
    data: {
      files: [
        { name: 'Bleach - Sennen Kessen-hen S1', mimeType: 'application/vnd.google-apps.folder' },
        { name: 'Bleach - Sennen Kessen-hen S4', mimeType: 'application/vnd.google-apps.folder' },
      ],
    },
  };
}

function s1Listing() {
  const files = [];
  for (let i = 1; i <= 12; i++) {
    files.push({
      name: `[ESPADAS-3ASQ] Bleach Sennen Kessen-hen - ${String(i).padStart(2, '0')}.ass`,
      fileExtension: 'ass',
      size: '100000',
      link: '/download.aspx?x=1',
    });
  }
  return { nextPageToken: null, curPageIndex: 0, data: { files } };
}

function s4Listing(episodes = [41, 42, 43, 44, 45, 46, 47, 48, 49]) {
  const files = [{ name: 'Fonts', mimeType: 'application/vnd.google-apps.folder' }];
  for (const i of episodes) {
    files.push({
      name: `[ESPADAS-3ASQ] Bleach Sennen Kessen-hen - ${i}.ass`,
      fileExtension: 'ass',
      size: '42683619',
      link: '/download.aspx?x=2',
    });
  }
  return { nextPageToken: null, curPageIndex: 0, data: { files } };
}

function installStub({ root = rootListing, s4 = s4Listing, calls = [], options = [] } = {}) {
  const folders = {
    'Bleach - Sennen Kessen-hen S1': s1Listing,
    [TARGET_FOLDER]: s4,
  };
  const impl = async (url, opts) => {
    calls.push(url);
    options.push(opts);
    if (/mugi-subs\.com/i.test(url)) {
      throw new Error('unexpected mugi-subs page fetch');
    }
    const pathname = new URL(url).pathname;
    if (pathname === '/0:/') return jsonResponse(root());
    const m = pathname.match(/^\/0:\/(.+)\/$/);
    if (m) {
      const folderName = decodeURIComponent(m[1]);
      const factory = folders[folderName];
      if (factory) return jsonResponse(factory());
    }
    throw new Error(`unexpected URL in stub: ${url}`);
  };
  __setFetchImpl(impl);
  return { calls, options };
}

beforeEach(() => {
  __resetMugiWorkerState();
  __resetCelestialIndexState();
  __resetAnimeSanIndexState();
  __resetNegativeCache();
});

// ---------------------------------------------------------------------------
// 1. Tokenizer
// ---------------------------------------------------------------------------

test('mugiNormalizeTokens drops bracket contents and episode tokens', () => {
  assert.deepEqual(
    mugiNormalizeTokens('[Mugi-Subs] Bleach: Sennen Kessen-hen – 49', '49'),
    ['bleach', 'sennen', 'kessen', 'hen'],
  );
});

test('mugiNormalizeTokens keeps s<N> season tokens and words', () => {
  assert.deepEqual(
    mugiNormalizeTokens('Bleach - Sennen Kessen-hen S4', '49'),
    ['bleach', 'sennen', 'kessen', 'hen', 's4'],
  );
});

test('mugiNormalizeTokens keeps 2-digit numeric titles', () => {
  assert.deepEqual(
    mugiNormalizeTokens('86 - Eighty Six', '12'),
    ['86', 'eighty', 'six'],
  );
});

test('mugiNormalizeTokens drops zero-padded episode tokens', () => {
  assert.deepEqual(
    mugiNormalizeTokens('[Celestial Dragons] Steel Ball Run - 01', '01'),
    ['steel', 'ball', 'run'],
  );
});

// ---------------------------------------------------------------------------
// 2. Basic resolver
// ---------------------------------------------------------------------------

test('resolveMugiSubtitleFromWorker resolves the exact direct URL', async () => {
  installStub();
  const result = await resolveMugiSubtitleFromWorker('[Mugi-Subs] Bleach: Sennen Kessen-hen – 49', '49');
  assert.ok(result, 'expected a resolution');
  assert.equal(result.url, TARGET_URL);
  assert.equal(result.fileName, TARGET_FILE);
  assert.equal(result.folderName, TARGET_FOLDER);
});

// ---------------------------------------------------------------------------
// 3. Multi-season: S1 listing is tried before S4, but 49 only exists in S4
// ---------------------------------------------------------------------------

test('multi-season scan requests S1 then S4 and returns from S4', async () => {
  const { calls } = installStub();
  const result = await resolveMugiSubtitleFromWorker('[Mugi-Subs] Bleach: Sennen Kessen-hen – 49', '49');
  assert.ok(result);
  assert.equal(result.folderName, TARGET_FOLDER);
  const s1Called = calls.some(u => /Sennen%20Kessen-hen%20S1\//.test(u));
  const s4Called = calls.some(u => /Sennen%20Kessen-hen%20S4\//.test(u));
  assert.ok(s1Called, `expected S1 folder listing, got ${JSON.stringify(calls)}`);
  assert.ok(s4Called, `expected S4 folder listing, got ${JSON.stringify(calls)}`);
});

// ---------------------------------------------------------------------------
// 4. scrapePostPage routes Mugi via the worker (never the blocked page)
// ---------------------------------------------------------------------------

test('scrapePostPage resolves Mugi releases through the worker API', async () => {
  const { calls } = installStub();
  const pageData = await scrapePostPage(
    'https://www.mugi-subs.com/bleach-sennen-kessen-hen-49/',
    null,
    '49',
    '[Mugi-Subs] Bleach: Sennen Kessen-hen – 49',
  );
  assert.ok(pageData, 'expected pageData');
  assert.equal(pageData.bestDownloadUrl, TARGET_URL);
  assert.equal(pageData.videoLinks.directSub, TARGET_URL);
  assert.ok(!calls.some(u => /mugi-subs\.com/i.test(u)), 'must not fetch the blocked mugi-subs page');
});

// ---------------------------------------------------------------------------
// 5. No-match: missing episode yields null with no throw and no page fetch
// ---------------------------------------------------------------------------

test('scrapePostPage returns null when the worker has no matching episode', async () => {
  const { calls } = installStub({ s4: () => s4Listing([41, 42, 43, 44, 45, 46, 47, 48]) });
  const pageData = await scrapePostPage(
    'https://www.mugi-subs.com/bleach-sennen-kessen-hen-49/',
    null,
    '49',
    '[Mugi-Subs] Bleach: Sennen Kessen-hen – 49',
  );
  assert.equal(pageData, null);
  assert.ok(!calls.some(u => /mugi-subs\.com/i.test(u)), 'must not fetch the blocked mugi-subs page');
});

// ---------------------------------------------------------------------------
// 6. Empty target episode with multiple candidate files is ambiguous -> null
// ---------------------------------------------------------------------------

test('empty target episode with multiple files returns null (ambiguous)', async () => {
  installStub();
  const result = await resolveMugiSubtitleFromWorker('[Mugi-Subs] Bleach: Sennen Kessen-hen', '');
  assert.equal(result, null);
});

// ---------------------------------------------------------------------------
// 7. isMugiHost: exact host + subdomains only (S-7)
// ---------------------------------------------------------------------------

test('isMugiHost accepts mugi-subs.com and its subdomains only', () => {
  assert.equal(isMugiHost('https://www.mugi-subs.com/x'), true);
  assert.equal(isMugiHost('https://sub.mugi-subs.com/x'), true);
  assert.equal(isMugiHost('https://mugi-subs.com/x'), true);
  assert.equal(isMugiHost('https://notmugi-subs.com/x'), false);
  assert.equal(isMugiHost('https://mugi-subs.com.evil.com/x'), false);
  assert.equal(isMugiHost('not a url'), false);
});

// ---------------------------------------------------------------------------
// 8. Oversize worker response is rejected (S-3)
// ---------------------------------------------------------------------------

test('oversize worker response returns null without throwing', async () => {
  __setFetchImpl(async (url, opts) => {
    if (/mugi-subs\.com/i.test(url)) throw new Error('unexpected mugi-subs page fetch');
    return jsonResponse(rootListing(), { contentLength: 3_000_000 });
  });
  const result = await resolveMugiSubtitleFromWorker('Bleach: Sennen Kessen-hen – 49', '49');
  assert.equal(result, null);
});

// ---------------------------------------------------------------------------
// 9. Worker POST must never follow redirects (S-1)
// ---------------------------------------------------------------------------

test('worker POST requests use redirect: error', async () => {
  const { options } = installStub();
  await resolveMugiSubtitleFromWorker('[Mugi-Subs] Bleach: Sennen Kessen-hen – 49', '49');
  assert.ok(options.length > 0, 'expected at least one worker request');
  assert.ok(options.every(o => o && o.redirect === 'error'), `expected redirect:error on every POST, got ${JSON.stringify(options)}`);
});

// ---------------------------------------------------------------------------
// 10. targetEp null derives the episode from the page URL (F10)
// ---------------------------------------------------------------------------

test('scrapePostPage with null targetEp derives episode from the page URL', async () => {
  const { calls } = installStub();
  const pageData = await scrapePostPage(
    'https://www.mugi-subs.com/bleach-sennen-kessen-hen-49/',
    null,
    null,
    '[Mugi-Subs] Bleach: Sennen Kessen-hen – 49',
  );
  assert.ok(pageData, 'expected pageData');
  assert.equal(pageData.bestDownloadUrl, TARGET_URL);
  assert.ok(!calls.some(u => /mugi-subs\.com/i.test(u)), 'must not fetch the blocked mugi-subs page');
});

// ---------------------------------------------------------------------------
// 11. Duplicate root folder entries are de-duplicated (F6)
// ---------------------------------------------------------------------------

test('duplicate root folder entries are requested exactly once', async () => {
  const dupRoot = () => ({
    nextPageToken: null,
    curPageIndex: 0,
    data: {
      files: [
        { name: 'Bleach - Sennen Kessen-hen S1', mimeType: 'application/vnd.google-apps.folder' },
        { name: 'Bleach - Sennen Kessen-hen S4', mimeType: 'application/vnd.google-apps.folder' },
        { name: 'Bleach - Sennen Kessen-hen S4', mimeType: 'application/vnd.google-apps.folder' },
      ],
    },
  });
  const { calls } = installStub({ root: dupRoot });
  const result = await resolveMugiSubtitleFromWorker('[Mugi-Subs] Bleach: Sennen Kessen-hen – 49', '49');
  assert.ok(result, 'expected a resolution');
  assert.equal(result.url, TARGET_URL);
  const s4Requests = calls.filter(u => /Sennen%20Kessen-hen%20S4\//.test(u));
  assert.equal(s4Requests.length, 1, `expected S4 requested once, got ${JSON.stringify(calls)}`);
});

// ---------------------------------------------------------------------------
// 12. Over-long folder names are skipped (S-6)
// ---------------------------------------------------------------------------

test('over-long folder names are skipped and never requested', async () => {
  const longName = 'A'.repeat(2000);
  const longRoot = () => ({
    nextPageToken: null,
    curPageIndex: 0,
    data: { files: [{ name: longName, mimeType: 'application/vnd.google-apps.folder' }] },
  });
  const { calls } = installStub({ root: longRoot });
  const result = await resolveMugiSubtitleFromWorker(`[Mugi-Subs] ${longName}`, '49');
  assert.equal(result, null);
  assert.ok(!calls.some(u => u.includes(encodeURIComponent(longName))), 'must not request the over-long folder');
});

// ---------------------------------------------------------------------------
// 13. P1-1b: the negative cache for "no download links"
// ---------------------------------------------------------------------------

const NO_LINK_HTML = '<html><head><title>Release</title></head><body><p>No links here</p></body></html>';

function htmlResponse(html, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: name => (String(name).toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null),
    },
    text: async () => html,
  };
}

/** Stub the PAGE fetch (the non-Mugi path goes through globalThis.fetch). */
function installPageFetch(html = NO_LINK_HTML) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return htmlResponse(html);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test('P1-1b: a link-less page is fetched ONCE and then served from the negative cache', async () => {
  let clock = 1_700_000_000_000;
  __setNowImpl(() => clock);
  const { calls, restore } = installPageFetch();
  try {
    const url = 'https://lazysano.test/post-1';

    const first = await scrapePostPage(url, null, null, 'Release 01');
    assert.equal(calls.length, 1, 'the first scrape must fetch the page exactly once');
    assert.equal(first.bestDownloadUrl, null, 'the page has no download link');
    assert.equal(first.videoLinks.directSub, null, 'the page has no direct sub');
    assert.notEqual(first.negativeCached, true, 'the first scrape is not a cache hit');

    const second = await scrapePostPage(url, null, null, 'Release 01');
    assert.equal(calls.length, 1, 'the second scrape must NOT make a network request');
    assert.equal(second.negativeCached, true, 'the second scrape is answered from the cache');
    assert.equal(second.bestDownloadUrl, null);
    assert.equal(second.videoLinks, null);

    const stats = __getNegativeCacheStats();
    assert.equal(stats.hits, 1, 'the cached URL must be counted as a hit');
    assert.equal(stats.misses, 1, 'the first URL must be counted as a miss');
    assert.equal(stats.size, 1);

    // The TTL expires -> the page is fetched again.
    clock += 15 * 60_000 + 1;
    const third = await scrapePostPage(url, null, null, 'Release 01');
    assert.equal(calls.length, 2, 'an expired entry must trigger a new fetch');
    assert.notEqual(third.negativeCached, true);
  } finally {
    restore();
    __resetNegativeCache();
  }
});

test('P1-1b: SCRAPE_NEGATIVE_TTL_MINUTES is validated exactly like MAX_CONSECUTIVE_CYCLE_FAILURES', () => {
  const warnings = [];
  const warn = (m) => warnings.push(String(m));

  for (const bad of ['0', 'abc', '-1']) {
    assert.equal(resolveScrapeNegativeTtlMinutes({ value: bad, env: {}, warn }), 15,
      `an invalid TTL (${bad}) must fall back to 15`);
  }
  assert.equal(warnings.length, 3, 'every invalid value must warn');
  assert.ok(warnings.every(w => /SCRAPE_NEGATIVE_TTL_MINUTES/.test(w)), `unexpected warnings: ${JSON.stringify(warnings)}`);

  assert.equal(resolveScrapeNegativeTtlMinutes({ value: '60', env: {}, warn }), 60, '60 must be honoured');
  assert.equal(warnings.length, 3, 'a valid value must not warn');

  // An unset / empty env falls back to 15 WITHOUT a warning.
  assert.equal(resolveScrapeNegativeTtlMinutes({ env: {}, warn }), 15);
  assert.equal(resolveScrapeNegativeTtlMinutes({ env: { SCRAPE_NEGATIVE_TTL_MINUTES: '' }, warn }), 15);
  assert.equal(warnings.length, 3, 'an unset TTL must not warn');
});

test('P1-1b: the runtime TTL honours SCRAPE_NEGATIVE_TTL_MINUTES=60 and an invalid value falls back to 15', async () => {
  const previous = process.env.SCRAPE_NEGATIVE_TTL_MINUTES;
  let clock = 1_700_000_000_000;
  __setNowImpl(() => clock);
  const { calls, restore } = installPageFetch();
  try {
    process.env.SCRAPE_NEGATIVE_TTL_MINUTES = '60';
    const url = 'https://lazysano.test/post-ttl';
    await scrapePostPage(url, null, null, 'Release 02');
    assert.equal(calls.length, 1);

    // 30 minutes later the entry is still live (60-minute TTL).
    clock += 30 * 60_000;
    await scrapePostPage(url, null, null, 'Release 02');
    assert.equal(calls.length, 1, 'a 60-minute TTL must still be live after 30 minutes');

    // Past the 60-minute TTL the page is fetched again.
    clock += 31 * 60_000;
    await scrapePostPage(url, null, null, 'Release 02');
    assert.equal(calls.length, 2, 'an expired entry must trigger a new fetch');

    // An invalid TTL falls back to 15 minutes (and warns).
    __resetNegativeCache();
    const realWarn = console.warn;
    const warnings = [];
    console.warn = (m) => { warnings.push(String(m)); realWarn(m); };
    try {
      process.env.SCRAPE_NEGATIVE_TTL_MINUTES = 'abc';
      const badUrl = 'https://lazysano.test/post-bad-ttl';
      const before = calls.length;
      await scrapePostPage(badUrl, null, null, 'Release 03');
      clock += 14 * 60_000;
      await scrapePostPage(badUrl, null, null, 'Release 03');
      assert.equal(calls.length, before + 1, 'the fallback TTL (15 min) must still be live after 14 minutes');
      assert.ok(warnings.some(w => /invalid SCRAPE_NEGATIVE_TTL_MINUTES/.test(w)),
        `the invalid TTL must warn: ${JSON.stringify(warnings)}`);
    } finally {
      console.warn = realWarn;
    }
  } finally {
    if (previous === undefined) delete process.env.SCRAPE_NEGATIVE_TTL_MINUTES;
    else process.env.SCRAPE_NEGATIVE_TTL_MINUTES = previous;
    restore();
    __resetNegativeCache();
  }
});

test('P1-1b: the negative cache is bounded — it never exceeds its cap and evicts the oldest', async () => {
  const { calls, restore } = installPageFetch();
  try {
    const cap = __getNegativeCacheStats().maxEntries;
    assert.ok(cap >= 1, 'the cache must have a cap');
    for (let i = 0; i < cap + 5; i++) {
      await scrapePostPage(`https://lazysano.test/post-${i}`, null, null, `Release ${i}`);
    }
    assert.equal(calls.length, cap + 5, 'every distinct URL must be fetched once');
    const stats = __getNegativeCacheStats();
    assert.equal(stats.size, cap, 'the map must never grow beyond its cap');
    assert.equal(stats.maxEntries, cap);

    // The oldest entries were evicted -> they are fetched again.
    const before = calls.length;
    await scrapePostPage('https://lazysano.test/post-0', null, null, 'Release 0');
    assert.equal(calls.length, before + 1, 'the evicted (oldest) entry must be fetched again');
    // The newest entry is still cached.
    await scrapePostPage(`https://lazysano.test/post-${cap + 4}`, null, null, 'Release newest');
    assert.equal(calls.length, before + 1, 'the newest entry must still be cached');
  } finally {
    restore();
    __resetNegativeCache();
  }
});

// ---------------------------------------------------------------------------
// Live defect 2026-11-12 (F2a): the Google Drive folder of the Aikatsu batch
// holds FIVE subtitle files (001-005), but the download was narrowed to the
// episode the post asked for ("01") — four episodes were never published.
// A folder that holds several episodes is a BATCH: all of it is downloaded.
// ---------------------------------------------------------------------------
const DRIVE_BATCH_FILES = ['001', '002', '003', '004', '005'].map((e) => ({
  name: `[Aurora Team] Aikatsu! - ${e} [BD 1080p]_v1.ass`,
  id: `drive_id_${e}`,
  isFolder: false,
}));

test('F2a: a Drive folder with several episodes is a BATCH — every episode is downloaded', () => {
  // Even with a target episode (the value the Arabic batch title used to
  // produce), the multi-episode folder is NOT narrowed.
  const withTarget = cf.selectFolderTargets(DRIVE_BATCH_FILES, { targetEpisode: '01', extractedEps: [] });
  assert.equal(withTarget.length, 5, 'the whole folder must be downloaded');
  assert.deepEqual(
    withTarget.map(f => f.name),
    DRIVE_BATCH_FILES.map(f => f.name)
  );

  // With no target episode at all (the title after the F2b guard).
  const noTarget = cf.selectFolderTargets(DRIVE_BATCH_FILES, { targetEpisode: '', extractedEps: [] });
  assert.equal(noTarget.length, 5, 'the whole folder must be downloaded');

  // The Mega folder path has no title range — the same rule applies.
  const noRange = cf.selectFolderTargets(DRIVE_BATCH_FILES, { targetEpisode: '01' });
  assert.equal(noRange.length, 5, 'the whole folder must be downloaded');

  // An explicit episode range in the title keeps its meaning.
  const ranged = cf.selectFolderTargets(DRIVE_BATCH_FILES, { targetEpisode: '01', extractedEps: ['2', '3'] });
  assert.equal(ranged.length, 2, 'an explicit range selects exactly its episodes');
  assert.deepEqual(ranged.map(f => f.name), [DRIVE_BATCH_FILES[1].name, DRIVE_BATCH_FILES[2].name]);
});

test('F2a: a folder with a SINGLE episode is still narrowed to the requested episode', () => {
  const single = [{ name: '[Aurora Team] Aikatsu! - 004 [BD 1080p]_v1.ass', id: 'drive_id_4', isFolder: false }];
  const selected = cf.selectFolderTargets(single, { targetEpisode: '4', extractedEps: [] });
  assert.equal(selected.length, 1);
  assert.equal(selected[0].name, single[0].name);
});

test('F2a: the batch package holds every episode of the folder plus the fonts', async () => {
  // The packing the Drive batch branch uses: five subtitles + Fonts/ in ONE zip.
  const unpackDir = fs.mkdtempSync(path.join(tempDir, 'drive-batch-'));
  for (const f of DRIVE_BATCH_FILES) {
    fs.writeFileSync(path.join(unpackDir, f.name.replace(/[\\/:*?"<>|]/g, '_')), '[Script Info]\n');
  }
  const fontsDir = path.join(unpackDir, 'Fonts');
  fs.mkdirSync(fontsDir, { recursive: true });
  fs.writeFileSync(path.join(fontsDir, 'font.ttf'), 'x'.repeat(64));

  const zipPath = path.join(tempDir, 'drive_batch.zip');
  cf.packToZip(unpackDir, zipPath);

  const AdmZip = (await import('adm-zip')).default;
  const entries = new AdmZip(zipPath).getEntries().filter(e => !e.isDirectory);
  const subs = entries.filter(e => /\.(ass|srt)$/i.test(e.entryName));
  const fonts = entries.filter(e => /\.(ttf|otf|woff2?|ttc)$/i.test(e.entryName));
  assert.equal(subs.length, 5, 'every episode of the folder must be in the package');
  assert.equal(fonts.length, 1, 'the fonts must be in the package');
  assert.ok(fonts[0].entryName.startsWith('Fonts/'), `the fonts belong in Fonts/: ${fonts[0].entryName}`);
});

// ---------------------------------------------------------------------------
// Live defect 2026-11-12 (F2c/F2d): the post offered a Mega folder of MKVs
// and a folder of five .ass subtitles. The video source won, so only episode
// 001 was published. A SUBTITLE source must be preferred, and a folder of
// subtitles must be published WHOLE (one package), not one episode at a time.
// ---------------------------------------------------------------------------
const SUBS_ONLY_FOLDER = ['001', '002', '003', '004', '005'].map((e) => ({
  name: `[Aurora Team] Aikatsu! - ${e} [BD 1080p]_v1.ass`,
  id: `drive_id_${e}`,
  node: { id: `mega_node_${e}` },
  directUrl: `https://mediafire.test/file_${e}`,
  size: 1024,
  isFolder: false,
}));
const VIDEOS_ONLY_FOLDER = ['001', '002', '003', '004', '005'].map((e) => ({
  name: `[Aurora Team] Aikatsu! - ${e} [BD 1080p HEVC FLAC].mkv`,
  id: `drive_mkv_${e}`,
  node: { id: `mega_mkv_${e}` },
  directUrl: `https://mediafire.test/mkv_${e}`,
  size: 1024 * 1024 * 1024,
  isFolder: false,
}));

test('F2c: a SUBTITLE-bearing cloud source is chosen before a video source', () => {
  const listing = SUBS_ONLY_FOLDER;
  assert.equal(cf.listingOffersSubtitles(listing), true, 'the .ass folder offers subtitles');
  assert.equal(cf.listingOffersSubtitles(VIDEOS_ONLY_FOLDER), false, 'the MKV folder offers no subtitles');

  // The post offers both: the subtitle source must come FIRST.
  const ordered = cf.orderCloudSources([
    { kind: 'mega', url: 'https://mega.nz/folder/videos', offersSubtitles: false },
    { kind: 'drive', url: 'https://drive.google.com/drive/folders/subs', offersSubtitles: true },
  ]);
  assert.equal(ordered[0].kind, 'drive', 'the subtitle source must be tried first');
  assert.equal(ordered[0].url, 'https://drive.google.com/drive/folders/subs');
  assert.equal(ordered[1].kind, 'mega', 'the video source stays as the fallback');

  // Without a subtitle source the order is unchanged (stable).
  const videoOnly = cf.orderCloudSources([
    { kind: 'mediafire', url: 'https://mediafire.test/folder/a', offersSubtitles: false },
    { kind: 'mega', url: 'https://mega.nz/folder/b', offersSubtitles: false },
  ]);
  assert.deepEqual(videoOnly.map(s => s.kind), ['mediafire', 'mega']);
});

test('F2d: the subtitle branch of every findBestFileIn* returns ALL the subtitles of a multi-episode folder', async () => {
  // The Mediafire helper resolves the direct URL of every selected file —
  // stub the fetch so the test never touches the network.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    url: 'https://mediafire.test/file_1',
    headers: { get: () => null },
    text: async () => '<a id="downloadButton" href="https://mediafire.test/direct_1">Download</a>',
  });
  try {
    // Mega
    const mega = await cf.findBestFileInMegaFolder('https://mega.nz/folder/x', '01', [], SUBS_ONLY_FOLDER);
    assert.equal(mega.type, 'subtitles');
    assert.equal(mega.files.length, 5, 'every episode of the folder must be selected');
    assert.equal(mega.subNames.length, 5);

    // Drive
    const drive = await cf.findBestFileInDrive('https://drive.google.com/drive/folders/x', '01', [], SUBS_ONLY_FOLDER);
    assert.equal(drive.type, 'subtitles');
    assert.equal(drive.files.length, 5);
    assert.ok(drive.files.every(f => f.directUrl), 'every selected file must carry its download URL');

    // Mediafire
    const mediafire = await cf.findBestFileInMediafire('https://mediafire.test/folder/x', '01', [], SUBS_ONLY_FOLDER);
    assert.equal(mediafire.type, 'subtitles');
    assert.equal(mediafire.files.length, 5);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('F2d: a single-episode folder is still narrowed to one file, and the video branch stays single-file', async () => {
  const singleSub = [SUBS_ONLY_FOLDER[0]];
  const megaSingle = await cf.findBestFileInMegaFolder('https://mega.nz/folder/x', '1', [], singleSub);
  assert.equal(megaSingle.type, 'subtitle', 'a one-episode folder stays a single subtitle');
  assert.equal(megaSingle.name, singleSub[0].name);

  const driveSingle = await cf.findBestFileInDrive('https://drive.google.com/drive/folders/x', '1', [], singleSub);
  assert.equal(driveSingle.type, 'subtitle');
  assert.equal(driveSingle.name, singleSub[0].name);

  // The VIDEO branch is unchanged: one file (the owner has not decided the
  // multi-episode video case yet).
  const megaVideo = await cf.findBestFileInMegaFolder('https://mega.nz/folder/y', '01', [], VIDEOS_ONLY_FOLDER);
  assert.equal(megaVideo.type, 'mkv');
  assert.ok(megaVideo.node, 'the video branch still returns ONE file');
  assert.equal(megaVideo.files, undefined);

  const driveVideo = await cf.findBestFileInDrive('https://drive.google.com/drive/folders/y', '01', [], VIDEOS_ONLY_FOLDER);
  assert.equal(driveVideo.type, 'mkv');
  assert.equal(driveVideo.files, undefined);
});

test('scrapePostPage follows HTML meta refresh redirect', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls++;
    if (calls === 1) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'text/html' },
        text: async () => '<html><head><meta http-equiv="refresh" content="0;url=https://example.com/target" /></head><body></body></html>',
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'text/html' },
      text: async () => '<html><body><a href="https://example.com/file.ass">ملف الترجمة</a></body></html>',
    };
  };

  try {
    const data = await ss.scrapePostPage('https://example.com/start', null, null, 'Test Title');
    assert.equal(calls, 2, 'followed the meta refresh redirect');
    assert.equal(data.pageUrl, 'https://example.com/target');
    assert.equal(data.bestDownloadUrl, 'https://example.com/file.ass');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('resolveGoIndexSubtitle prefers a numeric-range batch archive over a hyphenated episode archive', async () => {
  const realFetch = globalThis.fetch;
  const batchName = '[Group] Show - 01 ~ 12 [Subs + Fonts].zip';
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => ({
      data: {
        files: [
          { name: '[Group] Show - 01.zip', size: 1024 },
          { name: batchName, size: 4096 },
          { name: '[Group] Show - 01.ass', size: 50 },
          { name: '[Group] Show - 02.ass', size: 50 }
        ]
      }
    })
  });

  try {
    const res = await ss.resolveGoIndexSubtitle('https://example.workers.dev/0:/Show/', null, { batch: true });
    assert.equal(res, `https://example.workers.dev/0:/Show/${encodeURIComponent(batchName)}`, 'chose the batch archive');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('resolveGoIndexSubtitle ignores pure font zip archive and picks .ass subtitle', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => ({
      data: {
        files: [
          { name: '[Skibidi-Subs] Umamusume Road to The Rop MOVIE Arabic.ass', size: 18664652 },
          { name: 'Uma_Fonts.zip', size: 1677721 }
        ]
      }
    })
  });

  try {
    const res = await ss.resolveGoIndexSubtitle('https://ddl.skibidisubs.workers.dev/0:/Uma/', null);
    assert.ok(res.includes('Arabic.ass'), 'picked the .ass file instead of Uma_Fonts.zip');
    assert.ok(!res.includes('Uma_Fonts.zip'), 'did not pick pure font archive');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('resolveFontFromDirectory finds font archive in directory', async () => {
  const realFetch = globalThis.fetch;
  const mockPayload = {
    data: {
      files: [
        { name: '[Skibidi-Subs] Umamusume Road to The Rop MOVIE Arabic.ass', size: 18664652 },
        { name: 'Uma_Fonts.zip', size: 1677721, link: '/download.aspx?file=Uma_Fonts.zip&expiry=1&mac=SECRET' }
      ]
    }
  };
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => mockPayload,
    text: async () => JSON.stringify(mockPayload)
  });

  try {
    const font = await ss.resolveFontFromDirectory('https://ddl.skibidisubs.workers.dev/0:/Uma/');
    assert.equal(font, 'https://ddl.skibidisubs.workers.dev/download.aspx?file=Uma_Fonts.zip&expiry=1&mac=SECRET', 'used the signed font link');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('resolveGoIndexSubtitle uses a same-origin signed link instead of reconstructing the file path', async () => {
  const realFetch = globalThis.fetch;
  const signed = '/download.aspx?file=episode.ass&expiry=1893456000&mac=SECRET';
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => ({ data: { files: [{ name: 'episode.ass', link: signed }] } })
  });

  try {
    const res = await ss.resolveGoIndexSubtitle('https://example.workers.dev/0:/Show/', '12');
    assert.equal(res, `https://example.workers.dev${signed}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('resolveGoIndexSubtitle rejects a cross-origin link and keeps the safe fallback path', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => ({
      data: { files: [{ name: 'episode.ass', link: 'https://evil.example/download.aspx?file=episode.ass' }] }
    })
  });

  try {
    const res = await ss.resolveGoIndexSubtitle('https://example.workers.dev/0:/Show/', '12');
    assert.equal(res, 'https://example.workers.dev/0:/Show/episode.ass');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('resolveFontFromDirectory uses a signed font link from the form API', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  const signed = '/download.aspx?file=Fonts.zip&expiry=1893456000&mac=FONTSECRET';
  globalThis.fetch = async () => {
    calls++;
    const payload = calls === 1
      ? { data: { files: [] } }
      : { data: { files: [{ name: 'Fonts.zip', link: signed }] } };
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => payload,
      text: async () => JSON.stringify(payload)
    };
  };

  try {
    const font = await ss.resolveFontFromDirectory('https://example.workers.dev/0:/Show/');
    assert.equal(font, `https://example.workers.dev${signed}`);
    assert.equal(calls, 2, 'used the form API after the JSON API returned no fonts');
  } finally {
    globalThis.fetch = realFetch;
  }
});

const CELESTIAL_ROOT = 'https://subs.celestial-dragons.com/0:/';
const CELESTIAL_CURRENT = `${CELESTIAL_ROOT}${encodeURIComponent('الأعمال الحالية')}/`;
const CELESTIAL_COMPLETED = `${CELESTIAL_ROOT}${encodeURIComponent('الأعمال المكتملة')}/`;
const CELESTIAL_SERIES = `${CELESTIAL_CURRENT}${encodeURIComponent('Steel Ball Run')}/`;
const CELESTIAL_WEB = `${CELESTIAL_SERIES}${encodeURIComponent('WEB')}/`;
const CELESTIAL_SUB_SIGNED = '/download.aspx?file=Steel%20Ball%20Run%2012.ass&expiry=1893456000&mac=SUBSECRET';
const CELESTIAL_FONT_SIGNED = '/download.aspx?file=Fonts%5Bv2%5D.zip&expiry=1893456000&mac=FONTSECRET';

function installCelestialStub({ currentFiles, completedFiles = [], seriesFiles, webFiles, paginateCurrent = false, paginateCompleted = false, searchFiles = [], fallbackListings = {}, seriesName = 'Steel Ball Run' } = {}) {
  __resetCelestialIndexState();
  const calls = [];
  const folder = name => ({ name, mimeType: 'application/vnd.google-apps.folder' });
  const current = currentFiles || [folder(seriesName)];
  const series = seriesFiles || [
    folder('WEB'),
    { name: 'Fonts[v2].zip', mimeType: 'application/zip', link: CELESTIAL_FONT_SIGNED }
  ];
  const web = webFiles || [
    { name: '[Celestial] Steel Ball Run - 11.ass', mimeType: 'text/plain', link: '/download.aspx?file=11.ass&expiry=1&mac=A' },
    { name: '[Celestial] Steel Ball Run - 12.ass', mimeType: 'text/plain', link: CELESTIAL_SUB_SIGNED }
  ];
  const seriesPath = `/0:/${'الأعمال الحالية'}/${seriesName}/`;
  const listings = new Map([
    ['/0:/', [folder('الأعمال الحالية'), folder('الأعمال المكتملة')]],
    [`/0:/${'الأعمال الحالية'}/`, current],
    [`/0:/${'الأعمال المكتملة'}/`, completedFiles],
    [seriesPath, series],
    [`${seriesPath}WEB/`, web],
  ]);
  __setCelestialFetchImpl(async (url, opts) => {
    calls.push({ url, opts });
    if (!ss.isCelestialIndexHost(url)) throw new Error(`unexpected Celestial host: ${url}`);
    const pathname = decodeURIComponent(new URL(url).pathname);
    const body = JSON.parse(opts.body);
    let payload;
    if (pathname === '/0:search') {
      payload = { nextPageToken: null, curPageIndex: 0, data: { files: searchFiles } };
    } else if (pathname === '/0:fallback') {
      const files = fallbackListings[body.id];
      if (!files) throw new Error(`unexpected Celestial fallback id: ${body.id}`);
      payload = { nextPageToken: null, curPageIndex: body.page_index, data: { files } };
    } else if (paginateCurrent && pathname === `/0:/${'الأعمال الحالية'}/`) {
      payload = body.page_index === 0
        ? { nextPageToken: 'next-current', curPageIndex: 0, data: { files: current } }
        : { nextPageToken: null, curPageIndex: 1, data: { files: [] } };
    } else if (paginateCompleted && pathname === `/0:/${'الأعمال المكتملة'}/`) {
      payload = body.page_index === 0
        ? { nextPageToken: 'next-completed', curPageIndex: 0, data: { files: completedFiles } }
        : { nextPageToken: null, curPageIndex: 1, data: { files: [] } };
    } else {
      const files = listings.get(pathname);
      if (!files) throw new Error(`unexpected Celestial path: ${pathname}`);
      payload = { nextPageToken: null, curPageIndex: 0, data: { files } };
    }
    return jsonResponse(payload);
  });
  return { calls };
}

test('Celestial resolver traverses current/completed folders, paginates, and returns signed subtitle/font links', async () => {
  const { calls } = installCelestialStub({ paginateCurrent: true });
  const result = await resolveCelestialSubtitleFromIndex('[Celestial] Steel Ball Run - 12', '12');
  assert.ok(result, 'expected a Celestial resolution');
  assert.equal(result.url, `https://subs.celestial-dragons.com${CELESTIAL_SUB_SIGNED}`);
  assert.equal(result.fontsUrl, `https://subs.celestial-dragons.com${CELESTIAL_FONT_SIGNED}`);
  assert.equal(result.fileName, '[Celestial] Steel Ball Run - 12.ass');
  assert.equal(result.folderName, 'Steel Ball Run');
  assert.equal(result.category, 'الأعمال الحالية');
  assert.ok(calls.some(call => call.url === CELESTIAL_COMPLETED), 'searched completed works too');
  assert.ok(calls.some(call => call.url === CELESTIAL_WEB), 'entered the nested WEB folder');
  assert.ok(calls.some(call => {
    if (call.url !== CELESTIAL_CURRENT) return false;
    try { return JSON.parse(call.opts.body).page_index === 1; } catch { return false; }
  }), 'followed nextPageToken with page_index 1');

  const callCount = calls.length;
  const cached = await resolveCelestialSubtitleFromIndex('[Celestial] Steel Ball Run - 11', '11');
  assert.ok(cached, 'listing cache still resolves another episode');
  assert.equal(calls.length, callCount, 'reused cached directory listings');
});

test('Celestial resolver uses GoIndex search after stale category pagination', async t => {
  const folderName = 'Meitantei Conan Movie 29 - Highway no Datenshi';
  const subtitleName = `${folderName} [BD].ass`;
  const warnings = [];
  t.mock.method(console, 'warn', message => warnings.push(String(message)));
  const { calls } = installCelestialStub({
    currentFiles: [],
    completedFiles: [],
    paginateCompleted: true,
    searchFiles: [
      { name: folderName, id: 'encrypted-folder-a', mimeType: 'application/vnd.google-apps.folder' },
      { name: folderName, id: 'encrypted-folder-a', mimeType: 'application/vnd.google-apps.folder' },
      { name: folderName, id: 'encrypted-folder-b', mimeType: 'application/vnd.google-apps.folder' },
    ],
    fallbackListings: {
      'encrypted-folder-a': [
        { name: 'BD', id: 'encrypted-bd-video', mimeType: 'application/vnd.google-apps.folder' },
        { name: 'Missing id', mimeType: 'application/vnd.google-apps.folder' },
      ],
      'encrypted-bd-video': [
        { name: 'x264', id: 'encrypted-x264', mimeType: 'application/vnd.google-apps.folder' },
      ],
      'encrypted-x264': [
        { name: `${folderName} [BD][1080p].mkv`, mimeType: 'video/x-matroska', link: '/download.aspx?file=movie.mkv&expiry=1&mac=A' },
      ],
      'encrypted-folder-b': [
        { name: 'BD', id: 'encrypted-bd-subtitle', mimeType: 'application/vnd.google-apps.folder' },
        { name: 'Fonts.zip', mimeType: 'application/zip', link: CELESTIAL_FONT_SIGNED },
      ],
      'encrypted-bd-subtitle': [
        { name: subtitleName, mimeType: 'text/plain', link: CELESTIAL_SUB_SIGNED },
      ],
    },
  });

  const result = await resolveCelestialSubtitleFromIndex(folderName, null, {
    browserFetchImpl: async () => null,
  });

  assert.ok(result, 'search fallback resolves the movie folder');
  assert.equal(result.url, `https://subs.celestial-dragons.com${CELESTIAL_SUB_SIGNED}`);
  assert.equal(result.fontsUrl, `https://subs.celestial-dragons.com${CELESTIAL_FONT_SIGNED}`);
  assert.equal(result.fileName, subtitleName);
  assert.equal(result.folderName, folderName);
  assert.equal(result.category, 'search');
  assert.equal(calls.filter(call => call.url === 'https://subs.celestial-dragons.com/0:fallback').length, 5,
    'scanned both same-name folders once while ignoring video-only contents');
  assert.ok(warnings.some(message => message.includes('pagination') && message.includes('returned no new names')),
    'reported stale pagination');
});

test('Celestial resolver refuses same-name search folders when both contain subtitles', async () => {
  const folderName = 'Meitantei Conan Movie 29 - Highway no Datenshi';
  const { calls } = installCelestialStub({
    currentFiles: [],
    searchFiles: [
      { name: folderName, id: 'subtitle-folder-a', mimeType: 'application/vnd.google-apps.folder' },
      { name: folderName, id: 'subtitle-folder-b', mimeType: 'application/vnd.google-apps.folder' },
    ],
    fallbackListings: {
      'subtitle-folder-a': [{ name: `${folderName} Version A.ass`, mimeType: 'text/plain', link: CELESTIAL_SUB_SIGNED }],
      'subtitle-folder-b': [{ name: `${folderName} Version B.ass`, mimeType: 'text/plain', link: CELESTIAL_SUB_SIGNED }],
    },
  });

  const result = await resolveCelestialSubtitleFromIndex(folderName, null, {
    browserFetchImpl: async () => null,
  });

  assert.equal(result, null, 'must not choose arbitrarily between two subtitle-bearing folders');
  assert.equal(calls.filter(call => call.url === 'https://subs.celestial-dragons.com/0:fallback').length, 2);
});

test('scrapePostPage routes Celestial through the index without fetching the blocked blog', async () => {
  const { calls } = installCelestialStub();
  const pageData = await scrapePostPage(
    'https://www.celestial-dragons.com/steel-ball-run-12/',
    null,
    '12',
    '[Celestial] Steel Ball Run - 12',
  );
  assert.ok(pageData, 'expected pageData');
  assert.equal(pageData.source, 'celestial-index');
  assert.equal(pageData.bestDownloadUrl, `https://subs.celestial-dragons.com${CELESTIAL_SUB_SIGNED}`);
  assert.equal(pageData.fileName, '[Celestial] Steel Ball Run - 12.ass');
  assert.equal(pageData.videoLinks.directSub, pageData.bestDownloadUrl);
  assert.equal(pageData.videoLinks.fonts, `https://subs.celestial-dragons.com${CELESTIAL_FONT_SIGNED}`);
  assert.ok(calls.every(call => ss.isCelestialIndexHost(call.url)), 'must not fetch the WordPress blog');
});

test('Celestial resolver refuses ambiguous series folders', async () => {
  const folder = name => ({ name, mimeType: 'application/vnd.google-apps.folder' });
  installCelestialStub({ currentFiles: [folder('Steel Ball Run Movie'), folder('Steel Ball Run Anime')] });
  const result = await resolveCelestialSubtitleFromIndex('[Celestial] Steel Ball Run - 12', '12');
  assert.equal(result, null);
});

test('Celestial resolver prefers a unique exact folder over partial title matches', async () => {
  const folder = name => ({ name, mimeType: 'application/vnd.google-apps.folder' });
  installCelestialStub({ currentFiles: [folder('Steel Ball Run Movie'), folder('Steel Ball Run')] });
  const result = await resolveCelestialSubtitleFromIndex('[Celestial] Steel Ball Run - 12', '12');
  assert.ok(result);
  assert.equal(result.folderName, 'Steel Ball Run');
});

test('Celestial resolver keeps Part 2 distinct from the completed base series', async () => {
  const folder = name => ({ name, mimeType: 'application/vnd.google-apps.folder' });
  const seriesName = 'Chitose-kun wa Ramune Bin no Naka Part 2';
  installCelestialStub({
    currentFiles: [folder(seriesName)],
    completedFiles: [folder('Chitose-kun wa Ramune Bin no Naka')],
    seriesName,
    seriesFiles: [folder('WEB')],
    webFiles: [{ name: '[Celestial] Chitose-kun wa Ramune Bin no Naka Part 2 - 07.ass', mimeType: 'text/plain', link: CELESTIAL_SUB_SIGNED }]
  });
  const result = await resolveCelestialSubtitleFromIndex(
    '[Celestial] Chitose-kun wa Ramune Bin no Naka Part 2 – 07',
    '7',
    { browserFetchImpl: async () => null }
  );
  assert.ok(result);
  assert.equal(result.folderName, seriesName);
  assert.equal(result.category, 'الأعمال الحالية');
});

test('Celestial resolver treats 2nd Cour as Part 2 and keeps S2 distinct', async () => {
  const folder = name => ({ name, mimeType: 'application/vnd.google-apps.folder' });
  const partSeries = 'Chitose-kun wa Ramune Bin no Naka Part 2';
  installCelestialStub({
    currentFiles: [folder(partSeries)],
    completedFiles: [folder('Chitose-kun wa Ramune Bin no Naka')],
    seriesName: partSeries,
    seriesFiles: [folder('WEB')],
    webFiles: [{ name: '[Celestial] Chitose-kun wa Ramune Bin no Naka Part 2 - 07.ass', mimeType: 'text/plain', link: CELESTIAL_SUB_SIGNED }]
  });
  const courResult = await resolveCelestialSubtitleFromIndex(
    '[Celestial] Chitose-kun wa Ramune Bin no Naka 2nd Cour – 07',
    '7',
    { browserFetchImpl: async () => null }
  );
  assert.ok(courResult);
  assert.equal(courResult.folderName, partSeries);

  const seasonSeries = 'Ao no Hako S2';
  installCelestialStub({
    currentFiles: [folder(seasonSeries)],
    completedFiles: [folder('Ao no Hako')],
    seriesName: seasonSeries,
    seriesFiles: [folder('WEB')],
    webFiles: [{ name: '[Celestial] Ao no Hako S2 - 07.ass', mimeType: 'text/plain', link: CELESTIAL_SUB_SIGNED }]
  });
  const seasonResult = await resolveCelestialSubtitleFromIndex(
    '[Celestial] Ao no Hako S2 – 07',
    '7',
    { browserFetchImpl: async () => null }
  );
  assert.ok(seasonResult);
  assert.equal(seasonResult.folderName, seasonSeries);
});

test('Celestial resolver falls back to Chromium when the primary listing is blocked', async () => {
  const folder = name => ({ name, mimeType: 'application/vnd.google-apps.folder' });
  const seriesName = 'Steel Ball Run';
  const listings = new Map([
    ['/0:/', [folder('الأعمال الحالية'), folder('الأعمال المكتملة')]],
    [`/0:/${'الأعمال الحالية'}/`, [folder(seriesName)]],
    [`/0:/${'الأعمال المكتملة'}/`, []],
    [`/0:/${'الأعمال الحالية'}/${seriesName}/`, [folder('WEB')]],
    [`/0:/${'الأعمال الحالية'}/${seriesName}/WEB/`, [
      { name: '[Celestial] Steel Ball Run - 12.ass', mimeType: 'text/plain', link: CELESTIAL_SUB_SIGNED }
    ]]
  ]);
  let primaryCalls = 0;
  const browserCalls = [];
  __setCelestialFetchImpl(async () => {
    primaryCalls++;
    return {
      ok: false,
      status: 403,
      headers: { get: () => 'text/html' },
      body: { cancel: async () => { } },
      text: async () => 'blocked'
    };
  });
  const result = await resolveCelestialSubtitleFromIndex('[Celestial] Steel Ball Run - 12', '12', {
    browserFetchImpl: async (url, options) => {
      browserCalls.push({ url, options });
      const pathname = decodeURIComponent(new URL(url).pathname);
      const files = listings.get(pathname);
      if (!files) return null;
      return { status: 200, text: JSON.stringify({ data: { files } }) };
    }
  });
  assert.ok(result);
  assert.equal(result.fileName, '[Celestial] Steel Ball Run - 12.ass');
  assert.ok(primaryCalls > 0);
  assert.ok(browserCalls.length >= primaryCalls);
  assert.ok(browserCalls.every(call => ss.isCelestialIndexHost(call.url)));
});

test('Celestial resolver refuses multiple episode files when no target episode is supplied', async () => {
  installCelestialStub();
  const result = await resolveCelestialSubtitleFromIndex('[Celestial] Steel Ball Run', null);
  assert.equal(result, null);
});

// ---------------------------------------------------------------------------
// Celestial per-episode batch fallback ("04 ~ 06" with separate .ass files).
// The folder holds ONE file per episode and NO batch archive: exactly the
// requested episodes must be selected, one file each, and nothing else.
// ---------------------------------------------------------------------------

const BATCH_SERIES = 'Mahou Shoujo Ikusei Keikaku: Restart';
const BATCH_TITLE = '[Celestial-Dragons] Mahou Shoujo Ikusei Keikaku: Restart – 04 ~ 06';
const batchSub = (ep, suffix = '') => ({
  name: `[Celestial Dragons] Mahou Shoujo Ikusei Keikaku - Restart - ${ep}${suffix}.ass`,
  mimeType: 'text/plain',
  link: `/download.aspx?file=${ep}${suffix}.ass&expiry=1&mac=M${ep}`,
});
const BATCH_FONT = {
  name: 'Fonts[v0].zip',
  mimeType: 'application/zip',
  link: '/download.aspx?file=Fonts%5Bv0%5D.zip&expiry=1&mac=FT',
};

function celestialBatchListings({ webFiles, completedWebFiles = null, seriesName = BATCH_SERIES } = {}) {
  const folder = name => ({ name, mimeType: 'application/vnd.google-apps.folder' });
  const listings = new Map([
    ['/0:/', [folder('الأعمال الحالية'), folder('الأعمال المكتملة')]],
    [`/0:/${'الأعمال الحالية'}/`, [folder(seriesName)]],
    [`/0:/${'الأعمال المكتملة'}/`, completedWebFiles ? [folder(seriesName)] : []],
    [`/0:/${'الأعمال الحالية'}/${seriesName}/`, [folder('WEB')]],
    [`/0:/${'الأعمال الحالية'}/${seriesName}/WEB/`, webFiles],
  ]);
  if (completedWebFiles) {
    listings.set(`/0:/${'الأعمال المكتملة'}/${seriesName}/`, [folder('WEB')]);
    listings.set(`/0:/${'الأعمال المكتملة'}/${seriesName}/WEB/`, completedWebFiles);
  }
  return listings;
}

function installCelestialBatchStub(options = {}) {
  __resetCelestialIndexState();
  const listings = celestialBatchListings(options);
  const calls = [];
  __setCelestialFetchImpl(async (url, opts) => {
    calls.push(url);
    const pathname = decodeURIComponent(new URL(url).pathname);
    const files = listings.get(pathname);
    if (!files) throw new Error(`unexpected Celestial path: ${pathname}`);
    return jsonResponse({ nextPageToken: null, curPageIndex: 0, data: { files } });
  });
  return { calls, listings };
}

const batchNames = (result) => result.files.map(f => f.name);

test('Celestial batch 04~06 selects 04/05/06 only (03 and fonts excluded)', async () => {
  installCelestialBatchStub({
    webFiles: [batchSub('03'), batchSub('04'), batchSub('05'), batchSub('06'), BATCH_FONT],
  });
  const result = await resolveCelestialSubtitleFromIndex(BATCH_TITLE, '', { batch: true });
  assert.ok(result, 'expected a per-episode batch selection');
  assert.equal(result.type, 'subtitles');
  assert.equal(result.files.length, 3);
  assert.deepEqual(batchNames(result), [
    '[Celestial Dragons] Mahou Shoujo Ikusei Keikaku - Restart - 04.ass',
    '[Celestial Dragons] Mahou Shoujo Ikusei Keikaku - Restart - 05.ass',
    '[Celestial Dragons] Mahou Shoujo Ikusei Keikaku - Restart - 06.ass',
  ]);
  assert.ok(!result.files.some(f => /- 03\.ass$/.test(f.name)), '03 must never be selected');
  assert.ok(!result.files.some(f => /fonts/i.test(f.name)), 'fonts are never subtitles');
  assert.equal(result.fontsUrl, `https://subs.celestial-dragons.com${BATCH_FONT.link}`);
});

test('Celestial batch archive keeps priority over the per-episode fallback', async () => {
  const archive = {
    name: '[Celestial Dragons] Mahou Shoujo Ikusei Keikaku - Restart - 04 ~ 06.zip',
    mimeType: 'application/zip',
    link: '/download.aspx?file=batch.zip&expiry=1&mac=BATCH',
  };
  installCelestialBatchStub({
    webFiles: [batchSub('03'), batchSub('04'), batchSub('05'), batchSub('06'), archive, BATCH_FONT],
  });
  const result = await resolveCelestialSubtitleFromIndex(BATCH_TITLE, '', { batch: true });
  assert.ok(result);
  assert.equal(result.type, undefined, 'the archive is a single-file resolution');
  assert.equal(result.url, `https://subs.celestial-dragons.com${archive.link}`);
  assert.equal(result.fileName, archive.name);
});

test('Celestial batch fallback refuses a missing episode (no partial package)', async () => {
  installCelestialBatchStub({
    webFiles: [batchSub('03'), batchSub('04'), batchSub('06'), BATCH_FONT],
  });
  const result = await resolveCelestialSubtitleFromIndex(BATCH_TITLE, '', { batch: true });
  assert.equal(result, null);
});

test('Celestial batch fallback refuses a duplicated episode', async () => {
  installCelestialBatchStub({
    webFiles: [batchSub('03'), batchSub('04'), batchSub('04', 'v2'), batchSub('05'), batchSub('06'), BATCH_FONT],
  });
  const result = await resolveCelestialSubtitleFromIndex(BATCH_TITLE, '', { batch: true });
  assert.equal(result, null);
});

test('Celestial batch fallback refuses multiple complete folders (ambiguity policy)', async () => {
  installCelestialBatchStub({
    webFiles: [batchSub('04'), batchSub('05'), batchSub('06'), BATCH_FONT],
    completedWebFiles: [batchSub('04'), batchSub('05'), batchSub('06'), BATCH_FONT],
  });
  const result = await resolveCelestialSubtitleFromIndex(BATCH_TITLE, '', { batch: true });
  assert.equal(result, null);
});

test('Celestial batch fallback works when the primary listing is 403 (Chromium path)', async () => {
  __resetCelestialIndexState();
  const listings = celestialBatchListings({
    webFiles: [batchSub('03'), batchSub('04'), batchSub('05'), batchSub('06'), BATCH_FONT],
  });
  let primaryCalls = 0;
  __setCelestialFetchImpl(async () => {
    primaryCalls++;
    return {
      ok: false,
      status: 403,
      headers: { get: () => 'text/html' },
      body: { cancel: async () => { } },
      text: async () => 'blocked',
    };
  });
  const result = await resolveCelestialSubtitleFromIndex(BATCH_TITLE, '', {
    batch: true,
    browserFetchImpl: async (url) => {
      const pathname = decodeURIComponent(new URL(url).pathname);
      const files = listings.get(pathname);
      if (!files) return null;
      return { status: 200, text: JSON.stringify({ data: { files } }) };
    },
  });
  assert.ok(result, 'the Chromium fallback must still produce the batch selection');
  assert.equal(result.type, 'subtitles');
  assert.equal(result.files.length, 3);
  assert.deepEqual(batchNames(result), [
    '[Celestial Dragons] Mahou Shoujo Ikusei Keikaku - Restart - 04.ass',
    '[Celestial Dragons] Mahou Shoujo Ikusei Keikaku - Restart - 05.ass',
    '[Celestial Dragons] Mahou Shoujo Ikusei Keikaku - Restart - 06.ass',
  ]);
  assert.ok(primaryCalls > 0, 'the primary listing must have been attempted first');
});

test('scrapePostPage returns the Celestial batch selection, not a single bestDownloadUrl', async () => {
  installCelestialBatchStub({
    webFiles: [batchSub('03'), batchSub('04'), batchSub('05'), batchSub('06'), BATCH_FONT],
  });
  const pageData = await scrapePostPage(
    'https://www.celestial-dragons.com/mahou-shoujo-ikusei-keikaku-restart-04-06/',
    null,
    '',
    BATCH_TITLE,
    { batch: true },
  );
  assert.ok(pageData);
  assert.equal(pageData.source, 'celestial-index');
  assert.equal(pageData.bestDownloadUrl, null);
  assert.equal(pageData.videoLinks.directSub, null);
  assert.ok(pageData.subtitleSelection, 'the multi-file selection must reach the caller');
  assert.equal(pageData.subtitleSelection.files.length, 3);
  assert.equal(pageData.videoLinks.fonts, `https://subs.celestial-dragons.com${BATCH_FONT.link}`);
});

test('Celestial single-episode resolution is unchanged by the batch fallback', async () => {
  installCelestialBatchStub({
    webFiles: [batchSub('03'), batchSub('04'), batchSub('05'), batchSub('06'), BATCH_FONT],
  });
  const result = await resolveCelestialSubtitleFromIndex(
    '[Celestial-Dragons] Mahou Shoujo Ikusei Keikaku: Restart – 05',
    '5',
    { batch: false },
  );
  assert.ok(result);
  assert.equal(result.type, undefined);
  assert.equal(result.fileName, '[Celestial Dragons] Mahou Shoujo Ikusei Keikaku - Restart - 05.ass');
});

test('Celestial batch range supports ~, –, —, - and "to" separators', async () => {
  for (const sep of ['~', '–', '—', '-', 'to']) {
    installCelestialBatchStub({
      webFiles: [batchSub('03'), batchSub('04'), batchSub('05'), batchSub('06'), BATCH_FONT],
    });
    const title = `[Celestial-Dragons] Mahou Shoujo Ikusei Keikaku: Restart – 04 ${sep} 06`;
    const result = await resolveCelestialSubtitleFromIndex(title, '', { batch: true });
    assert.ok(result, `separator ${JSON.stringify(sep)} must produce a batch selection`);
    assert.equal(result.type, 'subtitles');
    assert.deepEqual(batchNames(result), [
      '[Celestial Dragons] Mahou Shoujo Ikusei Keikaku - Restart - 04.ass',
      '[Celestial Dragons] Mahou Shoujo Ikusei Keikaku - Restart - 05.ass',
      '[Celestial Dragons] Mahou Shoujo Ikusei Keikaku - Restart - 06.ass',
    ]);
  }
});

test('Celestial batch range accepts the em-dash form 04 — 06 directly', () => {
  assert.deepEqual(ss.__celestialBatchRange('[Celestial] Show – 04 — 06'), ['4', '5', '6']);
});

test('Celestial range matcher keeps period markers out (Part/Season/S)', () => {
  for (const title of [
    'Chitose-kun wa Ramune Bin no Naka Part 2 - 07',
    'Chitose-kun wa Ramune Bin no Naka Part 2 – 07',
    'Ao no Hako Season 2 - 07',
    'Ao no Hako S2 - 07',
  ]) {
    assert.deepEqual(ss.__celestialBatchRange(title), [], `${title} must not be a range`);
  }
  for (const title of [
    '[Celestial] Show – 04 ~ 06',
    '[Celestial] Show – 04 – 06',
    '[Celestial] Show – 04 - 06',
    '[Celestial] Show – 04 to 06',
  ]) {
    assert.deepEqual(ss.__celestialBatchRange(title), ['4', '5', '6'], `${title} must be a range`);
  }
});

test('Celestial resolver opens its circuit breaker after repeated transport failures', async () => {
  let calls = 0;
  __setCelestialFetchImpl(async () => {
    calls++;
    throw new Error('network unavailable');
  });
  const options = { browserFetchImpl: async () => null };
  assert.equal(await resolveCelestialSubtitleFromIndex('Steel Ball Run', '12', options), null);
  assert.equal(await resolveCelestialSubtitleFromIndex('Steel Ball Run', '12', options), null);
  assert.equal(await resolveCelestialSubtitleFromIndex('Steel Ball Run', '12', options), null);
  assert.equal(await resolveCelestialSubtitleFromIndex('Steel Ball Run', '12', options), null);
  assert.equal(calls, 3, 'the fourth lookup does not hammer the unavailable index');
});

test('Celestial host matching rejects lookalike domains', () => {
  assert.equal(isCelestialHost('https://www.celestial-dragons.com/post'), true);
  assert.equal(isCelestialHost('https://celestial-dragons.com.evil.example/post'), false);
  assert.equal(isCelestialHost('https://notcelestial-dragons.com/post'), false);
});

const ANIMESAN_POST_URL = 'https://www.anime-san.com/anime/street-fighter-ii-movie/';
const ANIMESAN_SUB_DIR = 'https://ddl.anime-san.com/0%3A/%D8%A7%D9%84%D8%A3%D8%B9%D9%85%D8%A7%D9%84%20%D8%A7%D9%84%D9%85%D9%83%D8%AA%D9%85%D9%84%D8%A9/Street%20Fighter%20II/BD/Fonts%20%26%20Subs';
const ANIMESAN_SUB_SIGNED = '/download.aspx?file=Street%20Fighter%20II.ass&expiry=1893456000&mac=SUB_SECRET';
const ANIMESAN_FONT_SIGNED = '/download.aspx?file=Fonts.7z&expiry=1893456000&mac=FONT_SECRET';

function animeSanSessionJar() {
  return {
    header: () => 'wordpress_logged_in_test=wp-secret',
    headerFor: url => new URL(url).hostname === 'www.anime-san.com' ? 'wordpress_logged_in_test=wp-secret' : '',
  };
}

function animeSanResponse({ status = 200, url, text = '', headers = {}, setCookies = [] } = {}) {
  const normalized = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: {
      get: name => normalized[String(name).toLowerCase()] ?? null,
      getSetCookie: () => setCookies,
    },
    text: async () => text,
    body: { cancel: async () => { } },
  };
}

function installAnimeSanStub({
  files = [
    { name: '[AnimeSan] Street Fighter II - The Animated Movie (1994) - 01 [BD 1080p x265 10bit FLAC].ass', link: ANIMESAN_SUB_SIGNED },
    { name: 'Fonts.7z', link: ANIMESAN_FONT_SIGNED },
  ],
  subUrl = ANIMESAN_SUB_DIR,
  restAcf = { softsub_and_hardsub: [{ sub_url: subUrl }] },
  html = null,
  bridgeStatus = 302,
  bridgeLocation = ANIMESAN_SUB_DIR,
  bridgeCookies = [
    'ddl_session=ddl-secret; Domain=.anime-san.com; Path=/; HttpOnly; Secure',
    'pmpro_visit=private; Path=/',
    'cross_domain=must-not-leak; Domain=.evil.example; Path=/',
  ],
} = {}) {
  __resetAnimeSanIndexState();
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    const target = new URL(url);
    if (target.hostname === 'www.anime-san.com' && target.pathname.startsWith('/wp-json/wp/v2/anime')) {
      const payload = [{
        slug: 'street-fighter-ii-movie',
        acf: restAcf,
      }];
      return animeSanResponse({ url, text: JSON.stringify(payload), headers: { 'content-type': 'application/json' } });
    }
    if (target.hostname === 'www.anime-san.com' && target.pathname.startsWith('/go-ddl/')) {
      return animeSanResponse({
        status: bridgeStatus,
        url,
        text: '',
        headers: bridgeLocation ? { location: bridgeLocation } : {},
        setCookies: bridgeCookies,
      });
    }
    if (url === ANIMESAN_POST_URL && html !== null) {
      return animeSanResponse({ url, text: html, headers: { 'content-type': 'text/html' } });
    }
    if (isAnimeSanDdlHost(url)) {
      if (options.method === 'POST') {
        return animeSanResponse({
          url,
          text: JSON.stringify({ data: { files } }),
          headers: { 'content-type': 'application/json' },
        });
      }
      return animeSanResponse({ url, text: '<html>folder</html>', headers: { 'content-type': 'text/html' } });
    }
    throw new Error(`unexpected Anime-San URL: ${url}`);
  };
  return { calls, fetchImpl };
}

test('Anime-San resolver bridges the WordPress session and returns signed subtitle/font links', async () => {
  const { calls, fetchImpl } = installAnimeSanStub();
  const result = await resolveAnimeSanSubtitleFromIndex(
    ANIMESAN_POST_URL,
    '01',
    '[AnimeSan] Street Fighter II: The Animated Movie [BD]',
    { id: 'animesan', name: 'Anime-San', base: 'https://www.anime-san.com' },
    { sessionJar: animeSanSessionJar(), fetchImpl, validateUrl: () => true },
  );

  assert.ok(result);
  assert.equal(result.url, `https://ddl.anime-san.com${ANIMESAN_SUB_SIGNED}`);
  assert.equal(result.fontsUrl, `https://ddl.anime-san.com${ANIMESAN_FONT_SIGNED}`);
  assert.equal(result.fileName, '[AnimeSan] Street Fighter II - The Animated Movie (1994) - 01 [BD 1080p x265 10bit FLAC].ass');
  assert.equal(result.folderName, 'Fonts & Subs');

  const bridgeIndex = calls.findIndex(call => call.url.includes('/go-ddl/'));
  const firstDdlIndex = calls.findIndex(call => isAnimeSanDdlHost(call.url));
  assert.ok(bridgeIndex >= 0 && firstDdlIndex > bridgeIndex, 'DDL is contacted only after the session bridge');
  assert.ok(calls[bridgeIndex].url.endsWith('/'), 'the bridge uses WordPress canonical trailing-slash form');
  const listing = calls.find(call => isAnimeSanDdlHost(call.url) && call.options.method === 'POST');
  assert.ok(listing);
  assert.match(listing.options.headers.Cookie, /ddl_session=ddl-secret/);
  assert.doesNotMatch(listing.options.headers.Cookie, /pmpro_visit|wordpress_logged_in_test|cross_domain/);
  assert.match(getAnimeSanDdlCookieHeader(ANIMESAN_SUB_DIR), /ddl_session=ddl-secret/);
});

test('scrapePostPage routes Anime-San through DDL without scraping the protected blog HTML', async () => {
  const { calls, fetchImpl } = installAnimeSanStub();
  const pageData = await scrapePostPage(
    ANIMESAN_POST_URL,
    { id: 'animesan', name: 'Anime-San', base: 'https://www.anime-san.com' },
    '01',
    '[AnimeSan] Street Fighter II: The Animated Movie [BD]',
    { sessionJar: animeSanSessionJar(), fetchImpl, validateUrl: () => true },
  );
  assert.ok(pageData);
  assert.equal(pageData.source, 'animesan-ddl');
  assert.equal(pageData.bestDownloadUrl, `https://ddl.anime-san.com${ANIMESAN_SUB_SIGNED}`);
  assert.equal(pageData.videoLinks.directSub, pageData.bestDownloadUrl);
  assert.equal(pageData.videoLinks.fonts, `https://ddl.anime-san.com${ANIMESAN_FONT_SIGNED}`);
  assert.ok(calls.every(call => call.url !== ANIMESAN_POST_URL));
});

test('Anime-San resolver falls back to the authenticated work-page go-ddl link', async () => {
  const pageLink = ANIMESAN_SUB_DIR.replace('https://ddl.anime-san.com', 'https://anime-san.com/go-ddl');
  const { calls, fetchImpl } = installAnimeSanStub({
    restAcf: [],
    html: `<html><a href="${pageLink.replaceAll('&', '&amp;')}">ملفات الترجمة والخطوط</a></html>`,
  });
  const result = await resolveAnimeSanSubtitleFromIndex(
    ANIMESAN_POST_URL,
    '01',
    'Street Fighter II',
    { id: 'animesan', name: 'Anime-San', base: 'https://www.anime-san.com' },
    { sessionJar: animeSanSessionJar(), fetchImpl, validateUrl: () => true },
  );
  assert.ok(result);
  assert.equal(result.url, `https://ddl.anime-san.com${ANIMESAN_SUB_SIGNED}`);
  const restIndex = calls.findIndex(call => call.url.includes('/wp-json/wp/v2/anime'));
  const pageIndex = calls.findIndex(call => call.url === ANIMESAN_POST_URL);
  const bridgeIndex = calls.findIndex(call => call.url.includes('/go-ddl/'));
  assert.ok(restIndex >= 0 && pageIndex > restIndex && bridgeIndex > pageIndex);
});

test('Anime-San resolver accepts a manual WordPress cookie when password login needs verification', async t => {
  const previous = process.env.ANIMESAN_COOKIE;
  process.env.ANIMESAN_COOKIE = 'wordpress_logged_in_test=manual-secret; wordpress_sec_test=manual-sec';
  t.after(() => {
    if (previous === undefined) delete process.env.ANIMESAN_COOKIE;
    else process.env.ANIMESAN_COOKIE = previous;
  });
  const { calls, fetchImpl } = installAnimeSanStub();
  const result = await resolveAnimeSanSubtitleFromIndex(
    ANIMESAN_POST_URL,
    '01',
    'Street Fighter II',
    { id: 'animesan-manual-cookie-test', name: 'Anime-San', base: 'https://www.anime-san.com', user: '', pass: '' },
    { fetchImpl, validateUrl: () => true },
  );
  assert.ok(result);
  const bridge = calls.find(call => call.url.includes('/go-ddl/'));
  assert.ok(bridge);
  assert.match(bridge.options.headers.Cookie, /wordpress_logged_in_test=manual-secret/);
  assert.match(bridge.options.headers.Cookie, /wordpress_sec_test=manual-sec/);
});

test('Anime-San resolver stops when go-ddl rejects the WordPress session', async () => {
  const { calls, fetchImpl } = installAnimeSanStub({ bridgeStatus: 401, bridgeLocation: '', bridgeCookies: [] });
  const result = await resolveAnimeSanSubtitleFromIndex(
    ANIMESAN_POST_URL,
    '01',
    'Street Fighter II',
    { id: 'animesan', name: 'Anime-San', base: 'https://www.anime-san.com' },
    { sessionJar: animeSanSessionJar(), fetchImpl, validateUrl: () => true },
  );
  assert.equal(result, null);
  assert.equal(calls.some(call => isAnimeSanDdlHost(call.url)), false, 'no DDL listing is attempted after a rejected bridge');
});

test('Anime-San resolver refuses a lookalike DDL host from REST metadata', async () => {
  const { calls, fetchImpl } = installAnimeSanStub({ subUrl: 'https://ddl.anime-san.com.evil.example/0:/Fonts' });
  const result = await resolveAnimeSanSubtitleFromIndex(
    ANIMESAN_POST_URL,
    '01',
    'Street Fighter II',
    { id: 'animesan', name: 'Anime-San', base: 'https://www.anime-san.com' },
    { sessionJar: animeSanSessionJar(), fetchImpl, validateUrl: () => true },
  );
  assert.equal(result, null);
  assert.equal(calls.some(call => call.url.includes('/go-ddl/')), false);
});

test('Anime-San resolver refuses ambiguous episode files when no episode is supplied', async () => {
  const { fetchImpl } = installAnimeSanStub({
    files: [
      { name: 'Street Fighter II - 01.ass', link: ANIMESAN_SUB_SIGNED },
      { name: 'Street Fighter II - 02.ass', link: ANIMESAN_SUB_SIGNED },
      { name: 'Fonts.7z', link: ANIMESAN_FONT_SIGNED },
    ],
  });
  const result = await resolveAnimeSanSubtitleFromIndex(
    ANIMESAN_POST_URL,
    null,
    'Street Fighter II',
    { id: 'animesan', name: 'Anime-San', base: 'https://www.anime-san.com' },
    { sessionJar: animeSanSessionJar(), fetchImpl, validateUrl: () => true },
  );
  assert.equal(result, null);
});

test('Anime-San host matching rejects lookalike domains', () => {
  assert.equal(isAnimeSanHost('https://www.anime-san.com/post'), true);
  assert.equal(isAnimeSanHost('https://anime-san.com.evil.example/post'), false);
  assert.equal(isAnimeSanDdlHost('https://ddl.anime-san.com/0:/Fonts'), true);
  assert.equal(isAnimeSanDdlHost('https://ddl.anime-san.com.evil.example/0:/Fonts'), false);
  assert.equal(isAnimeSanDdlHost('http://ddl.anime-san.com/0:/Fonts'), false);
  assert.equal(isAnimeSanDdlHost('https://user:pass@ddl.anime-san.com/0:/Fonts'), false);
  assert.equal(isAnimeSanDdlHost('https://ddl.anime-san.com:8443/0:/Fonts'), false);
});

test('Anime-San resolver matches apex anime-san.com links, follows apex go-ddl redirects, and isolates WP cookies from DDL', async t => {
  const previous = process.env.ANIMESAN_COOKIE;
  process.env.ANIMESAN_COOKIE = 'wordpress_logged_in_apex=apex-secret';
  t.after(() => {
    if (previous === undefined) delete process.env.ANIMESAN_COOKIE;
    else process.env.ANIMESAN_COOKIE = previous;
  });
  const calls = [];
  const apexPage = 'https://anime-san.com/anime/street-fighter-ii-movie/';
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    const target = new URL(url);
    if (target.hostname === 'www.anime-san.com' && target.pathname.startsWith('/wp-json/wp/v2/anime')) {
      return animeSanResponse({ url, text: JSON.stringify([{ slug: 'street-fighter-ii-movie', acf: [] }]), headers: { 'content-type': 'application/json' } });
    }
    if (url === apexPage) {
      return animeSanResponse({
        url,
        text: `<html><a href="${ANIMESAN_SUB_DIR.replace('https://ddl.anime-san.com', 'https://www.anime-san.com/go-ddl').replaceAll('&', '&amp;')}">Subs</a></html>`,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (target.pathname.startsWith('/go-ddl/')) {
      if (target.hostname === 'www.anime-san.com') {
        return animeSanResponse({
          status: 302,
          url,
          headers: { location: `https://anime-san.com${target.pathname}` },
        });
      }
      return animeSanResponse({
        status: 302,
        url,
        headers: { location: ANIMESAN_SUB_DIR },
        setCookies: ['ddl_session=apex-ddl; Domain=.anime-san.com; Path=/; HttpOnly; Secure'],
      });
    }
    if (isAnimeSanDdlHost(url) && options.method === 'POST') {
      return animeSanResponse({
        url,
        text: JSON.stringify({ data: { files: [{ name: 'Street Fighter II - 01.ass', link: ANIMESAN_SUB_SIGNED }] } }),
        headers: { 'content-type': 'application/json' },
      });
    }
    return animeSanResponse({ url, text: '<html>ddl</html>', headers: { 'content-type': 'text/html' } });
  };

  const result = await resolveAnimeSanSubtitleFromIndex(
    apexPage,
    '01',
    'Street Fighter II',
    { id: `animesan-apex-${Date.now()}`, name: 'Anime-San', base: 'https://www.anime-san.com', user: '', pass: '' },
    { fetchImpl, validateUrl: () => true },
  );
  assert.ok(result);
  assert.equal(result.url, `https://ddl.anime-san.com${ANIMESAN_SUB_SIGNED}`);
  const apexHtmlCall = calls.find(c => c.url === apexPage);
  assert.match(apexHtmlCall.options.headers.Cookie, /wordpress_logged_in_apex=apex-secret/);
  const apexBridgeCall = calls.find(c => c.url.startsWith('https://anime-san.com/go-ddl/'));
  assert.ok(apexBridgeCall);
  assert.match(apexBridgeCall.options.headers.Cookie, /wordpress_logged_in_apex=apex-secret/);
  const ddlPost = calls.find(c => isAnimeSanDdlHost(c.url) && c.options.method === 'POST');
  assert.match(ddlPost.options.headers.Cookie, /ddl_session=apex-ddl/);
  assert.doesNotMatch(ddlPost.options.headers.Cookie, /wordpress_logged_in_apex/);
});

test('Anime-San supports standard WordPress wp-login.php fallback like Celestial without poisoning cache on missing creds', async t => {
  const prev = process.env.ANIMESAN_COOKIE;
  delete process.env.ANIMESAN_COOKIE;
  t.after(() => {
    if (prev === undefined) delete process.env.ANIMESAN_COOKIE;
    else process.env.ANIMESAN_COOKIE = prev;
  });

  const siteNoCreds = { id: `animesan-nocreds-${Date.now()}`, name: 'Anime-San', base: 'https://www.anime-san.com', user: '', pass: '' };
  const { fetchImpl: noCredsFetch } = installAnimeSanStub();
  const miss = await resolveAnimeSanSubtitleFromIndex(ANIMESAN_POST_URL, '01', 'Street Fighter II', siteNoCreds, {
    fetchImpl: noCredsFetch,
    validateUrl: () => true,
  });
  assert.equal(miss, null);

  // Missing creds must not have cached an empty jar under siteNoCreds.id
  process.env.ANIMESAN_COOKIE = 'wordpress_logged_in_later=recovered';
  const hitAfterCookie = await resolveAnimeSanSubtitleFromIndex(ANIMESAN_POST_URL, '01', 'Street Fighter II', siteNoCreds, {
    fetchImpl: noCredsFetch,
    validateUrl: () => true,
  });
  assert.ok(hitAfterCookie);
  delete process.env.ANIMESAN_COOKIE;

  // Now verify full WordPress wp-login.php GET + POST flow (like Celestial)
  const calls = [];
  const { fetchImpl: baseStub } = installAnimeSanStub();
  const loginAwareFetch = async (url, options = {}) => {
    calls.push({ url, method: options.method || 'GET', options });
    if (url === 'https://www.anime-san.com/wp-login.php' && (!options.method || options.method === 'GET')) {
      return animeSanResponse({
        url,
        text: '<form id="loginform"></form>',
        setCookies: ['wordpress_test_cookie=WP%20Cookie%20check; Path=/'],
      });
    }
    if (url === 'https://www.anime-san.com/wp-login.php' && options.method === 'POST') {
      return animeSanResponse({
        status: 302,
        url,
        setCookies: ['wordpress_logged_in_wp=wp-auth-ok; Path=/; HttpOnly; Secure'],
      });
    }
    return baseStub(url, options);
  };
  const wpResult = await resolveAnimeSanSubtitleFromIndex(
    ANIMESAN_POST_URL,
    '01',
    'Street Fighter II',
    { id: `animesan-wplogin-${Date.now()}`, name: 'Anime-San', base: 'https://www.anime-san.com', user: 'botuser', pass: 'botpass' },
    { fetchImpl: loginAwareFetch, validateUrl: () => true },
  );
  assert.ok(wpResult);
  assert.ok(calls.some(c => c.url.endsWith('/wp-login.php') && c.method === 'POST'));
  const ddlPost = calls.find(c => isAnimeSanDdlHost(c.url) && c.options.method === 'POST');
  assert.match(ddlPost.options.headers.Cookie, /ddl_session=ddl-secret/);
  assert.doesNotMatch(ddlPost.options.headers.Cookie, /wordpress_logged_in_wp/);
});

test('Anime-San invalidates cached DDL session on 401 listing response so next call re-bridges', async () => {
  let listingCalls = 0;
  let bridgeCalls = 0;
  const { fetchImpl: baseStub } = installAnimeSanStub();
  const fetchImpl = async (url, options = {}) => {
    const target = new URL(url);
    if (target.pathname.startsWith('/go-ddl/')) bridgeCalls++;
    if (isAnimeSanDdlHost(url) && options.method === 'POST') {
      listingCalls++;
      if (listingCalls === 1) {
        return animeSanResponse({ status: 401, url, text: '{"error":"expired"}' });
      }
    }
    return baseStub(url, options);
  };
  const first = await resolveAnimeSanSubtitleFromIndex(
    ANIMESAN_POST_URL,
    '01',
    'Street Fighter II',
    { id: 'animesan', name: 'Anime-San', base: 'https://www.anime-san.com' },
    { sessionJar: animeSanSessionJar(), fetchImpl, validateUrl: () => true },
  );
  assert.equal(first, null);
  const second = await resolveAnimeSanSubtitleFromIndex(
    ANIMESAN_POST_URL,
    '01',
    'Street Fighter II',
    { id: 'animesan', name: 'Anime-San', base: 'https://www.anime-san.com' },
    { sessionJar: animeSanSessionJar(), fetchImpl, validateUrl: () => true },
  );
  assert.ok(second);
  assert.equal(bridgeCalls, 2, 'DDL session bridge must re-run after a 401 listing failure');
});

test('scrapePostPage ignores Blogger <article data-url> container and selects real directSub link', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'text/html' },
      text: async () => `
        <html><body>
          <article class="post" data-id="123" data-url="https://blog.example.com/2026/11/post.html">
            <h1 class="post-title">Anime Release</h1>
            <div class="post-body">
              Here is the release text mentioning ملف الترجمة والخطوط and lots of descriptions...
              <div class="download-section">
                <a href="https://worker.example.workers.dev/0:/Anime/sub.ass">ملف الترجمة والخطوط</a>
              </div>
            </div>
          </article>
        </body></html>
      `,
    };
  };

  try {
    const data = await ss.scrapePostPage('https://blog.example.com/2026/11/post.html', null, null, 'Anime Release');
    assert.equal(data.bestDownloadUrl, 'https://worker.example.workers.dev/0:/Anime/sub.ass');
    assert.equal(data.videoLinks?.directSub, 'https://worker.example.workers.dev/0:/Anime/sub.ass');
  } finally {
    globalThis.fetch = realFetch;
  }
});


test('scrapePostPage does not treat a Nyaa search/view page as a .torrent file', async () => {
  const realFetch = globalThis.fetch;
  const html = `
    <html><body>
      <h1 class="entry-title">Deji Meets Girl – 01 – 12 [Full]</h1>
      <p>
        <a href="https://nyaa.si/?f=0&amp;c=0_0&amp;q=%5BNC-raws%5D+Deji+Meets+Girl">NC-Raws</a> :الخام
        <a href="https://subdl.com/s/info/5aA8Nen6IV/deji-meets-girl">SubDL</a> :ملفات الترجمة
      </p>
    </body></html>
  `;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'text/html' },
    text: async () => html,
  });
  __resetNegativeCache();
  try {
    const data = await scrapePostPage(
      'https://kazarisubs.wordpress.com/2026/12/19/deji-meets-girl-01-12-full/',
      null, null, '[Kazari] Deji Meets Girl - 01 - 12 [Full]',
    );
    assert.equal(data.videoLinks?.torrent, null, 'a Nyaa search page is not a torrent file');
    const subdlUrl = 'https://subdl.com/s/info/5aA8Nen6IV/deji-meets-girl';
    assert.equal(data.videoLinks?.subdl, subdlUrl, 'the SubDL info page is kept as its own provider link');
    assert.equal(data.bestDownloadUrl, subdlUrl, 'the SubDL link is usable even without a torrent');
  } finally {
    globalThis.fetch = realFetch;
    __resetNegativeCache();
  }
});

test('scrapePostPage leaves a Nyaa search page with no download link', async () => {
  const realFetch = globalThis.fetch;
  const html = `
    <html><body>
      <h1 class="entry-title">Release</h1>
      <a href="https://nyaa.si/?f=0&amp;c=0_0&amp;q=Release">NC-Raws</a>
    </body></html>
  `;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'text/html' },
    text: async () => html,
  });
  __resetNegativeCache();
  try {
    const data = await scrapePostPage('https://example.test/release', null, null, 'Release');
    assert.equal(data.videoLinks?.torrent, null);
    assert.equal(data.bestDownloadUrl, null);
  } finally {
    globalThis.fetch = realFetch;
    __resetNegativeCache();
  }
});

test('scrapePostPage still recognizes a real .torrent link', async () => {
  const realFetch = globalThis.fetch;
  const html = `
    <html><body>
      <h1 class="entry-title">Release</h1>
      <a href="https://nyaa.si/download/123456.torrent">Torrent</a>
    </body></html>
  `;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'text/html' },
    text: async () => html,
  });
  __resetNegativeCache();
  try {
    const data = await scrapePostPage('https://example.test/release', null, null, 'Release');
    assert.equal(data.videoLinks?.torrent, 'https://nyaa.si/download/123456.torrent');
    assert.equal(data.bestDownloadUrl, 'https://nyaa.si/download/123456.torrent');
  } finally {
    globalThis.fetch = realFetch;
    __resetNegativeCache();
  }
});

test('celestialBatchRange returns exactly the range celestialRangeMatch accepted (preceding Part text)', () => {
  // The FIRST range-looking token is "Part 2 - 04" (a period marker + the
  // range start). A second parser (extractExplicitEpisodeRange) would return
  // 2..4; celestialBatchRange must return the range the shared matcher
  // accepted: 4..6.
  const title = '[Celestial] Chitose-kun wa Ramune Bin no Naka Part 2 - 04 — 06';
  const match = ss.__celestialRangeMatch(title);
  assert.ok(match, 'the shared matcher must find the real range');
  assert.deepEqual(match.range, ['4', '5', '6'], 'the Part 2 - prefix is not a range');
  assert.deepEqual(ss.__celestialBatchRange(title), match.range, 'no second parser may shift the range');
});

test('Celestial resolver finds series folder and 01~12 END.7z + external fonts for en-dash 12 END post', async () => {
  const batchArchiveLink = '/download.aspx?file=Tempal01-12.7z&expiry=1893456000&mac=TEMPAL7Z';
  const fontsLink = '/download.aspx?file=%D8%A7%D9%84%D8%AE%D8%B7%D9%88%D8%B7.zip&expiry=1893456000&mac=TEMPALFONTS';
  const { calls } = installCelestialStub({
    seriesName: 'Tempal: Item no Chikara',
    seriesFiles: [
      { name: 'WEB', mimeType: 'application/vnd.google-apps.folder' },
      { name: 'الخطوط.zip', mimeType: 'application/zip', link: fontsLink },
    ],
    webFiles: [
      { name: '[Celestial-Dragons] Tempal - Item no Chikara - 01~12 END.7z', mimeType: 'application/x-7z-compressed', link: batchArchiveLink },
    ],
  });

  const postTitle = '[Celestial-Dragons] Tempal – Item no Chikara – 12 END';
  const resolved = await resolveCelestialSubtitleFromIndex(postTitle, '12');
  assert.ok(resolved, 'expected folder + 01~12 END.7z match for 12 END post');
  assert.equal(resolved.folderName, 'Tempal: Item no Chikara');
  assert.equal(resolved.fileName, '[Celestial-Dragons] Tempal - Item no Chikara - 01~12 END.7z');
  assert.equal(resolved.url, `https://subs.celestial-dragons.com${batchArchiveLink}`);
  assert.equal(resolved.fontsUrl, `https://subs.celestial-dragons.com${fontsLink}`);

  // Even when targetEp is omitted, en-dash "– 12 END" must NOT poison folder matching
  __resetCelestialIndexState();
  installCelestialStub({
    seriesName: 'Tempal: Item no Chikara',
    seriesFiles: [
      { name: 'WEB', mimeType: 'application/vnd.google-apps.folder' },
      { name: 'Fonts.zip', mimeType: 'application/zip', link: CELESTIAL_FONT_SIGNED },
    ],
    webFiles: [
      { name: '[Celestial-Dragons] Tempal - Item no Chikara - 01~12 END.7z', mimeType: 'application/x-7z-compressed', link: batchArchiveLink },
    ],
  });
  const resolvedWithoutEp = await resolveCelestialSubtitleFromIndex(postTitle, '');
  assert.ok(resolvedWithoutEp, 'expected folder match even when targetEp is blank');
  assert.equal(resolvedWithoutEp.fileName, '[Celestial-Dragons] Tempal - Item no Chikara - 01~12 END.7z');
  assert.ok(calls.length > 0);
});

// ---------------------------------------------------------------------------
// Mugi-Subs 403 transport fallback, page fallback and circuit breaker
// ---------------------------------------------------------------------------

const WAZA_ROOT_FOLDER = 'Monogatari Series';
const WAZA_RELEASE_FOLDER = '13- Wazamonogatari - Karen Ogre';
const WAZA_RELEASE_FILE = '[Mugi] Wazamonogatari - Karen Ogre - 01.ass';
const WAZA_RELEASE_TITLE = '[Mugi-Subs] Wazamonogatari: Karen Ogre - 01';
const WAZA_PAGE = 'https://mugi-subs.com/wazamonogatari-karen-ogre/';
const wazaSeriesPath = `/0:/${encodeURIComponent(WAZA_ROOT_FOLDER)}/`;
const wazaFolderPath = `/0:/${encodeURIComponent(WAZA_ROOT_FOLDER)}/${encodeURIComponent(WAZA_RELEASE_FOLDER)}/`;
const WAZA_FOLDER_URL = `https://subs.mugisubs.workers.dev${wazaFolderPath}`;
const WAZA_FILE_URL = `${WAZA_FOLDER_URL}${encodeURIComponent(WAZA_RELEASE_FILE)}`;
const WAZA_SUBTITLE_LINK = 'https://urls.mugi-subs.com/aqwzx';
const WAZA_PAGE_HTML = `<!doctype html><html><body>
  <section><h2>التحميل</h2><a href="https://urls.mugi-subs.com/1pahs">DDL</a></section>
  <section><h2>ملف الترجمة والخطوط</h2><a href="${WAZA_SUBTITLE_LINK}">تحميل</a></section>
</body></html>`;

function wazaRootListing() {
  return {
    nextPageToken: null,
    curPageIndex: 0,
    data: { files: [{ name: WAZA_ROOT_FOLDER, mimeType: 'application/vnd.google-apps.folder' }] },
  };
}

function wazaSeriesListing() {
  return {
    nextPageToken: null,
    curPageIndex: 0,
    data: {
      files: [
        { name: '12- Monogatari Series Off & Monster Season', mimeType: 'application/vnd.google-apps.folder' },
        { name: WAZA_RELEASE_FOLDER, mimeType: 'application/vnd.google-apps.folder' },
        { name: 'Monogatari Series 1-12 Subs + Fonts.zip', mimeType: 'application/zip' },
      ],
    },
  };
}

function wazaReleaseListing(fileNames = [WAZA_RELEASE_FILE]) {
  return {
    nextPageToken: null,
    curPageIndex: 0,
    data: {
      files: [
        { name: 'Fonts', mimeType: 'application/vnd.google-apps.folder' },
        ...fileNames.map(name => ({ name, mimeType: 'application/octet-stream' })),
      ],
    },
  };
}

function wazaJsonForPath(urlPath) {
  if (urlPath === '/0:/') return wazaRootListing();
  if (urlPath === wazaSeriesPath) return wazaSeriesListing();
  if (urlPath === wazaFolderPath) return wazaReleaseListing();
  return null;
}

function forbidden403() {
  return { ok: false, status: 403, headers: { get: () => null }, text: async () => '' };
}

test('Mugi fallback: Node 403 then curl_cffi JSON succeeds for Wazamonogatari ep 01', async () => {
  let nodeCalls = 0;
  let curlCalls = 0;
  let browserCalls = 0;
  __setFetchImpl(async () => { nodeCalls++; return forbidden403(); });
  __setMugiCurlPostJson(async (urlPath) => { curlCalls++; return wazaJsonForPath(urlPath); });
  __setMugiBrowserPostJson(async () => { browserCalls++; return null; });

  const result = await resolveMugiSubtitleFromWorker(WAZA_RELEASE_TITLE, '01');
  assert.ok(result, 'expected curl_cffi fallback to resolve the episode');
  assert.equal(result.url, WAZA_FILE_URL);
  assert.equal(result.fileName, WAZA_RELEASE_FILE);
  assert.ok(nodeCalls >= 3, 'root, series and release folders all hit the Node path first');
  assert.ok(curlCalls >= 3, 'each 403 must be retried through curl_cffi');
  assert.equal(browserCalls, 0, 'Chromium is only tried after curl_cffi fails');
  const state = __getMugiWorkerState();
  assert.equal(state.consecutiveFailures, 0);
  assert.equal(state.lastTransportFailed, false);
});

test('Mugi fallback: Node and curl_cffi fail then Chromium JSON succeeds', async () => {
  let nodeCalls = 0;
  let curlCalls = 0;
  let browserCalls = 0;
  __setFetchImpl(async () => { nodeCalls++; return forbidden403(); });
  __setMugiCurlPostJson(async () => { curlCalls++; return null; });
  __setMugiBrowserPostJson(async (urlPath) => { browserCalls++; return wazaJsonForPath(urlPath); });

  const result = await resolveMugiSubtitleFromWorker(WAZA_RELEASE_TITLE, '01');
  assert.ok(result, 'expected Chromium JSON fallback to resolve the episode');
  assert.equal(result.url, WAZA_FILE_URL);
  assert.ok(nodeCalls >= 3);
  assert.ok(curlCalls >= 3);
  assert.ok(browserCalls >= 3);
  assert.equal(__getMugiWorkerState().consecutiveFailures, 0);
});

test('Mugi breaker opens only after all transports fail 3 times without excessive retries', async () => {
  let nodeCalls = 0;
  let curlCalls = 0;
  let browserCalls = 0;
  __setFetchImpl(async () => { nodeCalls++; return forbidden403(); });
  __setMugiCurlPostJson(async () => { curlCalls++; return null; });
  __setMugiBrowserPostJson(async () => { browserCalls++; return null; });

  for (let i = 0; i < 3; i++) {
    assert.equal(await resolveMugiSubtitleFromWorker(WAZA_RELEASE_TITLE, '01'), null);
  }
  assert.deepEqual([nodeCalls, curlCalls, browserCalls], [3, 3, 3],
    'one failed worker request must try each transport exactly once');
  let state = __getMugiWorkerState();
  assert.equal(state.consecutiveFailures, 3);
  assert.equal(state.breakerWarned, false);

  assert.equal(await resolveMugiSubtitleFromWorker(WAZA_RELEASE_TITLE, '01'), null);
  assert.deepEqual([nodeCalls, curlCalls, browserCalls], [3, 3, 3],
    'the open breaker must skip the worker entirely');
  state = __getMugiWorkerState();
  assert.equal(state.breakerWarned, true);
  assert.equal(state.lastTransportFailed, true);
});

test('Mugi fallback success resets the consecutive failure counter', async () => {
  let mode = 'fail';
  __setFetchImpl(async (url) => {
    if (mode === 'node-ok') {
      const json = wazaJsonForPath(new URL(url).pathname);
      return json ? jsonResponse(json) : forbidden403();
    }
    return forbidden403();
  });
  __setMugiCurlPostJson(async (urlPath) => (mode === 'curl-ok' ? wazaJsonForPath(urlPath) : null));
  __setMugiBrowserPostJson(async () => null);

  assert.equal(await resolveMugiSubtitleFromWorker(WAZA_RELEASE_TITLE, '01'), null);
  assert.equal(await resolveMugiSubtitleFromWorker(WAZA_RELEASE_TITLE, '01'), null);
  assert.equal(__getMugiWorkerState().consecutiveFailures, 2);

  mode = 'curl-ok';
  const resolved = await resolveMugiSubtitleFromWorker(WAZA_RELEASE_TITLE, '01');
  assert.ok(resolved, 'a successful fallback must resolve');
  assert.equal(resolved.url, WAZA_FILE_URL);
  assert.equal(__getMugiWorkerState().consecutiveFailures, 0);
  assert.equal(__getMugiWorkerState().lastTransportFailed, false);

  mode = 'fail';
  assert.equal(await resolveMugiSubtitleFromWorker(WAZA_RELEASE_TITLE, '01'), null);
  assert.equal(await resolveMugiSubtitleFromWorker(WAZA_RELEASE_TITLE, '01'), null);
  assert.equal(__getMugiWorkerState().consecutiveFailures, 2,
    'failures after a success start from zero again');
  assert.equal(__getMugiWorkerState().breakerWarned, false);

  mode = 'node-ok';
  const again = await resolveMugiSubtitleFromWorker(WAZA_RELEASE_TITLE, '01');
  assert.ok(again, 'two failures after a reset must not trip the breaker');
  assert.equal(again.url, WAZA_FILE_URL);
});

test('Mugi valid JSON without a matching episode is not a transport failure', async () => {
  let nodeCalls = 0;
  let curlCalls = 0;
  let browserCalls = 0;
  let pageCalls = 0;
  const impl = async (url) => {
    nodeCalls++;
    const pathname = new URL(url).pathname;
    if (pathname === '/0:/') return jsonResponse(wazaRootListing());
    if (pathname === wazaSeriesPath) return jsonResponse(wazaSeriesListing());
    if (pathname === wazaFolderPath) {
      return jsonResponse(wazaReleaseListing(['[Mugi] Wazamonogatari - Karen Ogre - 02.ass']));
    }
    if (pathname.startsWith('/0:/')) {
      return jsonResponse({ nextPageToken: null, curPageIndex: 0, data: { files: [] } });
    }
    return forbidden403();
  };
  __setFetchImpl(impl);
  __setMugiCurlPostJson(async () => { curlCalls++; return null; });
  __setMugiBrowserPostJson(async () => { browserCalls++; return null; });
  __setMugiPageFetch(async () => { pageCalls++; return WAZA_PAGE_HTML; });

  for (let i = 0; i < 4; i++) {
    assert.equal(await resolveMugiSubtitleFromWorker(WAZA_RELEASE_TITLE, '01'), null,
      'a different episode in the folder must never be substituted for 01');
  }
  const state = __getMugiWorkerState();
  assert.equal(state.consecutiveFailures, 0, 'a healthy worker "no match" is not a failure');
  assert.equal(state.lastTransportFailed, false);
  assert.equal(state.breakerWarned, false);
  assert.equal(curlCalls, 0);
  assert.equal(browserCalls, 0);

  __setFetchImpl(impl);
  const pageData = await scrapePostPage(WAZA_PAGE, null, '01', WAZA_RELEASE_TITLE);
  assert.equal(pageData, null);
  assert.equal(pageCalls, 0, 'a healthy worker no-match must not fetch the blocked page');
  assert.ok(nodeCalls > 0);
});

test('Mugi page fallback refuses shortener redirects to internal or untrusted hosts', async () => {
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const badLocations = [
    'http://169.254.169.254/latest/meta-data/',
    'https://evil.example/0:/Monogatari%20Series/13-%20Wazamonogatari%20-%20Karen%20Ogre/',
  ];
  const realFetch = globalThis.fetch;
  try {
    for (const badLocation of badLocations) {
      __resetMugiWorkerState();
      const globalCalls = [];
      globalThis.fetch = async (url) => {
        globalCalls.push(String(url));
        return {
          status: 302,
          headers: { get: name => (String(name).toLowerCase() === 'location' ? badLocation : null) },
          body: { cancel: async () => { } },
        };
      };
      let pageFetches = 0;
      __setFetchImpl(async (url) => {
        if (new URL(url).pathname === '/0:/') return forbidden403();
        throw new Error('worker folder must not be requested after an unsafe redirect');
      });
      __setMugiCurlPostJson(async () => null);
      __setMugiBrowserPostJson(async () => null);
      __setMugiPageFetch(async () => { pageFetches++; return WAZA_PAGE_HTML; });

      const data = await scrapePostPage(WAZA_PAGE, null, '01', WAZA_RELEASE_TITLE, { lookup });
      assert.equal(data, null, `unsafe redirect must be refused: ${badLocation}`);
      assert.equal(pageFetches, 1);
      assert.ok(globalCalls.length >= 1);
      assert.ok(globalCalls.every(u => u.startsWith('https://urls.mugi-subs.com/')),
        `an unsafe target was requested: ${JSON.stringify(globalCalls)}`);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Mugi page fallback extracts the subtitle link, resolves it and picks the ep 01 .ass', async () => {
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const realFetch = globalThis.fetch;
  const shortenerCalls = [];
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target === WAZA_SUBTITLE_LINK) {
      shortenerCalls.push(target);
      return {
        status: 302,
        headers: { get: name => (String(name).toLowerCase() === 'location' ? WAZA_FOLDER_URL : null) },
        body: { cancel: async () => { } },
      };
    }
    throw new Error(`unexpected global fetch: ${target}`);
  };
  try {
    __resetMugiWorkerState();
    const workerCalls = [];
    __setFetchImpl(async (url) => {
      const pathname = new URL(url).pathname;
      workerCalls.push(pathname);
      if (pathname === '/0:/') return forbidden403();
      if (pathname === wazaFolderPath) return jsonResponse(wazaReleaseListing());
      throw new Error(`unexpected worker path: ${pathname}`);
    });
    __setMugiCurlPostJson(async () => null);
    __setMugiBrowserPostJson(async () => null);
    __setMugiPageFetch(async (url) => {
      assert.equal(url, WAZA_PAGE);
      return WAZA_PAGE_HTML;
    });

    const data = await scrapePostPage(WAZA_PAGE, null, '01', WAZA_RELEASE_TITLE, { lookup });
    assert.ok(data, 'expected the page fallback to resolve the episode');
    assert.equal(data.source, 'mugi-page');
    assert.equal(data.bestDownloadUrl, WAZA_FILE_URL);
    assert.equal(data.videoLinks.directSub, WAZA_FILE_URL);
    assert.deepEqual(shortenerCalls, [WAZA_SUBTITLE_LINK],
      'only the subtitle-section link (not the DDL link) may be expanded');
    assert.ok(workerCalls.includes('/0:/'));
    assert.ok(workerCalls.includes(wazaFolderPath));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Wazamonogatari: Karen Ogre - 01 resolves the nested worker folder .ass file', async () => {
  const workerCalls = [];
  __setFetchImpl(async (url) => {
    const pathname = new URL(url).pathname;
    workerCalls.push(pathname);
    const json = wazaJsonForPath(pathname);
    if (json) return jsonResponse(json);
    throw new Error(`unexpected worker path: ${pathname}`);
  });

  const result = await resolveMugiSubtitleFromWorker(WAZA_RELEASE_TITLE, '01');
  assert.ok(result, 'expected the nested Wazamonogatari release folder to resolve');
  assert.equal(result.url, WAZA_FILE_URL);
  assert.equal(result.fileName, WAZA_RELEASE_FILE);
  assert.equal(result.folderName, WAZA_RELEASE_FOLDER);
  assert.deepEqual(result.folderPath, [WAZA_ROOT_FOLDER, WAZA_RELEASE_FOLDER]);
  assert.ok(workerCalls.includes('/0:/'));
  assert.ok(workerCalls.includes(wazaSeriesPath));
  assert.ok(workerCalls.includes(wazaFolderPath));
});

test('an open worker breaker does not prevent the page fallback from resolving', async () => {
  let allowFolderListing = false;
  __setFetchImpl(async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === wazaFolderPath && allowFolderListing) {
      return jsonResponse(wazaReleaseListing());
    }
    return forbidden403();
  });
  __setMugiCurlPostJson(async () => null);
  __setMugiBrowserPostJson(async () => null);

  for (let i = 0; i < 3; i++) {
    assert.equal(await resolveMugiSubtitleFromWorker(WAZA_RELEASE_TITLE, '01'), null);
  }
  assert.equal(__getMugiWorkerState().consecutiveFailures, 3);

  allowFolderListing = true;
  __setMugiPageFetch(async () => WAZA_PAGE_HTML);
  __setMugiShortLinkResolver(async () => WAZA_FOLDER_URL);
  const data = await scrapePostPage(WAZA_PAGE, null, '01', WAZA_RELEASE_TITLE);
  assert.ok(data, 'the page fallback must still be attempted while the breaker is open');
  assert.equal(data.source, 'mugi-page');
  assert.equal(data.bestDownloadUrl, WAZA_FILE_URL);
  assert.equal(__getMugiWorkerState().consecutiveFailures, 0,
    'the page fallback success must reset the breaker counter');
});
