import * as cheerio from 'cheerio';
import { execFileSync } from 'node:child_process';
import { lookup as dnsLookup } from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import { matchesEpisode, logSafe, isPcloudPublinkUrl, CLOUD_RANGE_MAX_SPAN } from './cloud-folders.mjs';
import { getCachedCanonical } from './title-identity.mjs';
import { fetchRenderedHtml, fetchBrowserHtml, isRocksDdlHost, isRocksHost, postJsonViaBrowser } from './browser-fetch.mjs';
import { runCfFetchText } from './curl-fetch.mjs';
import {
  RECOVERY_CODES, isRecoveryRedirectOption, recoveryFatalCodeFor
} from './recovery.mjs';
import {
  UA, HTTP_TIMEOUT_MS, META_REFRESH_MAX_HOPS,
  isStaticSafeUrl, isAllowedMetaRefreshTarget, cookieHeaderForRedirect, extractMetaRefreshTarget,
  isPrivateAddress, fetchSafe,
} from './url-safety.mjs';

// Re-export the safety helpers so existing importers of site-scrapers keep
// resolving. The single implementation now lives in ./url-safety.mjs.
export {
  isPrivateAddress, isAllowedMetaRefreshTarget, cookieHeaderForRedirect, extractMetaRefreshTarget,
};

// X3 — the HOSTNAME of a link decides its provider (guarded for a malformed
// href). A link that merely mentions "mediafire.com" in its query or in its
// path is NOT a mediafire link: it would otherwise be fetched server-side.
function linkHost(href) {
  try {
    return new URL(String(href)).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isHostOf(href, domain) {
  const host = linkHost(href);
  if (!host) return false;
  return host === domain || host.endsWith(`.${domain}`);
}

function isAnyHostOf(href, domains) {
  return domains.some(d => isHostOf(href, d));
}

// M4: the host helpers are exported so the classification can be tested.
export { isHostOf, isAnyHostOf };

// ---------------------------------------------------------------------------
// HTML meta-refresh guard.
//
// A remote page controls the `content="...url=..."` target of a
// <meta http-equiv=refresh> tag. Fetching that target blindly would turn this
// runner into an internal HTTP client (SSRF) and could hand the site Cookie to
// a different host. The pure decision helpers now live in ./url-safety.mjs and
// are imported/re-exported above; the DNS lookup is injectable there so the
// decision can be unit-tested offline.
//
// A meta-refresh follow may itself be redirected. fetch's default
// `redirect: 'follow'` would silently traverse an UNCHECKED second hop (a
// public host 302-ing straight into an internal address), so every hop is
// fetched with `redirect: 'manual'` and every Location is re-validated.
// ---------------------------------------------------------------------------

/**
 * Fetch an already-validated meta-refresh URL and follow at most `maxHops`
 * HTTP redirects, re-validating EACH hop with isAllowedMetaRefreshTarget and
 * re-scoping the Cookie against the original site on every hop.
 *
 * Returns { html, url } only from a fully validated final (2xx) response —
 * `html`/`pageUrl` at the call site must not be touched on any invalid hop.
 * Returns null on any blocked/invalid hop, missing Location, hop-cap or fetch
 * error. `fetchImpl` and `lookup` are injectable so the whole loop is testable
 * offline.
 */
export async function fetchValidatedMetaRefreshChain(initialUrl, sourceUrl, cookieHeader, {
  fetchImpl = (...args) => globalThis.fetch(...args),
  lookup = dnsLookup,
  maxHops = META_REFRESH_MAX_HOPS,
} = {}) {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxHops; hop++) {
    // Re-scope the Cookie on EVERY hop against the ORIGINAL site: it may only
    // travel to the original host+scheme, never to a redirect target (even a
    // redirect that leaves and later returns must not leak it).
    const cookieHeaders = cookieHeaderForRedirect(cookieHeader, currentUrl, sourceUrl);
    let res;
    try {
      res = await fetchImpl(currentUrl, {
        headers: { 'User-Agent': UA, ...cookieHeaders },
        redirect: 'manual',
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch {
      return null;
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location');
      let nextUrl = null;
      try {
        if (loc) nextUrl = new URL(loc, currentUrl).toString();
      } catch { nextUrl = null; }
      try { await res.body?.cancel(); } catch { }
      if (!nextUrl || hop >= maxHops || nextUrl === currentUrl) return null;
      // NEVER follow an unchecked hop: validate the Location before fetching.
      if (!(await isAllowedMetaRefreshTarget(nextUrl, currentUrl, lookup))) return null;
      currentUrl = nextUrl;
      continue;
    }

    if (!res.ok) {
      try { await res.body?.cancel(); } catch { }
      return null;
    }

    try {
      return { html: await res.text(), url: currentUrl };
    } catch {
      return null;
    }
  }
  return null;
}

// Mugi-Subs publishes its subtitle folders through a public Cloudflare Worker
// (a GoIndex-style browser over a shared Drive). The main site (mugi-subs.com)
// is Cloudflare-403 for datacenter IPs, so we resolve releases via the worker
// API instead of scraping the blocked page.
const MUGI_WORKER_BASE = 'https://subs.mugisubs.workers.dev';
const MUGI_WORKER_HOST = 'subs.mugisubs.workers.dev';
const MUGI_SHORTENER_HOST = 'urls.mugi-subs.com';
const MUGI_WORKER_TIMEOUT_MS = 15_000;
// Root listing TTL is 120 s so it survives a full 60 s poll cycle (the previous
// 60 s TTL expired mid-cycle and re-fetched the root on every poll).
const MUGI_ROOT_TTL_MS = 120_000;
const MUGI_MAX_PAGES = 5;
const MUGI_MAX_CANDIDATES = 8;
const MUGI_MAX_JSON_BYTES = 2_000_000;
const MUGI_MAX_NAME_LENGTH = 1_024;
const MUGI_BREAKER_THRESHOLD = 3;
const MUGI_MAX_TREE_DEPTH = 3;
const MUGI_MAX_LISTING_REQUESTS = 18;
const MUGI_PAGE_FALLBACK_TIMEOUT_MS = 45_000;

let mugiFetchImpl = (...args) => globalThis.fetch(...args);
let mugiFallbackPostJsonImpl = (...args) => defaultMugiFallbackPostJson(...args);
let mugiCurlPostJsonImpl = (...args) => defaultMugiCurlPostJson(...args);
let mugiBrowserPostJsonImpl = (...args) => defaultMugiBrowserPostJson(...args);
let mugiPageFetchImpl = (...args) => defaultMugiPageFetch(...args);
let mugiShortLinkResolverImpl = (...args) => defaultMugiResolveShortLink(...args);
let mugiRootCache = null;
// Circuit breaker: after MUGI_BREAKER_THRESHOLD consecutive worker request
// failures, stop hammering the worker for the rest of the process lifetime.
let mugiConsecutiveFailures = 0;
let mugiBreakerWarned = false;
// True when the last worker resolution failed because every transport failed
// (403 / network), not because the worker answered and had no matching file.
// The page fallback is gated on this so a healthy worker's "no match" never
// triggers a blocked mugi-subs.com page fetch (covered by existing tests).
let mugiLastTransportFailed = false;

// Test hooks. Not used by production code paths.
export function __setFetchImpl(fn) {
  mugiFetchImpl = fn;
}

export function __setMugiFallbackPostJson(fn) {
  mugiFallbackPostJsonImpl = typeof fn === 'function'
    ? fn
    : (...args) => defaultMugiFallbackPostJson(...args);
}

export function __setMugiCurlPostJson(fn) {
  mugiCurlPostJsonImpl = typeof fn === 'function'
    ? fn
    : (...args) => defaultMugiCurlPostJson(...args);
}

export function __setMugiBrowserPostJson(fn) {
  mugiBrowserPostJsonImpl = typeof fn === 'function'
    ? fn
    : (...args) => defaultMugiBrowserPostJson(...args);
}

export function __setMugiPageFetch(fn) {
  mugiPageFetchImpl = typeof fn === 'function'
    ? fn
    : (...args) => defaultMugiPageFetch(...args);
}

export function __setMugiShortLinkResolver(fn) {
  mugiShortLinkResolverImpl = typeof fn === 'function'
    ? fn
    : (...args) => defaultMugiResolveShortLink(...args);
}

export function __getMugiWorkerState() {
  return {
    consecutiveFailures: mugiConsecutiveFailures,
    breakerWarned: mugiBreakerWarned,
    lastTransportFailed: mugiLastTransportFailed,
  };
}

export function __resetMugiWorkerState() {
  mugiRootCache = null;
  mugiConsecutiveFailures = 0;
  mugiBreakerWarned = false;
  mugiLastTransportFailed = false;
  mugiFetchImpl = (...args) => globalThis.fetch(...args);
  mugiFallbackPostJsonImpl = (...args) => defaultMugiFallbackPostJson(...args);
  mugiCurlPostJsonImpl = (...args) => defaultMugiCurlPostJson(...args);
  mugiBrowserPostJsonImpl = (...args) => defaultMugiBrowserPostJson(...args);
  mugiPageFetchImpl = (...args) => defaultMugiPageFetch(...args);
  mugiShortLinkResolverImpl = (...args) => defaultMugiResolveShortLink(...args);
}

// ---------------------------------------------------------------------------
// P1-1b: the negative cache for "no download links".
//
// The live P0 run re-scraped the SAME ~12 URLs every 60 s because their pages
// carry no usable download link: every one of those fetches was pure waste
// (and load on the fansub site). A URL that was fetched and found to have no
// link is therefore remembered for SCRAPE_NEGATIVE_TTL_MINUTES and answered
// from memory — with NO network request — until its entry expires.
//
// The cache lives in the process only: nothing is persisted (the runner is
// short-lived) and the map is bounded, so it can never grow without limit.
// ---------------------------------------------------------------------------

export const DEFAULT_SCRAPE_NEGATIVE_TTL_MINUTES = 15;
export const SCRAPE_NEGATIVE_CACHE_MAX_ENTRIES = 500;

// url -> expiry epoch ms
const negativeCache = new Map();
let negativeCacheHits = 0;
let negativeCacheMisses = 0;
let negativeNowImpl = () => Date.now();
// The last invalid TTL value that was warned about (one warning per value,
// never one per scrape).
let lastInvalidTtlWarning = null;

/** The warning an invalid TTL produces (one message, two callers). */
function negativeTtlWarning(raw) {
  return `⚠️ invalid SCRAPE_NEGATIVE_TTL_MINUTES (${raw}) — falling back to ${DEFAULT_SCRAPE_NEGATIVE_TTL_MINUTES}`;
}

/**
 * Resolve the negative-cache TTL (in minutes).
 * An invalid value NEVER disables the cache: it falls back to 15 minutes with
 * a warning — the same contract as MAX_CONSECUTIVE_CYCLE_FAILURES.
 */
export function resolveScrapeNegativeTtlMinutes({ value, env = process.env, warn = (m) => console.warn(m) } = {}) {
  const injected = value !== undefined && value !== null && value !== '';
  const raw = injected ? value : (env && env.SCRAPE_NEGATIVE_TTL_MINUTES);
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_SCRAPE_NEGATIVE_TTL_MINUTES;
  }
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 1) {
    warn(negativeTtlWarning(raw));
    return DEFAULT_SCRAPE_NEGATIVE_TTL_MINUTES;
  }
  return n;
}

/** The TTL in force right now (warns once per distinct invalid value). */
function currentNegativeTtlMinutes() {
  const raw = process.env.SCRAPE_NEGATIVE_TTL_MINUTES;
  const trimmed = String(raw ?? '').trim();
  const n = trimmed === '' ? NaN : Number(trimmed);
  if (trimmed !== '' && Number.isFinite(n) && n >= 1) {
    lastInvalidTtlWarning = null; // a valid value resets the one-shot warning
  }
  return resolveScrapeNegativeTtlMinutes({
    env: process.env,
    warn: (msg) => {
      // One warning per distinct invalid value — never one per scrape.
      if (lastInvalidTtlWarning === trimmed) return;
      lastInvalidTtlWarning = trimmed;
      console.warn(msg);
    },
  });
}

/** A live negative entry for this URL (its expiry in epoch ms), or null. */
function negativeCacheLookup(url, nowMs) {
  if (!negativeCache.has(url)) {
    negativeCacheMisses++;
    return null;
  }
  const expiry = negativeCache.get(url);
  if (expiry <= nowMs) {
    negativeCache.delete(url); // lazy expiry
    negativeCacheMisses++;
    return null;
  }
  negativeCacheHits++;
  return expiry;
}

/** Remember a no-link URL. The map is bounded: the oldest entry is evicted. */
function negativeCacheStore(url, nowMs, ttlMinutes) {
  const expiry = nowMs + ttlMinutes * 60_000;
  negativeCache.delete(url); // re-insert: the newest entry is evicted last
  while (negativeCache.size >= SCRAPE_NEGATIVE_CACHE_MAX_ENTRIES) {
    const oldest = negativeCache.keys().next().value;
    if (oldest === undefined) break;
    negativeCache.delete(oldest);
  }
  negativeCache.set(url, expiry);
  return expiry;
}

// Test hooks for the negative cache. Not used by production code paths.
export function __setNowImpl(fn) {
  negativeNowImpl = typeof fn === 'function' ? fn : () => Date.now();
}

/** Reset the cache, its counters AND the injected clock. */
export function __resetNegativeCache() {
  negativeCache.clear();
  negativeCacheHits = 0;
  negativeCacheMisses = 0;
  negativeNowImpl = () => Date.now();
  lastInvalidTtlWarning = null;
}

export function __getNegativeCacheStats() {
  return {
    hits: negativeCacheHits,
    misses: negativeCacheMisses,
    size: negativeCache.size,
    maxEntries: SCRAPE_NEGATIVE_CACHE_MAX_ENTRIES,
  };
}

// True only for mugi-subs.com and its subdomains. Uses the parsed hostname so
// lookalikes (notmugi-subs.com, mugi-subs.com.evil.com) never match.
export function isMugiHost(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'mugi-subs.com' || host.endsWith('.mugi-subs.com');
  } catch {
    return false;
  }
}

// Normalize a release title or folder name into comparable tokens. Bracket
// contents are removed entirely so a fansub tag like "[Mugi-Subs]" does not
// leak "mugi"/"subs" tokens that would otherwise match every Mugi folder.
export function mugiNormalizeTokens(input, targetEp = '') {
  let s = String(input ?? '');
  s = s.replace(/https?:\/\/[^\s]+/gi, ' ');
  s = s.replace(/\[[^\]]*\]/g, ' ');
  s = s.replace(/\([^)]*\)/g, ' ');
  s = s.replace(/\bep(?:isode)?\s*\.?\s*\d{1,4}(?:v\d+)?\b/gi, ' ');
  s = s.toLowerCase();
  s = s.replace(/[^\p{L}\p{N}]+/gu, ' ');
  const tokens = s.split(/\s+/).filter(Boolean);

  const epNorm = String(targetEp).replace(/^0+/, '') || (String(targetEp) === '0' ? '0' : '');
  const fileTokenRegex = /^(?:1080p|720p|480p|2160p|4k|bd|bdrip|web-?dl|web|hevc|h264|x264|x265|aac|flac|mkv|mp4|ass|srt)$/;
  const seasonTokenRegex = /^(?:season|part|cour)\d*$/;

  return tokens.filter(t => {
    if (/(?:19|20)\d{2}/.test(t)) return false;
    if (epNorm && (t.replace(/^0+/, '') || '0') === epNorm) return false;
    if (t === 'episode' || t === 'ep' || t === 'e') return false;
    if (fileTokenRegex.test(t)) return false;
    if (seasonTokenRegex.test(t)) return false;
    if (t.length === 1) return false;
    return true;
  });
}

// Transport fallback for the Mugi worker when Node fetch is Cloudflare-403 on
// datacenter runners. curl_cffi (Chrome TLS impersonation) is fast; the shared
// headless Chromium is the second chance. Both keep redirects disabled.
async function defaultMugiCurlPostJson(urlPath, body, timeoutMs) {
  const url = `${MUGI_WORKER_BASE}${urlPath}`;
  const boundedTimeout = Math.min(Math.max(1_000, Number(timeoutMs) || MUGI_WORKER_TIMEOUT_MS), 25_000);
  try {
    const text = runCfFetchText({
      url,
      method: 'POST',
      body: JSON.stringify(body),
      contentType: 'application/json',
      timeoutMs: boundedTimeout,
      maxBuffer: MUGI_MAX_JSON_BYTES + 1024,
      requireOk: true,
      maxBytes: MUGI_MAX_JSON_BYTES,
      requestTimeoutSec: Math.max(1, Math.ceil(boundedTimeout / 1000) - 1),
      scriptPath: path.resolve('scripts/cf_fetch.py'),
    });
    if (typeof text === 'string' && text.length <= MUGI_MAX_JSON_BYTES) {
      try {
        return JSON.parse(text);
      } catch (e) {
        console.warn(`   ⚠️ Mugi worker curl_cffi response for ${urlPath} was not valid JSON: ${e.message}`);
      }
    }
  } catch (e) {
    console.warn(`   ⚠️ Mugi worker curl_cffi fallback failed for ${urlPath}: ${e.message}`);
  }
  return null;
}

async function defaultMugiBrowserPostJson(urlPath, body, timeoutMs) {
  const url = `${MUGI_WORKER_BASE}${urlPath}`;
  const boundedTimeout = Math.min(Math.max(1_000, Number(timeoutMs) || MUGI_WORKER_TIMEOUT_MS), 25_000);
  try {
    const result = await postJsonViaBrowser(url, body, {
      timeoutMs: boundedTimeout,
      maxBytes: MUGI_MAX_JSON_BYTES,
    });
    if (result && typeof result.text === 'string' && result.text.length <= MUGI_MAX_JSON_BYTES) {
      try {
        return JSON.parse(result.text);
      } catch (e) {
        console.warn(`   ⚠️ Mugi worker browser response for ${urlPath} was not valid JSON: ${e.message}`);
      }
    }
  } catch (e) {
    console.warn(`   ⚠️ Mugi worker browser fallback failed for ${urlPath}: ${e.message}`);
  }
  return null;
}

async function defaultMugiFallbackPostJson(urlPath, body, timeoutMs) {
  try {
    const fromCurl = await mugiCurlPostJsonImpl(urlPath, body, timeoutMs);
    if (fromCurl) return fromCurl;
  } catch (e) {
    console.warn(`   ⚠️ Mugi worker curl_cffi fallback failed for ${urlPath}: ${e.message}`);
  }
  try {
    return await mugiBrowserPostJsonImpl(urlPath, body, timeoutMs);
  } catch (e) {
    console.warn(`   ⚠️ Mugi worker browser fallback failed for ${urlPath}: ${e.message}`);
    return null;
  }
}

async function defaultMugiPageFetch(url, { recovery = false } = {}) {
  const html = fetchHtmlWithImpersonation(url);
  const blocked = Boolean(html) && /just a moment|attention required|cf-chl-/i.test(html);
  if (html && !blocked) return html;
  if (recovery) return html || null;
  const rendered = await fetchBrowserHtml(url, { timeoutMs: MUGI_PAGE_FALLBACK_TIMEOUT_MS });
  return rendered || html || null;
}

async function mugiPostJson(urlPath, body, timeoutMs = MUGI_WORKER_TIMEOUT_MS) {
  let transportFailed = false;
  try {
    const res = await mugiFetchImpl(`${MUGI_WORKER_BASE}${urlPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': UA },
      body: JSON.stringify(body),
      // Never follow a redirect: a 3xx throws and is caught below. The worker
      // API is a fixed origin; a redirect could steer us to another host.
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res || !res.ok) {
      console.warn(`   ⚠️ Mugi worker request failed (${res ? res.status : 'no response'}) for ${urlPath}`);
      transportFailed = true;
    } else {
      const declaredLength = Number(res.headers?.get?.('content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > MUGI_MAX_JSON_BYTES) {
        console.warn(`   ⚠️ Mugi worker response for ${urlPath} declared ${declaredLength} bytes; refusing to read`);
        mugiConsecutiveFailures++;
        mugiLastTransportFailed = true;
        return null;
      }
      const text = await res.text();
      if (text.length > MUGI_MAX_JSON_BYTES) {
        console.warn(`   ⚠️ Mugi worker response for ${urlPath} exceeded ${MUGI_MAX_JSON_BYTES} bytes; refusing to parse`);
        mugiConsecutiveFailures++;
        mugiLastTransportFailed = true;
        return null;
      }
      let json;
      try {
        json = JSON.parse(text);
      } catch (e) {
        console.warn(`   ⚠️ Mugi worker response for ${urlPath} was not valid JSON: ${e.message}`);
        mugiConsecutiveFailures++;
        mugiLastTransportFailed = true;
        return null;
      }
      mugiConsecutiveFailures = 0;
      mugiLastTransportFailed = false;
      return json;
    }
  } catch (e) {
    console.warn(`   ⚠️ Mugi worker request error for ${urlPath}: ${e.message}`);
    transportFailed = true;
  }
  if (transportFailed) {
    const fallbackJson = await mugiFallbackPostJsonImpl(urlPath, body, timeoutMs);
    if (fallbackJson) {
      mugiConsecutiveFailures = 0;
      mugiLastTransportFailed = false;
      return fallbackJson;
    }
  }
  mugiConsecutiveFailures++;
  mugiLastTransportFailed = true;
  return null;
}

function mugiEntriesFromJson(json) {
  const files = json?.data?.files ?? json?.files;
  return Array.isArray(files) ? files : [];
}

// Walk a worker folder listing, following nextPageToken up to MUGI_MAX_PAGES.
// Returns the accumulated entries, or null when a page could not be fetched.
async function fetchMugiListing(urlPath, deadline, budget = null) {
  const entries = [];
  const seenNames = new Set();
  let pageToken = null;
  let pageIndex = 0;

  for (let page = 0; page < MUGI_MAX_PAGES; page++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      console.warn(`   ⚠️ Mugi worker deadline exceeded while listing ${urlPath}`);
      return null;
    }
    if (budget) {
      if (budget.remaining <= 0) {
        console.warn(`   ⚠️ Mugi worker listing budget exhausted before ${urlPath}`);
        return null;
      }
      budget.remaining--;
    }
    const body = page === 0
      ? { password: '' }
      : { password: '', page_token: pageToken, page_index: pageIndex };
    const json = await mugiPostJson(urlPath, body, Math.min(MUGI_WORKER_TIMEOUT_MS, Math.max(1, remaining)));
    if (!json) return null;

    let added = 0;
    for (const entry of mugiEntriesFromJson(json)) {
      // Skip nameless entries and de-duplicate by name so a repeated folder
      // entry is only counted (and later requested) once.
      if (!entry || typeof entry.name !== 'string' || entry.name.length === 0) continue;
      if (seenNames.has(entry.name)) continue;
      seenNames.add(entry.name);
      entries.push(entry);
      added++;
    }
    if (page > 0 && added === 0) {
      console.warn(`   ⚠️ Mugi worker page ${page + 1} of ${urlPath} returned no new names; stopping pagination`);
      break;
    }
    if (!json.nextPageToken) return entries;
    pageToken = json.nextPageToken;
    pageIndex = (json.curPageIndex ?? 0) + 1;
  }

  console.warn(`   ⚠️ Mugi worker listing ${urlPath} reached the ${MUGI_MAX_PAGES}-page cap; stopping pagination`);
  return entries;
}

function mugiIsFolderEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return entry.mimeType === 'application/vnd.google-apps.folder' ||
    entry.type === 'folder' ||
    entry.isFolder === true;
}

function mugiIsRootFolderEntry(entry) {
  if (!entry || typeof entry.name !== 'string' || entry.name.length === 0) return false;
  if (mugiIsFolderEntry(entry)) return true;
  // Older worker fixtures/listings omit mimeType; names without a known file
  // extension are folders (matching the historical root filter).
  if (entry.mimeType) return false;
  return !/\.(?:ass|srt|zip|rar|7z|mkv|mp4)$/i.test(entry.name);
}

async function getMugiRootEntries(deadline, budget) {
  const now = Date.now();
  if (mugiRootCache && (now - mugiRootCache.ts) < MUGI_ROOT_TTL_MS) {
    return mugiRootCache.entries;
  }
  const entries = await fetchMugiListing('/0:/', deadline, budget);
  if (!entries) return null;

  const folders = entries.filter(mugiIsRootFolderEntry);
  if (folders.length === 0) {
    console.warn('   ⚠️ Mugi worker root listing returned no folder names');
    return null;
  }
  const safeEntries = folders.map(f => ({ name: f.name, mimeType: f.mimeType }));
  mugiRootCache = { ts: now, entries: safeEntries };
  return safeEntries;
}

function isUnsafeMugiName(name) {
  if (typeof name !== 'string' || name.length === 0) return true;
  if (name.length > MUGI_MAX_NAME_LENGTH) return true;
  return name.includes('/') || name.includes('\\') || name.includes('..');
}

function mugiWorkerFolderPath(segments) {
  return `/0:/${segments.map(segment => encodeURIComponent(segment)).join('/')}/`;
}

function mugiTokenMatches(releaseToken, candidateToken) {
  if (!releaseToken || !candidateToken) return false;
  if (releaseToken === candidateToken) return true;
  if (releaseToken.length < 4 || candidateToken.length < 4) return false;
  return releaseToken.includes(candidateToken) || candidateToken.includes(releaseToken);
}

function scoreMugiFolderName(name, releaseTokens) {
  const tokens = mugiNormalizeTokens(name, '');
  const matchedCount = releaseTokens.filter(t => tokens.some(ct => mugiTokenMatches(t, ct))).length;
  return {
    tokens,
    matchedCount,
    strong: releaseTokens.length > 0 && matchedCount === releaseTokens.length,
  };
}

function mugiSubtitleFiles(entries) {
  return entries
    .filter(f => f && typeof f.name === 'string' && /\.(ass|srt|zip|rar|7z)$/i.test(f.name))
    .filter(f => {
      if (isUnsafeMugiName(f.name)) {
        console.warn(`   ⚠️ Mugi worker: skipping unsafe file name "${f.name}"`);
        return false;
      }
      return true;
    });
}

function selectMugiFileForEpisode(files, targetEpNorm) {
  if (targetEpNorm) {
    const matched = files.filter(f => matchesEpisode(f.name, targetEpNorm));
    return { chosen: matched.length ? pickMugiSubtitleFile(matched) : null, ambiguous: false };
  }
  if (files.length === 0) return { chosen: null, ambiguous: false };
  if (files.length > 1) return { chosen: null, ambiguous: true };
  return { chosen: files[0], ambiguous: false };
}

function buildMugiFileResult(folderSegments, chosen) {
  const folderName = folderSegments[folderSegments.length - 1];
  const encodedFolder = folderSegments.map(segment => encodeURIComponent(segment)).join('/');
  const url = `${MUGI_WORKER_BASE}/0:/${encodedFolder}/${encodeURIComponent(chosen.name)}`;
  if (!url.startsWith(`${MUGI_WORKER_BASE}/0:/`)) {
    console.warn(`   ⚠️ Mugi worker: refusing to build unexpected URL for "${chosen.name}"`);
    return null;
  }
  return {
    url,
    fileName: chosen.name,
    folderName,
    folderPath: folderSegments.slice(),
  };
}

function pickMugiSubtitleFile(files) {
  const byExt = ext => files.find(f => new RegExp(`\\.${ext}$`, 'i').test(f.name));
  // Mugi's 42 MB .ass embeds fonts, so .ass is the right single-file choice.
  return byExt('ass') || byExt('srt') || files.find(f => /\.(?:zip|rar|7z)$/i.test(f.name)) || files[0] || null;
}

async function searchMugiFolderTree(segments, opts) {
  const { releaseTokens, targetEpNorm, deadline, budget, visited, folderStrong } = opts;
  const pathKey = segments.join('\u0000');
  if (visited.has(pathKey)) return { result: null, ambiguous: false };
  visited.add(pathKey);
  if (Date.now() > deadline) {
    console.warn(`   ⚠️ Mugi worker deadline exceeded before candidate "${segments[segments.length - 1]}"`);
    return { result: null, ambiguous: false };
  }

  const entries = await fetchMugiListing(mugiWorkerFolderPath(segments), deadline, budget);
  if (!entries) return { result: null, ambiguous: false };
  const files = mugiSubtitleFiles(entries);

  const childFolders = entries
    .filter(entry => mugiIsFolderEntry(entry) && typeof entry.name === 'string' && entry.name.length > 0)
    .filter(entry => {
      if (isUnsafeMugiName(entry.name)) {
        console.warn(`   ⚠️ Mugi worker: skipping unsafe folder name "${entry.name}"`);
        return false;
      }
      return true;
    })
    .map(entry => {
      const score = scoreMugiFolderName(entry.name, releaseTokens);
      return { name: entry.name, ...score };
    })
    .filter(child => child.matchedCount > 0);
  const byExtraTokens = (a, b) => (a.tokens.length - b.tokens.length) || a.name.localeCompare(b.name);
  const strongChildren = childFolders.filter(child => child.strong).sort(byExtraTokens);
  const weakChildren = childFolders
    .filter(child => !child.strong)
    .sort((a, b) => (b.matchedCount - a.matchedCount) || byExtraTokens(a, b));

  // A strong folder's own title identifies the release; its direct subtitle
  // files are authoritative. A weak container (e.g. "Monogatari Series" for
  // "Wazamonogatari") descends into matching children first so a loose batch
  // zip in the parent never shadows the exact nested release folder.
  if (folderStrong) {
    const selection = selectMugiFileForEpisode(files, targetEpNorm);
    if (selection.chosen) {
      const result = buildMugiFileResult(segments, selection.chosen);
      if (result) return { result, ambiguous: false };
    }
    if (selection.ambiguous) {
      console.warn(`   ⚠️ Mugi worker: multiple subtitle files in "${segments[segments.length - 1]}" with no target episode; ambiguous`);
      return { result: null, ambiguous: true };
    }
  }

  if (segments.length < MUGI_MAX_TREE_DEPTH) {
    for (const child of [...strongChildren, ...weakChildren]) {
      const res = await searchMugiFolderTree([...segments, child.name], {
        ...opts,
        folderStrong: child.strong,
      });
      if (res.result || res.ambiguous) return res;
    }
  }

  if (!folderStrong && releaseTokens.length > 0) {
    const strongLoose = files.filter(file => scoreMugiFolderName(file.name, releaseTokens).strong);
    if (strongLoose.length > 0) {
      const selection = selectMugiFileForEpisode(strongLoose, targetEpNorm);
      if (selection.chosen) {
        const result = buildMugiFileResult(segments, selection.chosen);
        if (result) return { result, ambiguous: false };
      }
      if (selection.ambiguous) return { result: null, ambiguous: true };
    }
  }

  return { result: null, ambiguous: false };
}

// Resolve a release to a single worker download URL. Never throws: any failure
// logs a specific reason and returns null so the caller can fall through.
export async function resolveMugiSubtitleFromWorker(releaseTitle, targetEp = null) {
  try {
    mugiLastTransportFailed = false;
    if (mugiConsecutiveFailures >= MUGI_BREAKER_THRESHOLD) {
      if (!mugiBreakerWarned) {
        mugiBreakerWarned = true;
        console.warn(`   ⚠️ Mugi worker circuit breaker open after ${mugiConsecutiveFailures} consecutive failures; skipping worker resolution`);
      }
      mugiLastTransportFailed = true;
      return null;
    }

    const deadline = Date.now() + 60_000;
    const targetEpStr = targetEp == null ? '' : String(targetEp);
    const budget = { remaining: MUGI_MAX_LISTING_REQUESTS };

    const releaseTokens = mugiNormalizeTokens(releaseTitle, targetEpStr);
    if (releaseTokens.length === 0) {
      console.warn(`   ⚠️ Mugi worker: title "${releaseTitle}" produced no searchable tokens`);
      return null;
    }

    const rootEntries = await getMugiRootEntries(deadline, budget);
    if (!rootEntries) return null;

    const scoredRoots = rootEntries
      .map(entry => {
        const score = scoreMugiFolderName(entry.name, releaseTokens);
        return { name: entry.name, ...score };
      })
      .filter(candidate => candidate.matchedCount > 0);
    const byScore = (a, b) => {
      const diff = (a.tokens.length - releaseTokens.length) - (b.tokens.length - releaseTokens.length);
      return diff !== 0 ? diff : a.name.localeCompare(b.name);
    };
    const strongRoots = scoredRoots
      .filter(candidate => candidate.strong)
      .sort(byScore)
      .slice(0, MUGI_MAX_CANDIDATES);
    const weakRoots = scoredRoots
      .filter(candidate => !candidate.strong)
      .sort((a, b) => (b.matchedCount - a.matchedCount) || byScore(a, b))
      .slice(0, 3);

    if (strongRoots.length === 0 && weakRoots.length === 0) {
      console.warn(`   ⚠️ Mugi worker: no folder matched "${releaseTitle}" (${releaseTokens.join(' ')})`);
      return null;
    }

    const targetEpNorm = targetEpStr.replace(/^0+/, '') || (targetEpStr === '0' ? '0' : '');
    const visited = new Set();

    for (const candidate of [...strongRoots, ...weakRoots]) {
      if (isUnsafeMugiName(candidate.name)) {
        console.warn(`   ⚠️ Mugi worker: skipping unsafe folder name "${candidate.name}"`);
        continue;
      }
      const res = await searchMugiFolderTree([candidate.name], {
        releaseTokens,
        targetEpNorm,
        deadline,
        budget,
        visited,
        folderStrong: candidate.strong,
      });
      if (res.result) return res.result;
      if (res.ambiguous) return null;
    }

    console.warn(`   ⚠️ Mugi worker: no matching subtitle file in Mugi worker for "${releaseTitle}" ep ${targetEpStr}`);
    return null;
  } catch (e) {
    console.warn(`   ⚠️ Mugi worker fallback failed for "${releaseTitle}": ${e.message}`);
    return null;
  }
}

function normalizeMugiEpisode(targetEp) {
  const targetEpStr = targetEp == null ? '' : String(targetEp);
  return targetEpStr.replace(/^0+/, '') || (targetEpStr === '0' ? '0' : '');
}

function parseMugiWorkerFolderUrl(workerUrl) {
  let parsed;
  try {
    parsed = new URL(workerUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== MUGI_WORKER_HOST ||
      parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }
  if (!parsed.pathname.startsWith('/0:/')) return null;
  const rawSegments = parsed.pathname.slice('/0:/'.length).split('/').filter(s => s.length > 0);
  if (rawSegments.length === 0) return null;
  const decoded = [];
  for (const raw of rawSegments) {
    let segment;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (isUnsafeMugiName(segment)) return null;
    decoded.push(segment);
  }
  const last = decoded[decoded.length - 1];
  const isFile = /\.(?:ass|srt|zip|rar|7z)$/i.test(last);
  return {
    folderSegments: isFile ? decoded.slice(0, -1) : decoded,
    fileName: isFile ? last : null,
  };
}

// Resolve a subtitle from an exact worker folder URL (from an expanded Mugi
// shortener). This is deliberately not gated by the worker circuit breaker:
// the page fallback exists precisely because plain worker resolution failed.
async function resolveMugiWorkerDirectory(workerUrl, targetEp = null, { deadline = Date.now() + 60_000 } = {}) {
  const parsed = parseMugiWorkerFolderUrl(workerUrl);
  if (!parsed) {
    console.warn('   ⚠️ Mugi page fallback: expanded link is not a Mugi worker folder URL');
    return null;
  }
  const targetEpNorm = normalizeMugiEpisode(targetEp);
  if (parsed.fileName) {
    if (targetEpNorm && /\.(?:ass|srt)$/i.test(parsed.fileName) &&
        !matchesEpisode(parsed.fileName, targetEpNorm)) {
      return null;
    }
    const encodedFolder = parsed.folderSegments.map(segment => encodeURIComponent(segment)).join('/');
    const url = `${MUGI_WORKER_BASE}/0:/${encodedFolder}/${encodeURIComponent(parsed.fileName)}`;
    if (!url.startsWith(`${MUGI_WORKER_BASE}/0:/`)) return null;
    return {
      url,
      fileName: parsed.fileName,
      folderName: parsed.folderSegments[parsed.folderSegments.length - 1] || '',
      folderPath: parsed.folderSegments.slice(),
    };
  }
  if (parsed.folderSegments.length === 0) return null;
  const budget = { remaining: MUGI_MAX_LISTING_REQUESTS };
  const entries = await fetchMugiListing(mugiWorkerFolderPath(parsed.folderSegments), deadline, budget);
  if (!entries) return null;
  const files = mugiSubtitleFiles(entries);
  const selection = selectMugiFileForEpisode(files, targetEpNorm);
  if (selection.ambiguous) {
    console.warn('   ⚠️ Mugi page fallback: multiple subtitle files in exact worker folder; ambiguous');
    return null;
  }
  if (!selection.chosen) return null;
  return buildMugiFileResult(parsed.folderSegments, selection.chosen);
}

function isMugiShortenerHost(url) {
  try {
    return new URL(url).hostname.toLowerCase() === MUGI_SHORTENER_HOST;
  } catch {
    return false;
  }
}

// Only the two Mugi-owned https origins may be reached while expanding a
// subtitle link. Anything else (a public lookalike, an internal address or a
// downgraded scheme) is refused BEFORE any request is made to it.
function isAllowedMugiLinkTarget(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password || parsed.port) return false;
  const host = parsed.hostname.toLowerCase();
  return host === MUGI_SHORTENER_HOST || host === MUGI_WORKER_HOST;
}

async function isAllowedMugiLinkTargetResolved(url, sourceUrl, lookup) {
  if (!isAllowedMugiLinkTarget(url)) return false;
  try {
    return await isAllowedMetaRefreshTarget(url, sourceUrl, lookup);
  } catch {
    return false;
  }
}

async function defaultMugiResolveShortLink(linkUrl, { lookup } = {}) {
  if (!isMugiShortenerHost(linkUrl)) {
    return isAllowedMugiLinkTarget(linkUrl) ? linkUrl : null;
  }
  let current = linkUrl;
  for (let hop = 0; hop < 5; hop++) {
    if (!(await isAllowedMugiLinkTargetResolved(current, current, lookup))) {
      console.warn('   ⚠️ Mugi page fallback: refusing unsafe shortener target');
      return null;
    }
    if (!isMugiShortenerHost(current)) return current;

    let location = null;
    try {
      const res = await fetchWithTimeout(current, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': UA },
      }, 15_000);
      if (res && res.status >= 300 && res.status < 400) {
        location = res.headers?.get?.('location') || null;
      }
      try { await res?.body?.cancel?.(); } catch { }
    } catch { }
    if (!location) location = fetchRedirectLocationWithImpersonation(current);
    if (!location) {
      console.warn('   ⚠️ Mugi page fallback: shortener returned no safe redirect');
      return null;
    }
    let next;
    try {
      next = new URL(location, current).toString();
    } catch {
      return null;
    }
    if (!isAllowedMugiLinkTarget(next) ||
        !(await isAllowedMugiLinkTargetResolved(next, current, lookup))) {
      console.warn('   ⚠️ Mugi page fallback: refusing unsafe shortener redirect target');
      return null;
    }
    current = next;
  }
  return null;
}

function extractMugiPageSubtitleLinks(html) {
  if (typeof html !== 'string' || !html) return [];
  let $;
  try {
    $ = cheerio.load(html);
  } catch {
    return [];
  }
  const links = [];
  const isSubtitleHeading = (text) =>
    String(text || '').replace(/\s+/g, ' ').trim().includes('ملف الترجمة');
  $('section').each((_, section) => {
    const heading = $(section).find('h2').first().text();
    if (!isSubtitleHeading(heading)) return;
    $(section).find('a[href]').each((__, anchor) => {
      const href = $(anchor).attr('href');
      if (href && !links.includes(href)) links.push(href);
    });
  });
  return links;
}

function isAllowedMugiPageUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && isMugiHost(url);
  } catch {
    return false;
  }
}

async function resolveMugiSubtitleFromPage(pageUrl, targetEp, options = {}) {
  if (isRecoveryRedirectOption(options.redirect)) return null;
  if (!isAllowedMugiPageUrl(pageUrl)) return null;
  let html = null;
  try {
    html = await mugiPageFetchImpl(pageUrl, { recovery: false });
  } catch (e) {
    console.warn(`   ⚠️ Mugi page fallback fetch failed: ${e.message}`);
    return null;
  }
  if (html && typeof html === 'object' && typeof html.html === 'string') html = html.html;
  if (typeof html !== 'string' || !html) return null;

  const links = extractMugiPageSubtitleLinks(html);
  if (links.length === 0) {
    console.warn('   ⚠️ Mugi page fallback: subtitle section link not found');
    return null;
  }
  for (const href of links) {
    const absolute = normaliseLinkUrl(href, pageUrl);
    if (!absolute || !isAllowedMugiLinkTarget(absolute)) continue;
    let expanded = null;
    try {
      expanded = await mugiShortLinkResolverImpl(absolute, { lookup: options.lookup });
    } catch (e) {
      console.warn(`   ⚠️ Mugi page fallback shortener failed: ${e.message}`);
      continue;
    }
    if (!expanded) continue;
    const resolved = await resolveMugiWorkerDirectory(expanded, targetEp);
    if (resolved) return resolved;
  }
  return null;
}

const CELESTIAL_INDEX_BASE = 'https://subs.celestial-dragons.com/0:/';
const CELESTIAL_SEARCH_URL = 'https://subs.celestial-dragons.com/0:search';
const CELESTIAL_FALLBACK_URL = 'https://subs.celestial-dragons.com/0:fallback';
const CELESTIAL_CATEGORY_FOLDERS = ['الأعمال الحالية', 'الأعمال المكتملة'];
const CELESTIAL_TIMEOUT_MS = 15_000;
const CELESTIAL_LISTING_TTL_MS = 120_000;
const CELESTIAL_MAX_PAGES = 5;
const CELESTIAL_MAX_JSON_BYTES = 2_000_000;
const CELESTIAL_MAX_NAME_LENGTH = 1_024;
const CELESTIAL_MAX_CACHE_ENTRIES = 32;
const CELESTIAL_MAX_TREE_FOLDERS = 12;
const CELESTIAL_MAX_TREE_DEPTH = 2;
const CELESTIAL_BREAKER_THRESHOLD = 3;
const CELESTIAL_BREAKER_COOLDOWN_MS = 60_000;

let celestialFetchImpl = (...args) => globalThis.fetch(...args);
const celestialListingCache = new Map();
let celestialConsecutiveFailures = 0;
let celestialBreakerOpenedAt = 0;
let celestialBreakerWarned = false;

export function isCelestialHost(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'celestial-dragons.com' || host.endsWith('.celestial-dragons.com');
  } catch {
    return false;
  }
}

export function isCelestialIndexHost(url) {
  try {
    return new URL(url).hostname.toLowerCase() === 'subs.celestial-dragons.com';
  } catch {
    return false;
  }
}

const ANIMESAN_SITE_BASE = 'https://www.anime-san.com';
const ANIMESAN_MAIN_HOSTS = new Set(['www.anime-san.com', 'anime-san.com']);
const ANIMESAN_DDL_HOST = 'ddl.anime-san.com';
const ANIMESAN_MAX_JSON_BYTES = 2_000_000;
const ANIMESAN_SESSION_TTL_MS = 2 * 60 * 60 * 1000;

function siteSiblingHosts(siteBase) {
  try {
    const host = new URL(siteBase).hostname.toLowerCase();
    const bare = host.replace(/^www\./, '');
    return new Set([host, bare, `www.${bare}`]);
  } catch {
    return null;
  }
}

export function isAnimeSanHost(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'anime-san.com' || host.endsWith('.anime-san.com');
  } catch {
    return false;
  }
}

export function isAnimeSanDdlHost(url) {
  try {
    const target = new URL(url);
    return target.protocol === 'https:' &&
      target.hostname.toLowerCase() === ANIMESAN_DDL_HOST &&
      target.port === '' && !target.username && !target.password;
  } catch {
    return false;
  }
}

export function __setCelestialFetchImpl(fn) {
  celestialFetchImpl = fn;
}

export function __resetCelestialIndexState() {
  celestialListingCache.clear();
  celestialConsecutiveFailures = 0;
  celestialBreakerOpenedAt = 0;
  celestialBreakerWarned = false;
  celestialFetchImpl = (...args) => globalThis.fetch(...args);
}

function isSafeCelestialName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= CELESTIAL_MAX_NAME_LENGTH &&
    !/[\/\\\0-\x1f]/.test(name) && !name.includes('..');
}

function isCelestialFolderEntry(entry) {
  return entry?.mimeType === 'application/vnd.google-apps.folder' || entry?.type === 'folder' || entry?.isFolder === true;
}

function isPureCelestialFontName(name) {
  return /(?:^|[_\s.\[\]-])fonts?(?=[_\s.\[\]-]|$)|(?:^|[_\s.\[\]-])(?:ال)?خطوط(?=[_\s.\[\]-]|$)/i.test(name) && !/(?:sub|ترجم)/i.test(name);
}

function celestialPeriodNumber(value) {
  const raw = String(value).toLowerCase();
  const roman = { ii: 2, iii: 3, iv: 4, v: 5, vi: 6 };
  return /^\d+$/.test(raw) ? Number(raw) : (roman[raw] || null);
}

// ONE range matcher shared by the title-token normalizer and the batch-range
// extraction. It mirrors extractExplicitEpisodeRange's semantics — "04 ~ 06",
// "04 – 06", "04 - 06", "04 to 06", start < end, span cap, resolution guards,
// S/Season period guard — and adds the Part/Cour period guard. A period marker
// followed by an episode ("Part 2 - 07", "Season 2 - 07", "S2 - 07") is NEVER
// a range.
function celestialRangeMatch(input) {
  const text = String(input ?? '');
  const re = /(\d{1,4})\s*(?:[-~–—]|\bto\b)\s*(\d{1,4})/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    // A rejected candidate may CONSUME the start of the real range ("Part 2 -
    // 04 — 06": the "2 - 04" match eats the "04"). Resume one character after
    // its start so overlapping candidates are still seen.
    const next = () => { re.lastIndex = m.index + 1; };
    const start = parseInt(m[1], 10);
    const end = parseInt(m[2], 10);
    if (!Number.isFinite(start) || !Number.isFinite(end)) { next(); continue; }
    if (!(start < end)) { next(); continue; }
    if (end - start > CLOUD_RANGE_MAX_SPAN) { next(); continue; }
    const head = text.slice(0, m.index) + m[1];
    if (/(?:S\d{1,2}|Season\s*\d{1,2}|Season)\s*$/i.test(head)) { next(); continue; }
    if (/(?:Part|Cour)\s*\d{1,2}\s*$/i.test(head)) { next(); continue; }
    if (/\dp/i.test(m[0])) { next(); continue; }
    if (/^\s*p/i.test(text.slice(m.index + m[0].length))) { next(); continue; }
    const range = [];
    for (let ep = start; ep <= end; ep++) range.push(String(ep));
    return { index: m.index, length: m[0].length, range };
  }
  return null;
}

function celestialNormalizeTokens(input, targetEp = '') {
  let s = String(input ?? '');
  s = s.replace(/https?:\/\/[^\s]+/gi, ' ');
  s = s.replace(/\[[^\]]*\]/g, ' ');
  s = s.replace(/\([^)]*\)/g, ' ');
  // An explicit episode RANGE ("04 ~ 06", "04 – 06", "04 - 06", "04 to 06")
  // is metadata, not a title token: keeping its endpoints made a batch release
  // fail to match its own series folder unless AniList canonicalization
  // happened to save it. The shared matcher keeps "Part 2 - 07" / "Season 2 -
  // 07" / "S2 - 07" intact (period + episode, never a range).
  const rangeMatch = celestialRangeMatch(s);
  const rangeFollowedByEnd = rangeMatch
    ? /^\s*[-–—]?\s*(?:end|final)\b\s*$/i.test(s.slice(rangeMatch.index + rangeMatch.length))
    : false;
  if (rangeMatch) {
    s = `${s.slice(0, rangeMatch.index)} ${s.slice(rangeMatch.index + rangeMatch.length)}`;
    if (rangeFollowedByEnd) {
      s = s.replace(/\s*[-–—]?\s*(?:end|final)\b\s*$/i, ' ');
    }
  }
  s = s.replace(/\bep(?:isode)?\s*\.?\s*\d{1,4}(?:v\d+)?(?:\s+(?:end|final))?\b/gi, ' ');
  s = s.replace(/\bs\d{1,2}e(?:p(?:isode)?)?\s*\d{1,4}(?:\s+(?:end|final))?\b/gi, (_, season) => ` season${season} `);
  s = s.replace(/\b(?:part|cour)\s*(\d{1,2}|ii|iii|iv|v|vi)\b/gi, (_, value) => {
    const number = celestialPeriodNumber(value);
    return number == null ? ' ' : ` part${number} `;
  });
  s = s.replace(/\b(\d{1,2})(?:st|nd|rd|th)\s*(?:part|cour)\b/gi, (_, value) => ` part${Number(value)} `);
  s = s.replace(/\bseason\s*(\d{1,2}|ii|iii|iv|v|vi)\b/gi, (_, value) => {
    const number = celestialPeriodNumber(value);
    return number == null ? ' ' : ` season${number} `;
  });
  s = s.replace(/\b(\d{1,2})(?:st|nd|rd|th)\s+season\b/gi, (_, value) => ` season${Number(value)} `);
  s = s.replace(/\bs(\d{1,2})\b/gi, (_, value) => ` season${Number(value)} `);
  // Strip trailing dash+episode ("– 12", "– 12 END") or bare "12 END" AFTER
  // period markers compact so "Part 2"/"Season 2" stay intact while finale tags
  // never poison series folder matching.
  s = s.replace(/(?:\s+[-–—]\s*\d{1,4}(?:\s*v\d+)?(?:\s+(?:end|final))?|\s+\d{1,4}(?:\s*v\d+)?\s+(?:end|final))\s*$/i, ' ');
  s = s.replace(/\b((?:part|season)\d{1,2})\s+(?:end|final)\s*$/i, '$1');
  s = s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ');
  const tokens = s.split(/\s+/).filter(Boolean);
  const epNorm = String(targetEp).replace(/^0+/, '') || (String(targetEp) === '0' ? '0' : '');
  const fileTokenRegex = /^(?:1080p|720p|480p|2160p|4k|bd|bdrip|web-?dl|web|hevc|h264|x264|x265|aac|flac|mkv|mp4|ass|srt)$/;
  return tokens.filter(token => {
    if (/(?:19|20)\d{2}/.test(token)) return false;
    if (epNorm && (token.replace(/^0+/, '') || '0') === epNorm) return false;
    if (token === 'episode' || token === 'ep' || token === 'e') return false;
    if (fileTokenRegex.test(token)) return false;
    if (/^(?:part|cour|season)$/.test(token)) return false;
    if (token.length === 1) return false;
    return true;
  });
}

function celestialPeriodMarker(input) {
  return celestialNormalizeTokens(input).find(token => /^(?:part|season)\d{1,2}$/.test(token)) || null;
}

// The episode RANGE of a batch title: the range celestialRangeMatch already
// accepted. Never re-parsed by a second parser — a preceding "Part 2 -" text
// must not shift the result to a different (period) range.
function celestialBatchRange(releaseTitle) {
  return celestialRangeMatch(releaseTitle)?.range ?? [];
}

// Test-only views of the shared range semantics (same convention as the other
// __ helpers below).
export function __celestialBatchRange(releaseTitle) {
  return celestialBatchRange(releaseTitle);
}

export function __celestialRangeMatch(releaseTitle) {
  return celestialRangeMatch(releaseTitle);
}

function celestialChildUrl(parentUrl, name) {
  if (!isSafeCelestialName(name)) return null;
  const base = parentUrl.endsWith('/') ? parentUrl : parentUrl + '/';
  return `${base}${encodeURIComponent(name)}/`;
}

function celestialSearchQuery(tokenSets) {
  for (const tokens of tokenSets) {
    const query = tokens
      .filter(token => !/^(?:part|season)\d{1,2}$/.test(token))
      .join(' ')
      .slice(0, 200)
      .trim();
    if (query) return query;
  }
  return '';
}

function isSafeCelestialFolderId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

function recordCelestialFailure(message) {
  celestialConsecutiveFailures++;
  if (celestialConsecutiveFailures === CELESTIAL_BREAKER_THRESHOLD) celestialBreakerOpenedAt = Date.now();
  console.warn(`   ⚠️ Celestial index: ${logSafe(message)}`);
}

async function fetchCelestialListing(directoryUrl, options = {}) {
  const now = Date.now();
  const cacheKey = options.cacheKey || directoryUrl;
  const cached = celestialListingCache.get(cacheKey);
  if (cached && now - cached.ts < CELESTIAL_LISTING_TTL_MS) return cached.entries;

  const deadline = options.deadline || Date.now() + 60_000;
  const timeoutMs = options.timeoutMs || CELESTIAL_TIMEOUT_MS;
  const validateUrl = options.validateUrl || isStaticSafeUrl;
  const lookup = options.lookup || dnsLookup;
  const fetchImpl = options.fetchImpl || celestialFetchImpl;
  const recoveryMode = isRecoveryRedirectOption(options.redirect);
  const searchQuery = typeof options.searchQuery === 'string' ? options.searchQuery.trim() : '';
  const folderId = typeof options.folderId === 'string' ? options.folderId : '';
  const requestUrl = searchQuery ? CELESTIAL_SEARCH_URL : (folderId ? CELESTIAL_FALLBACK_URL : directoryUrl);
  const label = options.label || directoryUrl;
  const entries = [];
  const seenNames = new Set();
  let pageToken = null;
  let pageIndex = 0;
  let hasMore = false;

  try {
    for (let page = 0; page < CELESTIAL_MAX_PAGES; page++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        recordCelestialFailure(`deadline exceeded while listing ${label}`);
        return null;
      }
      const body = page === 0
        ? { page_token: null, page_index: 0 }
        : { page_token: pageToken, page_index: pageIndex };
      if (searchQuery) body.q = searchQuery;
      if (folderId) {
        body.id = folderId;
        body.type = 'folder';
      }
      let safe = null;
      try {
        safe = await fetchSafe(requestUrl, {
          sourceUrl: requestUrl,
          method: 'POST',
          body: JSON.stringify(body),
          headers: { 'Content-Type': 'application/json' },
          initialValidator: validateUrl,
          lookup,
          fetchImpl,
          timeoutMs: Math.min(timeoutMs, Math.max(1, remaining)),
          recovery: recoveryMode,
          allowNonOk: true,
        });
      } catch (error) {
        if (recoveryFatalCodeFor(error)) throw error;
      }

      let res = safe?.response;
      if (res && !res.ok) {
        const status = Number(res.status) || 0;
        try { await res.body?.cancel(); } catch { }
        console.warn(`   ⚠️ Celestial index: primary listing returned HTTP ${status} for ${label}`);
        res = null;
      }

      let rawText = '';
      if (res) {
        const declaredLength = Number(res.headers?.get?.('content-length'));
        if (Number.isFinite(declaredLength) && declaredLength > CELESTIAL_MAX_JSON_BYTES) {
          try { await res.body?.cancel(); } catch { }
          recordCelestialFailure(`listing response exceeded the size cap for ${label}`);
          return null;
        }
        if (typeof res.text === 'function') rawText = await res.text();
        else if (typeof res.json === 'function') rawText = JSON.stringify(await res.json());
        else {
          recordCelestialFailure(`listing response was unreadable for ${label}`);
          return null;
        }
      } else {
        const browserRemaining = deadline - Date.now();
        if (browserRemaining <= 0) {
          recordCelestialFailure(`deadline exceeded before browser fallback for ${label}`);
          return null;
        }
        const browserFetchImpl = options.browserFetchImpl || postJsonViaBrowser;
        const browserResult = await browserFetchImpl(requestUrl, {
          body,
          timeoutMs: Math.min(timeoutMs, browserRemaining),
          maxBytes: CELESTIAL_MAX_JSON_BYTES,
        });
        if (!browserResult) {
          recordCelestialFailure(`listing request failed for ${label}`);
          return null;
        }
        const browserStatus = Number(browserResult.status ?? 200);
        if (browserStatus < 200 || browserStatus >= 300) {
          recordCelestialFailure(`browser listing returned HTTP ${browserStatus} for ${label}`);
          return null;
        }
        rawText = String(browserResult.text ?? '');
      }
      if (Buffer.byteLength(rawText, 'utf8') > CELESTIAL_MAX_JSON_BYTES) {
        recordCelestialFailure(`listing response exceeded the size cap for ${label}`);
        return null;
      }

      let json;
      try {
        json = JSON.parse(rawText);
      } catch {
        recordCelestialFailure(`listing response was not valid JSON for ${label}`);
        return null;
      }
      const files = json?.data?.files;
      if (!Array.isArray(files)) {
        recordCelestialFailure(`listing response had no files array for ${label}`);
        return null;
      }

      let added = 0;
      for (const entry of files) {
        if (!entry || !isSafeCelestialName(entry.name)) continue;
        const entryKey = isCelestialFolderEntry(entry) && isSafeCelestialFolderId(entry.id)
          ? `id:${entry.id}`
          : `name:${entry.name}`;
        if (seenNames.has(entryKey)) continue;
        seenNames.add(entryKey);
        entries.push(entry);
        added++;
      }
      if (page > 0 && added === 0) {
        console.warn(`   ⚠️ Celestial index: pagination for ${label} returned no new names on page ${page + 1}; stopping`);
        hasMore = false;
        break;
      }

      const nextToken = json.nextPageToken ?? json.data?.nextPageToken;
      hasMore = Boolean(nextToken && nextToken !== pageToken);
      if (!hasMore) break;
      pageToken = nextToken;
      pageIndex = (json.curPageIndex ?? json.data?.curPageIndex ?? pageIndex) + 1;
    }

    if (hasMore) {
      console.warn(`   ⚠️ Celestial index listing reached the page cap for ${label}`);
    }
    celestialConsecutiveFailures = 0;
    celestialBreakerOpenedAt = 0;
    celestialBreakerWarned = false;
    celestialListingCache.set(cacheKey, { ts: now, entries });
    while (celestialListingCache.size > CELESTIAL_MAX_CACHE_ENTRIES) {
      celestialListingCache.delete(celestialListingCache.keys().next().value);
    }
    return entries;
  } catch (error) {
    if (recoveryFatalCodeFor(error)) throw error;
    recordCelestialFailure(`listing request failed for ${label}: ${error.message}`);
    return null;
  }
}

function celestialTitleTokenSets(releaseTitle, targetEp) {
  const titles = [releaseTitle];
  const canonical = getCachedCanonical(releaseTitle);
  const period = celestialPeriodMarker(releaseTitle);
  if (period) {
    for (const name of [canonical?.sequel?.romaji, canonical?.sequel?.english]) {
      if (name && celestialPeriodMarker(name) === period) titles.push(name);
    }
  } else {
    if (canonical?.romaji) titles.push(canonical.romaji);
    if (canonical?.english) titles.push(canonical.english);
  }
  const sets = [];
  const seen = new Set();
  for (const title of titles) {
    const tokens = celestialNormalizeTokens(title, targetEp || '');
    if (!tokens.length) continue;
    const key = tokens.join(' ');
    if (seen.has(key)) continue;
    seen.add(key);
    sets.push(tokens);
  }
  return sets;
}

function celestialFolderMatch(name, tokenSets) {
  if (!isSafeCelestialName(name)) return null;
  const folderTokens = celestialNormalizeTokens(name, '');
  if (!folderTokens.length) return null;
  for (const tokens of tokenSets) {
    if (tokens.length === 1) {
      if (folderTokens.length === 1 && folderTokens[0] === tokens[0]) return 'exact';
      continue;
    }
    if (tokens.every(token => folderTokens.includes(token))) {
      return folderTokens.length === tokens.length ? 'exact' : 'partial';
    }
  }
  return null;
}

async function findCelestialSeriesFolders(releaseTitle, targetEp, options) {
  const tokenSets = celestialTitleTokenSets(releaseTitle, targetEp);
  if (!tokenSets.length) return [];
  const root = await fetchCelestialListing(CELESTIAL_INDEX_BASE, options);
  if (!root) return [];

  const categoryUrls = new Map();
  for (const entry of root) {
    if (!isCelestialFolderEntry(entry)) continue;
    const category = String(entry.name).trim();
    if (!CELESTIAL_CATEGORY_FOLDERS.includes(category)) continue;
    const url = celestialChildUrl(CELESTIAL_INDEX_BASE, category);
    if (url) categoryUrls.set(category, url);
  }

  const candidates = [];
  const seenUrls = new Set();
  let listedCategory = false;
  for (const category of CELESTIAL_CATEGORY_FOLDERS) {
    const categoryUrl = categoryUrls.get(category);
    if (!categoryUrl) continue;
    const entries = await fetchCelestialListing(categoryUrl, options);
    if (!entries) continue;
    listedCategory = true;
    for (const entry of entries) {
      if (!isCelestialFolderEntry(entry)) continue;
      const match = celestialFolderMatch(entry.name, tokenSets);
      if (!match) continue;
      const url = celestialChildUrl(categoryUrl, entry.name);
      if (!url || seenUrls.has(url)) continue;
      seenUrls.add(url);
      candidates.push({ name: entry.name, url, category, exact: match === 'exact' });
      if (candidates.length > 8) return [];
    }
  }

  if (!candidates.length && listedCategory) {
    const query = celestialSearchQuery(tokenSets);
    if (query) {
      console.log(`   ℹ️ Celestial index: category listing found no series folder; trying GoIndex search for "${logSafe(query)}"`);
      const searchEntries = await fetchCelestialListing(CELESTIAL_SEARCH_URL, {
        ...options,
        searchQuery: query,
        cacheKey: `${CELESTIAL_SEARCH_URL}?q=${encodeURIComponent(query)}`,
        label: 'Celestial search',
      });
      if (searchEntries) {
        const seenFolderIds = new Set();
        for (const entry of searchEntries) {
          if (!isCelestialFolderEntry(entry) || !isSafeCelestialFolderId(entry.id) || seenFolderIds.has(entry.id)) continue;
          seenFolderIds.add(entry.id);
          const match = celestialFolderMatch(entry.name, tokenSets);
          if (!match) continue;
          candidates.push({
            name: entry.name,
            url: CELESTIAL_FALLBACK_URL,
            folderId: entry.id,
            category: 'search',
            exact: match === 'exact',
          });
          if (candidates.length > 8) return [];
        }
        console.log(`   ℹ️ Celestial index: search returned ${searchEntries.length} entries and ${candidates.length} matching folder(s)`);
      }
    }
  }

  const exact = candidates.filter(candidate => candidate.exact);
  if (exact.length === 1) return exact;
  if (!exact.length && candidates.length === 1) return candidates;
  if (exact.length > 1 && exact.every(candidate =>
    candidate.category === 'search' && candidate.name === exact[0].name
  )) return exact;
  if (exact.length > 1 || candidates.length > 1) {
    console.warn(`   ⚠️ Celestial index: ambiguous series folders for ${logSafe(releaseTitle)}`);
  }
  return [];
}

async function scanCelestialFolderTree(rootUrl, options, rootFolderId = null) {
  const queue = [{ url: rootUrl, folderId: rootFolderId, pathNames: [], depth: 0 }];
  const visited = new Set();
  const files = [];
  let foldersFetched = 0;

  while (queue.length && foldersFetched < CELESTIAL_MAX_TREE_FOLDERS) {
    const current = queue.shift();
    const currentKey = current.folderId ? `id:${current.folderId}` : current.url;
    if (visited.has(currentKey)) continue;
    visited.add(currentKey);
    const listingOptions = current.folderId
      ? {
        ...options,
        folderId: current.folderId,
        cacheKey: `${CELESTIAL_FALLBACK_URL}#${encodeURIComponent(current.folderId)}`,
        label: 'Celestial search folder',
      }
      : options;
    const entries = await fetchCelestialListing(current.url, listingOptions);
    foldersFetched++;
    if (!entries) continue;

    for (const entry of entries) {
      if (!isSafeCelestialName(entry.name)) continue;
      if (isCelestialFolderEntry(entry)) {
        if (current.depth >= CELESTIAL_MAX_TREE_DEPTH) continue;
        if (current.folderId && !isSafeCelestialFolderId(entry.id)) continue;
        const childFolderId = current.folderId ? entry.id : null;
        const childUrl = current.folderId ? CELESTIAL_FALLBACK_URL : celestialChildUrl(current.url, entry.name);
        const childKey = childFolderId ? `id:${childFolderId}` : childUrl;
        if (childUrl && childKey && !visited.has(childKey)) {
          queue.push({ url: childUrl, folderId: childFolderId, pathNames: [...current.pathNames, entry.name], depth: current.depth + 1 });
        }
        continue;
      }
      if (/\.(?:ass|srt|zip|rar|7z|ttf|otf)$/i.test(entry.name)) {
        files.push({ entry, directoryUrl: current.url, pathNames: current.pathNames });
      }
    }
  }
  return files;
}

function pickCelestialSubtitle(files, targetEp, batch) {
  const candidates = files.filter(file =>
    /\.(?:ass|srt|zip|rar|7z)$/i.test(file.entry.name) &&
    !isPureCelestialFontName(file.entry.name) &&
    !file.pathNames.some(isPureCelestialFontName)
  );
  let matched = candidates;
  if (targetEp != null && String(targetEp) !== '') {
    matched = candidates.filter(file => matchesEpisode(file.entry.name, String(targetEp)));
  } else if (batch) {
    const archives = candidates.filter(file => /\.(?:zip|rar|7z)$/i.test(file.entry.name));
    const batchArchives = archives.filter(file => /\b\d{1,4}\s*(?:~|–|—|-)\s*\d{1,4}\b|\bbatch\b|\bcomplete\b/i.test(file.entry.name));
    matched = batchArchives.length === 1 ? batchArchives : [];
  } else {
    matched = candidates.length === 1 ? candidates : [];
  }
  if (!matched.length) return null;

  for (const extension of ['ass', 'srt', 'zip', 'rar', '7z']) {
    const extensionMatches = matched.filter(file => new RegExp(`\\.${extension}$`, 'i').test(file.entry.name));
    if (extensionMatches.length === 1) return extensionMatches[0];
  }
  return matched.length === 1 ? matched[0] : null;
}

/**
 * Multi-episode fallback for a batch post whose folder holds ONE .ass/.srt per
 * episode and NO batch archive (Celestial's usual layout). Exactly one file
 * must match every requested episode; a missing episode, a duplicate, or a
 * file claimed by two episodes rejects the WHOLE batch — a partial package is
 * never published. Files outside the requested range are never selected.
 */
function pickCelestialBatchSelection(files, range) {
  if (!Array.isArray(range) || range.length < 2) return null;
  const candidates = files.filter(file =>
    /\.(?:ass|srt)$/i.test(file.entry.name) &&
    !isPureCelestialFontName(file.entry.name) &&
    !file.pathNames.some(isPureCelestialFontName)
  );
  const picked = [];
  const used = new Set();
  for (const ep of range) {
    const matches = candidates.filter(file => matchesEpisode(file.entry.name, String(ep)));
    if (matches.length !== 1) return null;
    const hit = matches[0];
    const key = `${hit.directoryUrl}\u0000${hit.entry.name}`;
    if (used.has(key)) return null;
    used.add(key);
    picked.push(hit);
  }
  return picked.map(file => ({
    name: file.entry.name,
    directUrl: goIndexEntryUrl(file.directoryUrl, file.entry),
  }));
}

function pickCelestialFont(files) {
  const fonts = files.filter(file =>
    /\.(?:zip|rar|7z|ttf|otf)$/i.test(file.entry.name) &&
    (isPureCelestialFontName(file.entry.name) || file.pathNames.some(isPureCelestialFontName))
  );
  const archives = fonts.filter(file => /\.(?:zip|rar|7z)$/i.test(file.entry.name));
  if (archives.length === 1) return archives[0];
  if (fonts.length === 1) return fonts[0];
  return null;
}

export async function resolveCelestialSubtitleFromIndex(releaseTitle, targetEp = null, options = {}) {
  try {
    if (celestialConsecutiveFailures >= CELESTIAL_BREAKER_THRESHOLD) {
      if (Date.now() - celestialBreakerOpenedAt >= CELESTIAL_BREAKER_COOLDOWN_MS) {
        celestialConsecutiveFailures = 0;
        celestialBreakerOpenedAt = 0;
        celestialBreakerWarned = false;
      } else {
        if (!celestialBreakerWarned) {
          celestialBreakerWarned = true;
          console.warn('   ⚠️ Celestial index circuit breaker open after consecutive failures; skipping resolution');
        }
        return null;
      }
    }
    const context = { ...options, deadline: options.deadline || Date.now() + 60_000 };
    const folders = await findCelestialSeriesFolders(releaseTitle, targetEp, context);
    if (!folders.length) return null;
    // A batch post ("04 ~ 06") has no single episode: the range comes from the
    // SAME helper the cloud folder selector uses. The batch ARCHIVE keeps
    // priority; the per-episode fallback only runs when no folder yielded one.
    const range = (options.batch === true && (targetEp == null || String(targetEp) === ''))
      ? celestialBatchRange(releaseTitle)
      : [];
    const batchFallback = range.length > 1;
    const matches = [];
    const batchMatches = [];
    for (const folder of folders) {
      const files = await scanCelestialFolderTree(folder.url, context, folder.folderId || null);
      const subtitle = pickCelestialSubtitle(files, targetEp, options.batch === true);
      if (subtitle) {
        const font = pickCelestialFont(files);
        matches.push({
          url: goIndexEntryUrl(subtitle.directoryUrl, subtitle.entry),
          fontsUrl: font ? goIndexEntryUrl(font.directoryUrl, font.entry) : null,
          fileName: subtitle.entry.name,
          folderName: folder.name,
          category: folder.category,
        });
        continue;
      }
      if (!batchFallback) continue;
      const selection = pickCelestialBatchSelection(files, range);
      if (!selection) continue;
      const font = pickCelestialFont(files);
      batchMatches.push({
        type: 'subtitles',
        files: selection,
        fontsUrl: font ? goIndexEntryUrl(font.directoryUrl, font.entry) : null,
        folderName: folder.name,
        category: folder.category,
        range,
      });
    }
    if (matches.length === 1) return matches[0];
    if (matches.length === 0 && batchMatches.length === 1) return batchMatches[0];
    if (batchFallback && matches.length === 0) {
      console.warn(`   ⚠️ Celestial index: batch ${logSafe(range.join('~'))} is incomplete or ambiguous (need exactly one .ass/.srt per episode)`);
    }
    console.warn(`   ⚠️ Celestial index: no unambiguous subtitle for ${logSafe(releaseTitle)} ep ${logSafe(targetEp ?? '')}`);
    return null;
  } catch (error) {
    if (recoveryFatalCodeFor(error)) throw error;
    console.warn(`   ⚠️ Celestial index resolver failed: ${logSafe(error.message)}`);
    return null;
  }
}

function typedRecoveryError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function fetchWithTimeout(url, options = {}, timeoutMs = HTTP_TIMEOUT_MS) {
  return fetch(url, { ...options, signal: options.signal || AbortSignal.timeout(timeoutMs) })
    .then((res) => {
      // F4: a 3xx on the recovery path must fail LOUDLY — never publish from a
      // page we were redirected to (an SSRF second hop).
      if (options.recovery === true && res.status >= 300 && res.status < 400) {
        throw typedRecoveryError(RECOVERY_CODES.REDIRECT, 'redirect refused on recovery path');
      }
      return res;
    });
}

function isCertificateValidationError(error) {
  const detail = `${error?.code || ''} ${error?.cause?.code || ''} ${error?.message || ''} ${error?.cause?.message || ''}`;
  return /(?:CERT_|UNABLE_TO_VERIFY|SELF_SIGNED|UNTRUSTED)/i.test(detail);
}

function fetchHtmlWithCurl(url, cookieHeader = '') {
  // curl uses the runner's maintained system CA bundle. This is a secure
  // fallback for Rhythm only when Node's bundled CA store rejects its chain.
  const command = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const args = [
    '--fail', '--silent', '--show-error', '--max-time', '60',
    '--user-agent', UA
  ];
  if (cookieHeader) args.push('--cookie', cookieHeader);
  args.push(url);
  return execFileSync(command, args, {
    encoding: 'utf8',
    timeout: 65_000,
    maxBuffer: 10 * 1024 * 1024
  });
}

export function fetchHtmlWithImpersonation(url, cookieHeader = '') {
  try {
    const result = runCfFetchText({
      url,
      cookieHeader,
      timeoutMs: 45_000,
      maxBuffer: 10 * 1024 * 1024,
      scriptPath: path.resolve('scripts/cf_fetch.py'),
    });
    if (result && result.length > 500) {
      return result;
    }
    if (result != null && result.length <= 500) {
      console.warn(`   ⚠️ curl_cffi returned ${result.length} chars for ${url} — likely blocked`);
    }
  } catch (e) {
    console.warn(`   ⚠️ curl_cffi impersonation failed for ${url}:`, e.message);
  }
  return null;
}

// Ask curl_cffi for only the Location of a single 3xx hop. The caller MUST
// validate the returned URL (DNS-aware) before requesting it. Used for Mugi's
// urls.mugi-subs.com shortener when Node fetch is blocked from the runner.
function fetchRedirectLocationWithImpersonation(url) {
  try {
    const result = runCfFetchText({
      url,
      locationOnly: true,
      timeoutMs: 30_000,
      maxBuffer: 8 * 1024,
      scriptPath: path.resolve('scripts/cf_fetch.py'),
    });
    const location = String(result || '').trim();
    return /^https?:\/\//i.test(location) ? location : null;
  } catch {
    return null;
  }
}

class SessionJar {
  constructor() {
    this.cookies = new Map();
    this.cookieMeta = new Map();
  }
  absorb(res, responseUrl = '', allowedHosts = null) {
    let setCookies = [];
    if (typeof res.headers.getSetCookie === 'function') {
      setCookies = res.headers.getSetCookie() || [];
    } else if (res.headers.get('set-cookie')) {
      setCookies = [res.headers.get('set-cookie')];
    }
    for (const line of setCookies) {
      const [pair, ...attributes] = line.split(';').map(part => part.trim());
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const attrs = new Map();
      for (const attribute of attributes) {
        const attrEq = attribute.indexOf('=');
        if (attrEq > 0) attrs.set(attribute.slice(0, attrEq).toLowerCase(), attribute.slice(attrEq + 1));
      }
      const explicitDomain = String(attrs.get('domain') || '').replace(/^\./, '').toLowerCase();
      let responseHost = '';
      try { responseHost = new URL(responseUrl || res.url || '').hostname.toLowerCase(); } catch { }
      let domain = explicitDomain;
      let hostOnly = false;
      let hosts = null;
      if (!domain) {
        domain = responseHost;
        hostOnly = true;
        if (allowedHosts?.has?.(responseHost)) hosts = allowedHosts;
      } else if (!responseHost || (responseHost !== domain && !responseHost.endsWith(`.${domain}`))) {
        continue;
      }
      const maxAge = Number(attrs.get('max-age'));
      const expires = Date.parse(attrs.get('expires') || '');
      this.cookies.set(name, value);
      this.cookieMeta.set(name, {
        domain,
        hostOnly,
        hosts,
        path: String(attrs.get('path') || '/'),
        secure: attrs.has('secure'),
        expiresAt: Number.isFinite(maxAge) ? Date.now() + maxAge * 1000 : (Number.isFinite(expires) ? expires : 0),
      });
    }
  }
  header() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  headerFor(targetUrl) {
    let target;
    try { target = new URL(targetUrl); } catch { return ''; }
    const host = target.hostname.toLowerCase();
    const requestPath = target.pathname || '/';
    const now = Date.now();
    const pairs = [];
    for (const [name, value] of this.cookies) {
      const meta = this.cookieMeta.get(name);
      if (!meta?.domain) continue;
      if (meta.hostOnly) {
        const matchedHost = meta.hosts ? meta.hosts.has(host) : host === meta.domain;
        if (!matchedHost) continue;
      } else if (host !== meta.domain && !host.endsWith(`.${meta.domain}`)) {
        continue;
      }
      if (meta.secure && target.protocol !== 'https:') continue;
      if (meta.expiresAt && meta.expiresAt <= now) continue;
      const cookiePath = meta.path || '/';
      const pathMatches = cookiePath === '/' || requestPath === cookiePath ||
        requestPath.startsWith(cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`);
      if (pathMatches) pairs.push(`${name}=${value}`);
    }
    return pairs.join('; ');
  }
}

const siteSessions = new Map();
const SESSION_TTL = 2 * 60 * 60 * 1000; // Refresh session cookie every 2 hours
const FAILED_LOGIN_RETRY_COOLDOWN = 5 * 60 * 1000;

const MANUAL_COOKIE_SITES = [
  { id: 'revive', match: 'revivesubs', env: 'REVIVE_COOKIE' },
  { id: 'celestial', match: 'celestial-dragons', env: 'CELESTIAL_COOKIE' },
  { id: 'animesan', match: 'anime-san', env: 'ANIMESAN_COOKIE' },
];

function applyManualCookies(jar, rawCookie, siteBase) {
  const hosts = siteSiblingHosts(siteBase);
  let domain = '';
  try { domain = new URL(siteBase).hostname.toLowerCase(); } catch { }
  for (const pair of String(rawCookie).split(';')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!name) continue;
    jar.cookies.set(name, value);
    if (domain) {
      jar.cookieMeta.set(name, { domain, hostOnly: true, hosts, path: '/', secure: true, expiresAt: 0 });
    }
  }
}

// G1: on the recovery path login GETs must not follow redirects — SessionJar.header() is not domain-scoped, so a 3xx target's cookies would be absorbed and sent as Cookie to the page. Normal callers (undefined redirect) are byte-identical.
async function ensureSiteSession(siteConfig, { redirect, fetchImpl = fetchWithTimeout } = {}) {
  if (!siteConfig) return null;
  const now = Date.now();
  const cached = siteSessions.get(siteConfig.id);
  if (cached && (now - cached.created < SESSION_TTL)) {
    return cached.jar;
  }
  const jar = new SessionJar();

  // 0. Manual cookies from environment / GitHub Secrets (bypasses Turnstile / reCAPTCHA / challenge)
  const manualRule = MANUAL_COOKIE_SITES.find(rule =>
    siteConfig.id === rule.id || (siteConfig.base && siteConfig.base.includes(rule.match))
  );
  if (manualRule) {
    const rawCookie = process.env[manualRule.env];
    if (rawCookie) {
      console.log(`   🔑 Using manual ${manualRule.env} for ${siteConfig.name}`);
      applyManualCookies(jar, rawCookie, siteConfig.base);
      siteSessions.set(siteConfig.id, { jar, created: now });
      return jar;
    }
  }

  if (!siteConfig.user || !siteConfig.pass) return null;

  const wpHosts = siteSiblingHosts(siteConfig.base);

  // 1. Check if site is Laravel / Custom Auth (e.g. Revive Subs)
  if (siteConfig.id === 'revive' || (siteConfig.base && siteConfig.base.includes('revivesubs'))) {
    try {
      const getRes = await fetchImpl(`${siteConfig.base}/login`, {
        headers: { 'User-Agent': UA },
        ...(redirect ? { redirect } : {})
      });
      jar.absorb(getRes, getRes.url || `${siteConfig.base}/login`, wpHosts);
      const html = await getRes.text();
      const $ = cheerio.load(html);
      const token = $('meta[name="csrf-token"]').attr('content') || $('input[name="_token"]').val();

      // Revive protects its login with Cloudflare Turnstile.  A GitHub Actions
      // runner cannot legitimately complete an interactive challenge, so a
      // password-only POST is guaranteed to be rejected even when the
      // credentials are valid.  Keep the anonymous session (public posts may
      // still be readable) and let the caller try the next URL in a joint post.
      if ($('input[name="cf-turnstile-response"]').length) {
        console.warn(`Login to ${siteConfig.name} requires Cloudflare Turnstile; skipping automated login and using public pages only.`);
        siteSessions.set(siteConfig.id, { jar, created: now });
        return jar;
      }

      const params = new URLSearchParams();
      if (token) params.append('_token', token);
      params.append('email', siteConfig.user);
      params.append('password', siteConfig.pass);
      params.append('remember', 'on');

      const postRes = await fetchImpl(`${siteConfig.base}/login`, {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Cookie': jar.header(),
          'Referer': `${siteConfig.base}/login`
        },
        body: params.toString(),
        redirect: 'manual'
      });
      jar.absorb(postRes, postRes.url || `${siteConfig.base}/login`, wpHosts);
      siteSessions.set(siteConfig.id, { jar, created: now });
      return jar;
    } catch (e) {
      console.warn(`Login to Laravel site ${siteConfig.name} failed:`, e.message);
      siteSessions.set(siteConfig.id, { jar, created: now - SESSION_TTL + FAILED_LOGIN_RETRY_COOLDOWN });
      return jar;
    }
  }

  // 2. Standard WordPress Authentication (Rhythm, LazySano, Anime-San, Celestial)
  let loggedIn = false;
  try {
    const wpInit = await fetchImpl(`${siteConfig.base}/wp-login.php`, {
      headers: { 'User-Agent': UA },
      ...(redirect ? { redirect } : {})
    });
    jar.absorb(wpInit, wpInit.url || `${siteConfig.base}/wp-login.php`, wpHosts);

    const params = new URLSearchParams({
      log: siteConfig.user,
      pwd: siteConfig.pass,
      rememberme: 'forever',
      'wp-submit': 'Log In',
      testcookie: '1',
      redirect_to: `${siteConfig.base}/`
    });

    const res = await fetchImpl(`${siteConfig.base}/wp-login.php`, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Cookie': jar.header(),
        'Referer': `${siteConfig.base}/wp-login.php`
      },
      body: params.toString(),
      redirect: 'manual'
    });
    jar.absorb(res, res.url || `${siteConfig.base}/wp-login.php`, wpHosts);
    loggedIn = [...jar.cookies.keys()].some(name => /^wordpress_(?:sec_|logged_in_)/i.test(name));
    if (!loggedIn) {
      console.warn(`Login to WordPress site ${siteConfig.name} was not accepted; protected posts cannot be read.`);
    }
  } catch (e) {
    console.warn(`Login to WordPress site ${siteConfig.name} failed:`, e.message);
  }
  const requiresAuth = siteConfig.id === 'animesan' || (siteConfig.base && siteConfig.base.includes('anime-san'));
  if (!loggedIn && requiresAuth) {
    siteSessions.set(siteConfig.id, { jar: null, created: now - SESSION_TTL + FAILED_LOGIN_RETRY_COOLDOWN });
    return null;
  }
  siteSessions.set(siteConfig.id, {
    jar,
    created: loggedIn ? now : now - SESSION_TTL + FAILED_LOGIN_RETRY_COOLDOWN,
  });
  return jar;
}

let animeSanFetchImpl = (...args) => globalThis.fetch(...args);
const animeSanDdlSessions = new Map();

export function __setAnimeSanFetchImpl(fn) {
  animeSanFetchImpl = fn;
}

export function __resetAnimeSanIndexState() {
  animeSanDdlSessions.clear();
  animeSanFetchImpl = (...args) => globalThis.fetch(...args);
}

function mergeCookieHeaders(...headers) {
  const cookies = new Map();
  for (const header of headers) {
    for (const pair of String(header || '').split(';')) {
      const eq = pair.indexOf('=');
      if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  return [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

function animeSanPostSlug(pageUrl) {
  try {
    const segment = new URL(pageUrl).pathname.split('/').filter(Boolean).pop() || '';
    const slug = decodeURIComponent(segment).replace(/\.html?$/i, '');
    return /^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(slug) ? slug : null;
  } catch {
    return null;
  }
}

function animeSanSubtitleFolders(post) {
  const groups = post?.acf?.softsub_and_hardsub;
  const list = Array.isArray(groups) ? groups : (groups ? [groups] : []);
  const folders = [];
  const seen = new Set();
  for (const group of list) {
    const raw = group?.sub_url;
    if (!isAnimeSanDdlHost(raw)) continue;
    try {
      const url = new URL(raw);
      if (url.protocol !== 'https:' || url.username || url.password) continue;
      const key = url.toString();
      if (!seen.has(key)) {
        seen.add(key);
        folders.push(url);
      }
    } catch { }
  }
  return folders;
}

async function fetchAnimeSanPost(pageUrl, wpJar, options) {
  const slug = animeSanPostSlug(pageUrl);
  if (!slug) return null;
  const restUrl = `${ANIMESAN_SITE_BASE}/wp-json/wp/v2/anime?slug=${encodeURIComponent(slug)}&_fields=slug,acf`;
  const safe = await fetchSafe(restUrl, {
    sourceUrl: restUrl,
    headers: { Accept: 'application/json' },
    cookieHeader: wpJar?.headerFor(restUrl) || '',
    initialValidator: options.validateUrl,
    lookup: options.lookup,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    recovery: isRecoveryRedirectOption(options.redirect),
    allowNonOk: true,
  });
  const res = safe?.response;
  if (!res?.ok) {
    if (res) {
      try { await res.body?.cancel(); } catch { }
      console.warn(`   ⚠️ Anime-San metadata returned HTTP ${res.status}`);
    }
    return null;
  }
  const declaredLength = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > ANIMESAN_MAX_JSON_BYTES) {
    try { await res.body?.cancel(); } catch { }
    return null;
  }
  const raw = await res.text();
  if (Buffer.byteLength(raw, 'utf8') > ANIMESAN_MAX_JSON_BYTES) return null;
  let posts;
  try { posts = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(posts)) return null;
  return posts.find(post => post?.slug === slug) || null;
}

async function fetchAnimeSanHtmlFolders(pageUrl, wpJar, options) {
  const safe = await fetchSafe(pageUrl, {
    sourceUrl: pageUrl,
    headers: { Accept: 'text/html' },
    cookieHeader: wpJar?.headerFor(pageUrl) || '',
    initialValidator: options.validateUrl,
    lookup: options.lookup,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    recovery: isRecoveryRedirectOption(options.redirect),
    allowNonOk: true,
  });
  const res = safe?.response;
  if (!res?.ok) {
    if (res) {
      try { await res.body?.cancel(); } catch { }
      console.warn(`   ⚠️ Anime-San work page returned HTTP ${res.status}`);
    }
    return [];
  }
  const declaredLength = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > ANIMESAN_MAX_JSON_BYTES) {
    try { await res.body?.cancel(); } catch { }
    return [];
  }
  const html = await res.text();
  if (Buffer.byteLength(html, 'utf8') > ANIMESAN_MAX_JSON_BYTES) return [];
  const $ = cheerio.load(html);
  const folders = [];
  const seen = new Set();
  for (const element of $('a[href]').toArray()) {
    try {
      const link = new URL($(element).attr('href'), pageUrl);
      if (link.protocol !== 'https:' || link.port || link.username || link.password || !ANIMESAN_MAIN_HOSTS.has(link.hostname.toLowerCase())) continue;
      if (!link.pathname.startsWith('/go-ddl/')) continue;
      const ddl = new URL(`https://${ANIMESAN_DDL_HOST}/${link.pathname.slice('/go-ddl/'.length)}${link.search}`);
      if (!isAnimeSanDdlHost(ddl.toString())) continue;
      const key = ddl.toString();
      if (!seen.has(key)) {
        seen.add(key);
        folders.push(ddl);
      }
    } catch { }
  }
  return folders;
}

async function ensureAnimeSanDdlSession(siteConfig, wpJar, directoryUrl, options) {
  const cacheKey = 'animesan';
  const cached = animeSanDdlSessions.get(cacheKey);
  if (cached && Date.now() - cached.created < ANIMESAN_SESSION_TTL_MS) return cached;
  if (!wpJar || !isAnimeSanDdlHost(directoryUrl)) return null;
  if (isRecoveryRedirectOption(options.redirect)) {
    throw typedRecoveryError(RECOVERY_CODES.FETCH_UNSAFE, 'Anime-San DDL session bridge refused on recovery path');
  }

  const directory = new URL(directoryUrl);
  const directoryPath = directory.pathname.endsWith('/') ? directory.pathname : `${directory.pathname}/`;
  const bridgeUrl = `${ANIMESAN_SITE_BASE}/go-ddl/${directoryPath.replace(/^\/+/, '')}${directory.search}`;
  const ddlJar = new SessionJar();
  const fetchImpl = options.fetchImpl || animeSanFetchImpl;
  const timeoutMs = options.timeoutMs || HTTP_TIMEOUT_MS;
  let currentUrl = bridgeUrl;
  let previousUrl = options.sourcePageUrl || ANIMESAN_SITE_BASE;
  let lastBridgeUrl = bridgeUrl;

  for (let hop = 0; hop < 5; hop++) {
    const target = new URL(currentUrl);
    const isBridge = ANIMESAN_MAIN_HOSTS.has(target.hostname.toLowerCase()) && target.pathname.startsWith('/go-ddl/');
    if (target.protocol !== 'https:' || target.port || target.username || target.password) return null;
    if (!isBridge && !isAnimeSanDdlHost(target.toString())) return null;
    let allowed = false;
    try {
      allowed = options.validateUrl
        ? await options.validateUrl(currentUrl, currentUrl)
        : await isAllowedMetaRefreshTarget(currentUrl, currentUrl, options.lookup || dnsLookup);
    } catch { allowed = false; }
    if (!allowed) return null;
    if (isBridge) lastBridgeUrl = currentUrl;
    const cookieHeader = isBridge
      ? wpJar.headerFor(currentUrl)
      : mergeCookieHeaders(wpJar.headerFor(currentUrl), ddlJar.headerFor(currentUrl));
    const headers = { Accept: 'text/html,application/json', Referer: previousUrl };
    if (cookieHeader) headers.Cookie = cookieHeader;
    if (!isBridge) headers['X-Original-Referer'] = lastBridgeUrl;
    let res;
    try {
      res = await fetchImpl(currentUrl, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      console.warn(`   ⚠️ Anime-San DDL session bridge failed: ${logSafe(error.message)}`);
      return null;
    }
    ddlJar.absorb(res, currentUrl);

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      let nextUrl = null;
      try { nextUrl = location ? new URL(location, currentUrl).toString() : null; } catch { }
      try { await res.body?.cancel(); } catch { }
      if (!nextUrl) return null;
      const next = new URL(nextUrl);
      const nextIsBridge = ANIMESAN_MAIN_HOSTS.has(next.hostname.toLowerCase()) && next.pathname.startsWith('/go-ddl/');
      const nextIsDdl = isAnimeSanDdlHost(nextUrl);
      if (next.protocol !== 'https:' || next.port || next.username || next.password) return null;
      if (!nextIsBridge && !nextIsDdl) return null;
      if (nextIsDdl && next.pathname === '/login') return null;
      previousUrl = currentUrl;
      currentUrl = nextUrl;
      continue;
    }
    try { await res.body?.cancel(); } catch { }
    if (!res.ok) {
      console.warn(`   ⚠️ Anime-San DDL session bridge returned HTTP ${res.status}`);
      return null;
    }
    const session = { wpJar, ddlJar, referer: lastBridgeUrl, created: Date.now() };
    animeSanDdlSessions.set(cacheKey, session);
    return session;
  }
  return null;
}

export function getAnimeSanDdlCookieHeader(targetUrl) {
  const session = animeSanDdlSessions.get('animesan');
  if (!session || !isAnimeSanDdlHost(targetUrl)) return '';
  return mergeCookieHeaders(session.wpJar.headerFor(targetUrl), session.ddlJar.headerFor(targetUrl));
}

async function fetchAnimeSanListing(directoryUrl, session, options) {
  const cookieHeader = mergeCookieHeaders(session.wpJar.headerFor(directoryUrl), session.ddlJar.headerFor(directoryUrl));
  const safe = await fetchSafe(directoryUrl, {
    sourceUrl: directoryUrl,
    method: 'POST',
    body: JSON.stringify({ page_token: null, page_index: 0 }),
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Referer: session.referer,
      'X-Original-Referer': session.referer,
    },
    cookieHeader,
    initialValidator: options.validateUrl,
    lookup: options.lookup,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    recovery: isRecoveryRedirectOption(options.redirect),
    allowNonOk: true,
  });
  const res = safe?.response;
  if (!res?.ok) {
    if (res) {
      if (res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400)) {
        animeSanDdlSessions.delete('animesan');
      }
      try { await res.body?.cancel(); } catch { }
      console.warn(`   ⚠️ Anime-San DDL listing returned HTTP ${res.status}`);
    }
    return null;
  }
  const declaredLength = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > ANIMESAN_MAX_JSON_BYTES) {
    try { await res.body?.cancel(); } catch { }
    return null;
  }
  const raw = await res.text();
  if (Buffer.byteLength(raw, 'utf8') > ANIMESAN_MAX_JSON_BYTES) return null;
  const json = JSON.parse(raw);
  const files = json?.data?.files;
  return Array.isArray(files) ? files : null;
}

function isPureAnimeSanFontName(name) {
  return /(?:^|[_\s.\[\]-])fonts?(?=[_\s.\[\]-]|$)|(?:^|[_\s.\[\]-])خطوط(?=[_\s.\[\]-]|$)/i.test(name) && !/(?:sub|ترجم)/i.test(name);
}

function pickAnimeSanSubtitle(files, targetEp, batch) {
  const candidates = files.filter(file =>
    typeof file?.name === 'string' &&
    /\.(?:ass|srt|zip|rar|7z)$/i.test(file.name) &&
    !isPureAnimeSanFontName(file.name)
  );
  let matched = [];
  if (targetEp != null && String(targetEp) !== '') {
    matched = candidates.filter(file => matchesEpisode(file.name, String(targetEp)));
  } else if (batch) {
    const archives = candidates.filter(file => /\.(?:zip|rar|7z)$/i.test(file.name));
    const batchArchives = archives.filter(file => /\b\d{1,4}\s*(?:~|–|—|-)\s*\d{1,4}\b|\bbatch\b|\bcomplete\b/i.test(file.name));
    matched = batchArchives.length === 1 ? batchArchives : [];
  } else {
    matched = candidates.length === 1 ? candidates : [];
  }
  if (!matched.length) return null;
  for (const extension of ['ass', 'srt', 'zip', 'rar', '7z']) {
    const extensionMatches = matched.filter(file => new RegExp(`\\.${extension}$`, 'i').test(file.name));
    if (extensionMatches.length === 1) return extensionMatches[0];
  }
  return matched.length === 1 ? matched[0] : null;
}

function pickAnimeSanFont(files) {
  const fonts = files.filter(file =>
    typeof file?.name === 'string' &&
    /\.(?:zip|rar|7z|ttf|otf)$/i.test(file.name) &&
    isPureAnimeSanFontName(file.name)
  );
  const archives = fonts.filter(file => /\.(?:zip|rar|7z)$/i.test(file.name));
  return archives.length === 1 ? archives[0] : (fonts.length === 1 ? fonts[0] : null);
}

export async function resolveAnimeSanSubtitleFromIndex(pageUrl, targetEp = null, releaseTitle = '', siteConfig = null, options = {}) {
  try {
    const config = siteConfig || {
      id: 'animesan',
      name: 'Anime-San',
      base: ANIMESAN_SITE_BASE,
      user: process.env.ANIMESAN_USER || '',
      pass: process.env.ANIMESAN_PASS || '',
    };
    const wpJar = options.sessionJar || await ensureSiteSession(config, {
      redirect: options.redirect,
      fetchImpl: options.loginFetchImpl || options.fetchImpl,
    });
    const post = await fetchAnimeSanPost(pageUrl, wpJar, options);
    let folders = post ? animeSanSubtitleFolders(post) : [];
    if (!folders.length) folders = await fetchAnimeSanHtmlFolders(pageUrl, wpJar, options);
    if (!folders.length) {
      console.warn(`   ⚠️ Anime-San metadata has no DDL subtitle folder for ${logSafe(releaseTitle || pageUrl)}`);
      return null;
    }
    if (!wpJar) {
      console.warn('   ⚠️ Anime-San DDL requires the main-site session; configure ANIMESAN_COOKIE or ANIMESAN_USER and ANIMESAN_PASS.');
      return null;
    }

    const matches = [];
    for (const folder of folders) {
      const directoryUrl = folder.toString();
      const session = await ensureAnimeSanDdlSession(config, wpJar, directoryUrl, options);
      if (!session) continue;
      const files = await fetchAnimeSanListing(directoryUrl, session, options);
      if (!files) continue;
      const subtitle = pickAnimeSanSubtitle(files, targetEp, options.batch === true);
      if (!subtitle) continue;
      const font = pickAnimeSanFont(files);
      matches.push({
        url: goIndexEntryUrl(directoryUrl, subtitle),
        fontsUrl: font ? goIndexEntryUrl(directoryUrl, font) : null,
        fileName: subtitle.name,
        folderName: (() => {
          try { return decodeURIComponent(folder.pathname.split('/').filter(Boolean).pop() || ''); } catch { return ''; }
        })(),
      });
    }
    if (matches.length === 1) return matches[0];
    if (matches.length > 1 && matches.every(match => match.url === matches[0].url && match.fontsUrl === matches[0].fontsUrl)) {
      return matches[0];
    }
    console.warn(`   ⚠️ Anime-San DDL: no unambiguous subtitle for ${logSafe(releaseTitle || pageUrl)} ep ${logSafe(targetEp ?? '')}`);
    return null;
  } catch (error) {
    if (recoveryFatalCodeFor(error)) throw error;
    console.warn(`   ⚠️ Anime-San DDL resolver failed: ${logSafe(error.message)}`);
    return null;
  }
}

const IGNORED_DOMAINS = [
  'maz-software.com',
  'twitter.com',
  'x.com',
  'facebook.com',
  'instagram.com',
  'discord.gg',
  'discord.com',
  't.me',
  'telegram.me',
  'wordpress.org',
  'blogger.com',
  'google.com/url',
  'support.google.com',
  'policies.google.com'
];

export async function followRedirectUrl(url, options = {}) {
  // Numeric second argument (the historical `maxHops`) stays supported.
  if (typeof options === 'number') options = { maxHops: options };
  const {
    maxHops = 3,
    lookup,
    validateUrl = isStaticSafeUrl,
    fetchImpl = (u, o) => fetchWithTimeout(u, o),
  } = options;
  if (!url || !url.startsWith('http')) return url;
  // N2: the INITIAL shortener URL was fetched (HEAD, then GET) before any
  // validation. Location hops are re-checked below, but the first URL is
  // remote-controlled too: refuse a private/metadata target BEFORE the first
  // request and return it unchanged. `validateUrl` is injectable and a throwing
  // validator fails closed.
  let initialAllowed = false;
  try {
    initialAllowed = await validateUrl(url, url);
  } catch { initialAllowed = false; }
  if (!initialAllowed) {
    console.warn(`Refusing unsafe shortener URL (host ${linkHost(url) || 'unknown'})`);
    return url;
  }
  let curr = url;
  for (let i = 0; i < maxHops; i++) {
    try {
      // Many link shorteners (including Blogger redirect pages) reject HEAD.
      // Try HEAD first, then use a redirect-only GET without downloading the body.
      let res = await fetchImpl(curr, {
        method: 'HEAD',
        redirect: 'manual',
        headers: { 'User-Agent': UA }
      });
      if (![301, 302, 303, 307, 308].includes(res.status)) {
        try { await res.body?.cancel(); } catch {}
        res = await fetchImpl(curr, {
          method: 'GET',
          redirect: 'manual',
          headers: { 'User-Agent': UA, 'Range': 'bytes=0-0' }
        });
      }
      const loc = res.headers.get('location');
      if (loc && (res.status >= 300 && res.status < 400)) {
        const nextUrl = new URL(loc, curr).toString();
        // A public shortener must never 302 us into a private/metadata host;
        // validate BEFORE the next request, and refuse without following it.
        if (!(await isAllowedMetaRefreshTarget(nextUrl, curr, lookup))) {
          try { await res.body?.cancel(); } catch {}
          break;
        }
        curr = nextUrl;
      } else {
        break;
      }
      try { await res.body?.cancel(); } catch {}
    } catch {
      break;
    }
  }
  return curr;
}

function normaliseLinkUrl(rawUrl, pageUrl) {
  if (!rawUrl) return null;
  try {
    const url = new URL(rawUrl.trim(), pageUrl);
    return /^https?:$/i.test(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}

function goIndexEntryUrl(directoryUrl, entry) {
  const base = directoryUrl.endsWith('/') ? directoryUrl : directoryUrl + '/';
  if (entry?.link) {
    try {
      const linked = new URL(entry.link, base);
      const source = new URL(directoryUrl);
      if (/^https?:$/i.test(linked.protocol) && linked.origin === source.origin && !linked.username && !linked.password) {
        return linked.toString();
      }
    } catch { }
  }
  return `${base}${encodeURIComponent(entry?.name || '')}`;
}

function getLinkTarget($, el, pageUrl) {
  // Some Arabic fansub themes place the target in a data attribute or an
  // onclick handler instead of href. Support both forms used by their buttons.
  const raw = $(el).attr('href') || $(el).attr('data-href') ||
    $(el).attr('data-url') || $(el).attr('data-link');
  const normal = normaliseLinkUrl(raw, pageUrl);
  if (normal) return normal;

  const onclick = $(el).attr('onclick') || '';
  const match = onclick.match(/(?:window\.location(?:\.href)?|location\.href)\s*=\s*['"]([^'"]+)['"]/i);
  return normaliseLinkUrl(match?.[1], pageUrl);
}

export async function resolveGoIndexSubtitle(directoryUrl, targetEp = null, { batch = false, redirect, validateUrl = isStaticSafeUrl, lookup = dnsLookup } = {}) {
  const recoveryMode = isRecoveryRedirectOption(redirect);

  // N3: the directory URL comes from a scraped link and is POSTed to directly.
  // Validate it before ANY request — the metadata/loopback host must never be
  // reached. `validateUrl` is injectable; a throwing validator fails closed.
  let urlAllowed = false;
  try {
    urlAllowed = await validateUrl(directoryUrl, directoryUrl);
  } catch { urlAllowed = false; }
  if (!urlAllowed) {
    console.warn(`Refusing unsafe GoIndex directory URL (host ${linkHost(directoryUrl) || 'unknown'})`);
    return null;
  }

  try {
    let files = [];

    // 1. Try application/json (Mejaow / modern GoIndex workers)
    try {
      // N6: POST via fetchSafe — a 302 from a public worker is re-validated
      // (DNS-aware) before any second request, so it can never reach an
      // internal address. Recovery mode still throws a typed 3xx refusal.
      const safeJson = await fetchSafe(directoryUrl, {
        sourceUrl: directoryUrl,
        method: 'POST',
        body: JSON.stringify({ page_token: null, page_index: 0 }),
        headers: { 'Content-Type': 'application/json' },
        initialValidator: validateUrl,
        lookup,
        recovery: recoveryMode,
      });
      const resJson = safeJson?.response;
      if (resJson) {
        const json = await resJson.json().catch(() => null);
        if (json?.data?.files) files = json.data.files;
      }
    } catch (e) {
      // F3/F4: a typed recovery refusal must never be swallowed by a fallback.
      if (recoveryFatalCodeFor(e)) throw e;
    }

    // 2. Try application/x-www-form-urlencoded (Rocks-Team / HashHackers GDI workers)
    if (!files.length) {
      try {
        const formParams = new URLSearchParams();
        formParams.append('password', '');
        formParams.append('page_token', '');
        formParams.append('page_index', '0');

        const safeForm = await fetchSafe(directoryUrl, {
          sourceUrl: directoryUrl,
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: formParams.toString(),
          initialValidator: validateUrl,
          lookup,
          recovery: recoveryMode,
        });

        const resForm = safeForm?.response;
        if (resForm) {
          const rawText = await resForm.text();
          let json = null;
          try {
            json = JSON.parse(rawText);
          } catch {
            // HashHackers GDI obfuscation: reverse string, cut 24 chars prefix & 20 chars suffix, then base64 decode
            try {
              const rev = rawText.split('').reverse().join('');
              const sliced = rev.substr(24).slice(0, -20);
              const decoded = Buffer.from(sliced, 'base64').toString('utf-8');
              json = JSON.parse(decoded);
            } catch {
              const rev = rawText.split('').reverse().join('');
              const sliced = rev.substr(24).slice(0, -20);
              const b64 = atob(sliced);
              const uri = b64.split('').map(c => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2)).join('');
              json = JSON.parse(decodeURIComponent(uri));
            }
          }
          if (json?.data?.files) files = json.data.files;
        }
      } catch (e) {
        // F3/F4: a typed recovery refusal must never be swallowed by a fallback.
        if (recoveryFatalCodeFor(e)) throw e;
      }
    }

    if (!files.length) return null;

    const subFiles = files.filter(f => /\.(ass|srt|zip|rar|7z)$/i.test(f.name || ''));
    if (!subFiles.length) return null;

    const isPureFont = (name) => /(?:^|[_\s.\[\]-])fonts?(?=[_\s.\[\]-]|$)|(?:^|[_\s.\[\]-])خطوط(?=[_\s.\[\]-]|$)/i.test(name) && !/(?:sub|ترجم)/i.test(name);
    const nonFontSubFiles = subFiles.filter(f => !isPureFont(f.name || ''));
    const candidateFiles = nonFontSubFiles.length > 0 ? nonFontSubFiles : subFiles;

    let chosen = null;
    if (targetEp) {
      const epNorm = String(targetEp).replace(/^0+/, '');
      chosen = candidateFiles.find(f => {
        const found = (f.name || '').match(/(\d{1,4})/g) || [];
        return found.some(n => n.replace(/^0+/, '') === epNorm);
      });
    }

    if (!chosen && batch) {
      // For batch releases, prefer the batch archive (.zip/.rar/.7z)
      const archives = candidateFiles.filter(f => /\.(zip|rar|7z)$/i.test(f.name || ''));
      if (archives.length > 0) {
        // A lone hyphen also appears in per-episode names; require a numeric range.
        const batchArchivePattern = /\b\d{1,4}\s*(?:~|–|—|-)\s*\d{1,4}\b|\bbatch\b|\bcomplete\b/i;
        chosen = archives.find(f => batchArchivePattern.test(f.name || '')) || archives[0];
      }
    }

    if (!chosen) {
      const archives = candidateFiles.filter(f => /\.(zip|rar|7z)$/i.test(f.name || ''));
      chosen = archives.length > 0 ? archives[archives.length - 1] : candidateFiles[candidateFiles.length - 1];
    }

    return goIndexEntryUrl(directoryUrl, chosen);
  } catch (e) {
    // F3/F4: a typed recovery refusal must never be turned into a null result.
    if (recoveryFatalCodeFor(e)) throw e;
    return null;
  }
}

// m7 — the DDL directory of a BATCH post ("الدفعة الأولى", "[01~05]") holds one
// archive PER EPISODE. When no episode is asked for, the archive that carries
// NO episode token is the whole batch and must be preferred; when the
// directory holds only per-episode archives, the first one is used and the
// limitation is logged.
export async function resolveSubtitleFromDirectory(directoryUrl, targetEp = null, { batch = false, redirect, validateUrl = isStaticSafeUrl, lookup = dnsLookup } = {}) {
  // Rocks-Team DDL is Cloudflare-protected: the listing only exists in a
  // browser, so it is rendered with headless Chromium instead of fetched.
  const isRocks = isRocksDdlHost(directoryUrl);
  const recoveryMode = isRecoveryRedirectOption(redirect);

  // F3: a browser follows redirects internally — fail closed on the recovery
  // path instead of calling it (no publish from a second hop).
  if (recoveryMode && isRocks) {
    throw typedRecoveryError(RECOVERY_CODES.FETCH_UNSAFE, 'browser render refused on recovery path');
  }

  if (!isRocks && /(?:workers\.dev|ddl\.[^/]+|\/0:)/i.test(directoryUrl)) {
    const goIndexFile = await resolveGoIndexSubtitle(directoryUrl, targetEp, { batch, redirect, validateUrl, lookup });
    if (goIndexFile) return goIndexFile;
  }

  try {
    let html = null;
    if (isRocks) {
      html = await fetchRenderedHtml(directoryUrl);
      if (!html) return null;
    } else {
      // N6: the directory URL is scraped input. Route the plain HTML fallback
      // through fetchSafe too, so a 302 from a public host is re-validated
      // (DNS-aware) before ANY second request — otherwise undici auto-follows
      // it straight into an internal address. Recovery mode throws a typed
      // RECOVERY_REDIRECT before the redirect target is fetched.
      const safeGet = await fetchSafe(directoryUrl, {
        sourceUrl: directoryUrl,
        method: 'GET',
        initialValidator: validateUrl,
        lookup,
        recovery: recoveryMode,
      });
      const res = safeGet?.response;
      if (!res?.ok) return null;
      const contentType = res.headers.get('content-type') || '';
      if (!/html|text\//i.test(contentType)) return null;
      html = await res.text();
    }

    const $ = cheerio.load(html);
    const candidates = [];
    $('a[href]').each((_, el) => {
      const href = normaliseLinkUrl($(el).attr('href'), directoryUrl);
      const label = $(el).text().trim();
      if (href && (/\.(?:ass|srt|zip|rar|7z)(?:$|[?#])/i.test(href) || /\.(?:ass|srt|zip|rar|7z)\b/i.test(label))) {
        candidates.push(href);
      }
    });

    // A "?a=view" link opens the file viewer, not the file itself, and the DDL
    // index lists every file twice (viewer + direct). Sorting is stable, so
    // this only moves viewer links behind their direct twins.
    candidates.sort((a, b) => Number(/[?&]a=view/i.test(a)) - Number(/[?&]a=view/i.test(b)));

    if (targetEp) {
      const epNorm = String(targetEp).replace(/^0+/, '');
      const match = candidates.find(u => {
        // Match against the DECODED url: in a percent-encoded path the escape
        // "%20" fuses with the episode number ("%2041" -> "2041"), so the real
        // number never appears and every lookup silently fell back to the
        // first archive (picked episode 41 for episode 49).
        let decoded = u;
        try { decoded = decodeURIComponent(u); } catch { }
        const found = decoded.match(/(\d{1,4})/g) || [];
        return found.some(n => n.replace(/^0+/, '') === epNorm);
      });
      if (match) return match;
    }

    // m7: a BATCH directory without an episode — prefer the archive that
    // carries NO episode token (the whole batch in one archive).
    const isPureFont = (name) => /(?:^|[_\s.\[\]-])fonts?(?=[_\s.\[\]-]|$)|(?:^|[_\s.\[\]-])خطوط(?=[_\s.\[\]-]|$)/i.test(name) && !/(?:sub|ترجم)/i.test(name);
    const nonFontCandidates = candidates.filter(u => {
      let decoded = u;
      try { decoded = decodeURIComponent(u); } catch { }
      const fn = decoded.split(/[?#]/)[0].split('/').pop() || decoded;
      return !isPureFont(fn);
    });
    const pool = nonFontCandidates.length > 0 ? nonFontCandidates : candidates;

    if (batch && !targetEp) {
      const archives = pool.filter(url => /\.(?:zip|rar|7z)(?:$|[?#])/i.test(url));
      const decodedName = (url) => {
        let decoded = url;
        try { decoded = decodeURIComponent(url); } catch { }
        const clean = decoded.split(/[?#]/)[0];
        return clean.split('/').pop() || clean;
      };
      const wholeBatch = archives.find(url => !/\d/.test(decodedName(url)));
      if (wholeBatch) return wholeBatch;
      if (archives.length > 0) {
        // X6: the name is a scraped href — it must never forge a log line.
        console.warn(`⚠️ batch directory has only per-episode archives — using ${logSafe(decodedName(archives[0]))}`);
        return archives[0];
      }
    }

    // Prefer an archive because fansub releases commonly bundle fonts with it.
    return pool.find(url => /\.(?:zip|rar|7z)(?:$|[?#])/i.test(url)) || pool[0] || null;
  } catch (e) {
    // F3/F4: never convert a typed recovery refusal into a link/no-link result.
    if (recoveryFatalCodeFor(e)) throw e;
    console.warn(`Could not inspect subtitle directory ${directoryUrl}:`, e.message);
    return null;
  }
}

export async function resolveFontFromDirectory(directoryUrl, options = {}) {
  // F4: a marked recovery message must use the same no-redirect mode as its
  // sibling subtitle resolver. fetchSafe with `recovery: true` throws a typed
  // refusal on any 3xx before the redirect target can be fetched.
  const recoveryMode = isRecoveryRedirectOption(options.redirect) || options.recovery === true;
  const lookup = typeof options.lookup === 'function' ? options.lookup : dnsLookup;
  if (!directoryUrl || !/(?:workers\.dev|ddl\.[^/]+|\/0:)/i.test(directoryUrl)) return null;

  // N3: validate the directory URL before the JSON / form / HTML fetches.
  // A scraped metadata URL (e.g. http://169.254.169.254/0:/) would otherwise
  // pass the shape check above and be fetched three times. Injectable and
  // fail-closed, matching the subtitle resolver's pre-flight guard.
  const validateUrl = typeof options.validateUrl === 'function' ? options.validateUrl : isStaticSafeUrl;
  let urlAllowed = false;
  try {
    urlAllowed = await validateUrl(directoryUrl, directoryUrl);
  } catch { urlAllowed = false; }
  if (!urlAllowed) {
    console.warn(`Refusing unsafe font directory URL (host ${linkHost(directoryUrl) || 'unknown'})`);
    return null;
  }

  const isPureFont = (name) => /(?:^|[_\s.\[\]-])fonts?(?=[_\s.\[\]-]|$)|(?:^|[_\s.\[\]-])خطوط(?=[_\s.\[\]-]|$)/i.test(name) && !/(?:sub|ترجم)/i.test(name);

  // 1. Try application/json (Mejaow / modern GoIndex workers)
  try {
    // N6: every listing request goes through fetchSafe, including this POST,
    // so a public worker's 302 is re-validated before a second request.
    const safeJson = await fetchSafe(directoryUrl, {
      sourceUrl: directoryUrl,
      method: 'POST',
      body: JSON.stringify({ page_token: null, page_index: 0 }),
      headers: { 'Content-Type': 'application/json' },
      initialValidator: validateUrl,
      lookup,
      recovery: recoveryMode,
    });
    const resJson = safeJson?.response;
    if (resJson) {
      let json = null;
      if (typeof resJson.json === 'function') {
        json = await resJson.json().catch(() => null);
      }
      if (!json && typeof resJson.text === 'function') {
        const rawText = await resJson.text();
        try { json = JSON.parse(rawText); } catch {}
      }
      const files = json?.data?.files || [];
      const fontFile = files.find(f => isPureFont(f.name || '') && /\.(?:zip|rar|7z|ttf|otf)$/i.test(f.name || ''));
      if (fontFile) return goIndexEntryUrl(directoryUrl, fontFile);
    }
  } catch (e) {
    // A typed recovery refusal (e.g. a 3xx on the no-redirect path) must fail
    // fatal rather than being swallowed by this fallback attempt.
    if (recoveryFatalCodeFor(e)) throw e;
  }

  // 2. Try application/x-www-form-urlencoded (Rocks-Team / HashHackers GDI workers)
  try {
    const formParams = new URLSearchParams({ q: '', password: '', page_token: '', page_index: '0' });
    const safeForm = await fetchSafe(directoryUrl, {
      sourceUrl: directoryUrl,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formParams.toString(),
      initialValidator: validateUrl,
      lookup,
      recovery: recoveryMode,
    });
    const res = safeForm?.response;
    if (res) {
      let json = null;
      if (typeof res.json === 'function') {
        json = await res.json().catch(() => null);
      }
      if (!json && typeof res.text === 'function') {
        const rawText = await res.text();
        try { json = JSON.parse(rawText); } catch {
          const rev = rawText.split('').reverse().join('');
          const sliced = rev.substr(24).slice(0, -20);
          const b64 = atob(sliced);
          const uri = b64.split('').map(c => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2)).join('');
          json = JSON.parse(decodeURIComponent(uri));
        }
      }
      const files = json?.data?.files || [];
      const fontFile = files.find(f => isPureFont(f.name || '') && /\.(?:zip|rar|7z|ttf|otf)$/i.test(f.name || ''));
      if (fontFile) return goIndexEntryUrl(directoryUrl, fontFile);
    }
  } catch (e) {
    // A typed recovery refusal must fail fatal, not fall through.
    if (recoveryFatalCodeFor(e)) throw e;
  }

  try {
    // The HTML fallback GET is validated too — otherwise a worker that
    // refuses both POSTs could still 302 us into an internal address here.
    const safeHtml = await fetchSafe(directoryUrl, {
      sourceUrl: directoryUrl,
      initialValidator: validateUrl,
      lookup,
      recovery: recoveryMode,
    });
    const res = safeHtml?.response;
    if (res) {
      const html = await res.text();
      const $ = cheerio.load(html);
      let fontHref = null;
      $('a[href]').each((_, el) => {
        const href = normaliseLinkUrl($(el).attr('href'), directoryUrl);
        const label = $(el).text().trim();
        let decoded = href || '';
        try { decoded = decodeURIComponent(decoded); } catch { }
        const fn = decoded.split(/[?#]/)[0].split('/').pop() || decoded;
        if (href && (isPureFont(fn) || isPureFont(label)) && /\.(?:zip|rar|7z|ttf|otf)(?:$|[?#])/i.test(href)) {
          fontHref = href;
          return false;
        }
      });
      return fontHref;
    }
  } catch (e) {
    // A typed recovery refusal must fail fatal, not become a null result.
    if (recoveryFatalCodeFor(e)) throw e;
  }

  return null;
}

export async function scrapePostPage(pageUrl, siteConfig = null, targetEp = null, releaseTitle = null, options = {}) {
  // F2/F4: single mode decision for the whole page-scrape path. Normal callers
  // (no redirect option) are byte-identical to before.
  const recoveryMode = isRecoveryRedirectOption(options.redirect);

  // V1: the FIRST page URL is remote-controlled too. Refuse private/loopback/
  // metadata targets BEFORE any fetch path (browser, impersonation, Node fetch
  // or curl) can run. `validateUrl` is injectable for offline tests; a throwing
  // validator fails closed. Recovery mode keeps its own no-redirect rules.
  let urlAllowed = false;
  try {
    urlAllowed = await (options.validateUrl || isStaticSafeUrl)(pageUrl, pageUrl);
  } catch { urlAllowed = false; }
  if (!urlAllowed) {
    console.warn(`Refusing unsafe post page URL (host ${linkHost(pageUrl) || 'unknown'})`);
    return null;
  }

  if (isCelestialHost(pageUrl)) {
    let effectiveTitle = releaseTitle;
    if (!effectiveTitle) {
      const segments = pageUrl.split(/[?#]/)[0].split('/').filter(Boolean);
      const rawSegment = segments[segments.length - 1] || '';
      const spaced = rawSegment.replace(/[-_]/g, ' ');
      try {
        effectiveTitle = decodeURIComponent(spaced);
      } catch {
        effectiveTitle = spaced;
      }
    }
    const effectiveEp = targetEp ?? (pageUrl.match(/[-_](\d{1,4})(?:\.html)?\/?(?:[?#]|$)/)?.[1] ?? null);
    const resolved = await resolveCelestialSubtitleFromIndex(effectiveTitle, effectiveEp, {
      redirect: options.redirect,
      validateUrl: options.validateUrl,
      lookup: options.lookup,
      fetchImpl: options.fetchImpl,
      batch: options.batch,
    });
    if (!resolved) {
      console.warn(`   ⚠️ Celestial index fallback found no subtitle for ${pageUrl}`);
      return null;
    }
    const batchSelection = resolved.type === 'subtitles' && Array.isArray(resolved.files) && resolved.files.length > 1
      ? resolved
      : null;
    return {
      title: effectiveTitle,
      pageUrl,
      bestDownloadUrl: batchSelection ? null : resolved.url,
      fileName: batchSelection ? null : resolved.fileName,
      // Multi-file selection (Celestial per-episode batch): the Telegram path
      // downloads it with downloadCloudSubtitleSelection and packs ONE package.
      subtitleSelection: batchSelection,
      source: 'celestial-index',
      videoLinks: {
        directSub: batchSelection ? null : resolved.url,
        fonts: resolved.fontsUrl,
        top4top: null,
        mediafire: null,
        mega: null,
        drive: null,
        proton: null,
        pixeldrain: null,
        torrent: null,
        buzzheavier: null,
        hevc: null,
        h264: null
      }
    };
  }

  if (isAnimeSanHost(pageUrl)) {
    let effectiveTitle = releaseTitle;
    if (!effectiveTitle) {
      const segment = new URL(pageUrl).pathname.split('/').filter(Boolean).pop() || '';
      try { effectiveTitle = decodeURIComponent(segment.replace(/[-_]/g, ' ')); } catch { effectiveTitle = segment.replace(/[-_]/g, ' '); }
    }
    const effectiveEp = targetEp ?? (pageUrl.match(/[-_](\d{1,4})(?:\.html)?\/?(?:[?#]|$)/)?.[1] ?? null);
    const resolved = await resolveAnimeSanSubtitleFromIndex(pageUrl, effectiveEp, effectiveTitle, siteConfig, {
      redirect: options.redirect,
      validateUrl: options.validateUrl,
      lookup: options.lookup,
      fetchImpl: options.fetchImpl,
      sessionJar: options.sessionJar,
      timeoutMs: options.timeoutMs,
      batch: options.batch,
      sourcePageUrl: pageUrl,
    });
    if (!resolved) {
      console.warn(`   ⚠️ Anime-San DDL fallback found no subtitle for ${pageUrl}`);
      return null;
    }
    return {
      title: effectiveTitle,
      pageUrl,
      bestDownloadUrl: resolved.url,
      fileName: resolved.fileName,
      source: 'animesan-ddl',
      videoLinks: {
        directSub: resolved.url,
        fonts: resolved.fontsUrl,
        top4top: null,
        mediafire: null,
        mega: null,
        drive: null,
        proton: null,
        pixeldrain: null,
        torrent: null,
        buzzheavier: null,
        hevc: null,
        h264: null
      }
    };
  }

  // P1-1b: a URL that was already fetched and found to have NO download link
  // is answered from the negative cache — with NO network request at all —
  // until its entry expires. This is what stops the same pages from being
  // re-scraped every 60 s.
  const cachedExpiry = negativeCacheLookup(pageUrl, negativeNowImpl());
  if (cachedExpiry) {
    const until = new Date(cachedExpiry).toISOString();
    console.log(`⏭️ Negative cache: no links for ${pageUrl} (skipping until ${until})`);
    return {
      bestDownloadUrl: null,
      videoLinks: null,
      negativeCached: true,
      negativeCachedUntil: until,
    };
  }

  // Mugi-Subs is Cloudflare-403 for datacenter IPs, so scrapePostPage must not
  // fetch the article. Resolve the subtitle through the public worker API and
  // never fall through to the blocked page.
  // This path is deliberately NOT negative-cached: the worker lookup has its
  // own root-listing cache and circuit breaker, and a worker OUTAGE must
  // never be remembered as "this page has no links".
  if (isMugiHost(pageUrl)) {
    let effectiveTitle = releaseTitle;
    if (!effectiveTitle) {
      const segments = pageUrl.split(/[?#]/)[0].split('/').filter(Boolean);
      const rawSegment = segments[segments.length - 1] || '';
      const spaced = rawSegment.replace(/[-_]/g, ' ');
      try {
        effectiveTitle = decodeURIComponent(spaced);
      } catch {
        effectiveTitle = spaced;
      }
    }

    // Fallback for callers (e.g. LazySano) that do not pass a target episode:
    // derive it from the page URL slug before resolving.
    let effectiveEp = targetEp;
    if (effectiveEp == null) {
      effectiveEp = pageUrl.match(/[-_](\d{1,4})(?:\.html)?\/?(?:[?#]|$)/)?.[1] ?? null;
    }

    const buildMugiPageData = (resolved, source) => ({
      title: effectiveTitle,
      pageUrl,
      bestDownloadUrl: resolved.url,
      source,
      videoLinks: {
        directSub: resolved.url,
        fonts: null,
        top4top: null,
        mediafire: null,
        mega: null,
        drive: null,
        proton: null,
        pixeldrain: null,
        torrent: null,
        buzzheavier: null,
        hevc: null,
        h264: null
      }
    });

    const resolved = await resolveMugiSubtitleFromWorker(effectiveTitle, effectiveEp);
    if (resolved) return buildMugiPageData(resolved, 'mugi-worker');

    // Only when the worker transport itself failed (403 / network / breaker
    // open). A healthy worker answering "no matching file" never triggers a
    // blocked mugi-subs.com page fetch.
    const workerTransportFailed = mugiLastTransportFailed ||
      mugiConsecutiveFailures >= MUGI_BREAKER_THRESHOLD;
    if (workerTransportFailed && !recoveryMode) {
      const fromPage = await resolveMugiSubtitleFromPage(pageUrl, effectiveEp, options);
      if (fromPage) return buildMugiPageData(fromPage, 'mugi-page');
    }

    console.warn(`   ⚠️ Mugi worker fallback found no subtitle for ${pageUrl}`);
    return null;
  }

  let cookieHeader = '';
  if (siteConfig && (siteConfig.user || process.env.REVIVE_COOKIE || process.env.CELESTIAL_COOKIE || process.env.ANIMESAN_COOKIE)) {
    const jar = await ensureSiteSession(siteConfig, { redirect: options.redirect });
    if (jar) cookieHeader = jar.header();
  }

  const effectiveEp = targetEp || (pageUrl.match(/[-_](\d{1,4})(?:\.html)?$/i)?.[1]) || null;

  // Post-process a VALIDATED page: Cloudflare challenge impersonation and an
  // HTML <meta http-equiv=refresh> follow. Shared by the direct-2xx path and
  // the final URL of a validated HTTP redirect chain so neither loses a
  // release. The meta target is resolved against the validated current URL,
  // re-checked with DNS-aware validation, and fetched only with manual,
  // re-validated hops; html/currentUrl advance only on a validated final 2xx.
  const postProcessPageHtml = async (currentHtml, currentUrl, responseStatus) => {
    // If Cloudflare challenge returned (challenge page / 403 / 503), try impersonation fallback
    if (currentHtml.includes('Just a moment...') || currentHtml.includes('cf-chl-') ||
        responseStatus === 403 || responseStatus === 503) {
      // F2: curl_cffi follows redirects internally — fail closed on the
      // recovery path instead of bypassing the no-redirect policy.
      if (recoveryMode) {
        throw typedRecoveryError(RECOVERY_CODES.FETCH_UNSAFE, 'impersonation fallback refused on recovery path');
      }
      console.log(`   🛡️ Cloudflare challenge detected (${responseStatus}), attempting curl_cffi fallback...`);
      const cfHtml = fetchHtmlWithImpersonation(currentUrl, cookieHeader);
      if (cfHtml) currentHtml = cfHtml;
    }

    if (currentHtml && !recoveryMode) {
      // Follow HTML meta refresh redirect (e.g. Staatic static site redirects on Cloudflare Pages).
      // The target is remote-controlled: validate it before fetching, and only
      // carry the site Cookie when the target host is the original page host.
      const redirectTarget = extractMetaRefreshTarget(currentHtml);
      if (redirectTarget) {
        try {
          const resolvedRedirect = new URL(redirectTarget, currentUrl).toString();
          if (resolvedRedirect !== currentUrl &&
              await isAllowedMetaRefreshTarget(resolvedRedirect, currentUrl, options.lookup)) {
            console.log(`   🔀 HTML meta refresh detected: redirecting to ${resolvedRedirect}`);
            const followed = await fetchValidatedMetaRefreshChain(
              resolvedRedirect, currentUrl, cookieHeader, { lookup: options.lookup }
            );
            if (followed) {
              currentHtml = followed.html;
              currentUrl = followed.url;
            }
          }
        } catch { }
      }
    }
    return { html: currentHtml, pageUrl: currentUrl };
  };

  let html = '';
  // Revive Subs is behind Cloudflare which blocks datacenter IPs.
  // Use curl_cffi with Chrome impersonation if available.
  // C1/F2: the recovery path forbids redirects; these alternate fetchers follow
  // them internally, so they are skipped entirely in recovery mode.
  if (!recoveryMode && (siteConfig?.id === 'revive' || (siteConfig?.base && siteConfig.base.includes('revivesubs')))) {
    const cfHtml = fetchHtmlWithImpersonation(pageUrl, cookieHeader);
    if (cfHtml) {
      console.log(`   🛡️ Successfully bypassed Cloudflare for ${siteConfig.name} via curl_cffi!`);
      html = cfHtml;
    }
  }

  // Rocks-Team blog is Cloudflare-403 for datacenter IPs; curl_cffi wins only
  // ~29% of the time. Render it in the same browser used for its DDL index.
  // C1: a browser follows redirects — never use it on the recovery path.
  if (!html && !recoveryMode && isRocksHost(pageUrl)) {
    html = await fetchRenderedHtml(pageUrl);
    if (html) console.log(`   🛡️ Rendered ${siteConfig?.name || 'Rocks-Team'} via headless Chromium.`);
  }

  if (!html) {
    // The first page URL is remote-controlled too. fetchSafe validates EVERY
    // hop before fetching and never auto-follows a Location: the initial URL
    // uses the same DNS-free `validateUrl` escape hatch as the pre-flight
    // guard above (so the recovery test-local URL and `unsafe` test names keep
    // working), while redirect hops remain DNS-aware via lookup. Recovery mode
    // throws a typed RECOVERY_REDIRECT on any 3xx before a second request.
    const pageUrlValidator = options.validateUrl || isStaticSafeUrl;
    try {
      const safe = await fetchSafe(pageUrl, {
        sourceUrl: pageUrl,
        cookieHeader,
        lookup: options.lookup,
        recovery: recoveryMode,
        initialValidator: pageUrlValidator,
        allowNonOk: true, // 403/503 Cloudflare challenges must reach postProcessPageHtml
      });

      if (!safe) {
        console.warn(`Refusing unsafe redirect from post page (host ${linkHost(pageUrl) || 'unknown'})`);
        return null;
      }

      html = await safe.response.text();
      // The validated final URL — whether a direct 2xx or the end of a
      // re-validated redirect chain — may carry a meta refresh or a Cloudflare
      // challenge. Apply the same post-processing to BOTH so neither loses a
      // release.
      ({ html, pageUrl } = await postProcessPageHtml(html, safe.url, safe.response.status));
    } catch (e) {
      // C1: on the recovery path NO fallback may follow a redirect or bypass
      // the check (curl uses a different redirect policy). Propagate so the
      // caller turns it into a fatal — a redirect must never publish.
      if (recoveryMode) throw e;
      if (siteConfig && isCertificateValidationError(e)) {
        try {
          console.warn(`Node TLS validation failed for ${siteConfig.name}; using the system CA bundle.`);
          html = fetchHtmlWithCurl(pageUrl, cookieHeader);
        } catch (curlError) {
          // F8: never log the full pageUrl (it may carry tokens) — host only.
          console.error(`Failed to fetch ${siteConfig.name} page with system CA bundle (host ${linkHost(pageUrl) || 'unknown'}):`, curlError.message);
          return null;
        }
      } else {
        // F8: host only here too (same non-recovery failure path).
        console.error(`Failed to fetch page (host ${linkHost(pageUrl) || 'unknown'}):`, e.message);
        return null;
      }
    }
  }

  const $ = cheerio.load(html);

  const title = $('h1.entry-title').text().trim() || 
                $('h1.post-title').text().trim() || 
                $('title').text().replace(/[-–|].*$/, '').trim() || 
                'Anime Release';

  const allLinks = [];
  $('a, [data-href], [data-url], [data-link], [onclick]').each((_, el) => {
    const href = getLinkTarget($, el, pageUrl);
    const text = $(el).text().trim().replace(/\s+/g, ' ');
    if (href) {
      const isIgnored = IGNORED_DOMAINS.some(d => href.includes(d));
      const isSelf = href.replace(/#.*$/, '') === pageUrl.replace(/#.*$/, '');
      const tag = (el.tagName || '').toLowerCase();
      const isContainer = ['article', 'section', 'body', 'main'].includes(tag) || text.length > 120;
      if (!isIgnored && !isSelf && !isContainer) {
        // Check parent/surrounding context text
        const parentContext = $(el).closest('div, section, article, p, table, tr, td, li').text().trim().replace(/\s+/g, ' ');

        // Check container heading (ancestor heading or preceding sibling heading)
        let containerHeading = '';
        let curr = $(el).parent();
        while (curr.length && !curr.is('body, html, main, .content-section')) {
          const h = curr.children('h1, h2, h3, h4, h5, h6, strong, b, p > strong').first();
          if (h.length) {
            containerHeading = h.text().trim();
            break;
          }
          const prev = curr.prevAll('h1, h2, h3, h4, h5, h6, strong, b, p').first();
          if (prev.length) {
            containerHeading = prev.text().trim();
            break;
          }
          curr = curr.parent();
        }

        allLinks.push({ href, text, parentContext, containerHeading, el });
      }
    }
  });

  // 1. Check for dedicated Subtitle / Font links
  // Patterns used by the fansub sites: "ملف الترجمة والخطوط", "ملف الترجمة",
  // "Softsub", and buttons labelled "هنا" or "التحميل" under these headings.
  const subExplicitRegex = /(?:ملف\s*(?:الترجمة|الترجمات|الخطوط)|(?:الترجمة|الترجمات)\s*(?:و\s*الخطوط)?|(?:الخطوط)\s*و\s*(?:الترجمة|الترجمات)|subtitles?)/i;
  const subHeadingRegex = /(?:ملف(?:ات)?\s*(?:الترجمة|الترجمات)(?:\s*و\s*الخطوط)?|(?:الترجمة|الترجمات)\s*و?\s*الخطوط|ملف\s*الخطوط|soft\s*sub|subtitles?)/i;
  const actionButtonRegex = /^(?:هنا|اضغط\s*هنا|إضغط\s*هنا|اضغط|إضغط|التحميل|تحميل|تنزيل|download|direct|ddl)$/i;
  // A Nyaa SEARCH or VIEW page is HTML, not a `.torrent` file: feeding it to
  // the torrent sink failed every cycle with "Download returned HTML instead
  // of a file". Only accept a real torrent file (or Nyaa's direct download).
  const isDirectTorrentFileUrl = (raw) => {
    try {
      const parsed = new URL(String(raw));
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
      if (/\.torrent$/i.test(parsed.pathname)) return true;
      return /^(?:www\.)?nyaa\.si$/i.test(parsed.hostname) && /^\/download\/\d+\/?$/i.test(parsed.pathname);
    } catch {
      return false;
    }
  };

  let directSubLink = null;

  // A. Link points directly to subtitle/archive file extension
  for (const l of allLinks) {
    if (/\.(ass|srt|zip|rar|7z)$/i.test(l.href)) {
      directSubLink = l.href;
      break;
    }
  }

  // B. Link text explicitly indicates subtitle file (excluding root index /0:/)
  if (!directSubLink) {
    for (const l of allLinks) {
      const isRoot = /(?:workers\.dev|ddl\.[^/]+)\/0:\/?$/i.test(l.href);
      if (!isRoot && subExplicitRegex.test(l.text)) {
        directSubLink = l.href;
        break;
      }
    }
  }

  // C. General subtitle links or dedicated workers.dev links
  if (!directSubLink) {
    for (const l of allLinks) {
      const isRoot = /(?:workers\.dev|ddl\.[^/]+)\/0:\/?$/i.test(l.href);
      if (!isRoot && (subHeadingRegex.test(l.text) || /subs-[^/]+\.workers\.dev/i.test(l.href))) {
        directSubLink = l.href;
        break;
      }
    }
  }

  // D0. The label immediately BEFORE the link's block (walking up a few
  // wrapper levels): blogspot puts "ملف الترجمة والخطوط" in its own div and
  // the link in the NEXT div — the ancestor-heading walk never sees it.
  if (!directSubLink) {
    for (const l of allLinks) {
      const isRoot = /(?:workers\.dev|ddl\.[^/]+)\/0:\/?$/i.test(l.href);
      if (isRoot || !l.el) continue;
      if (!isAnyHostOf(l.href, ['drive.google.com', 'mega.nz', 'mediafire.com', 'top4top.io']) && !isPcloudPublinkUrl(l.href)) continue;
      const head = $(l.el).closest('h1, h2, h3, h4, h5, h6');
      const scope = head.length ? head : $(l.el).closest('p, div');
      let nearLabel = '';
      let cur = scope;
      for (let depth = 0; depth < 4 && cur.length && !nearLabel; depth++) {
        const par = cur.parent();
        if (!par.length) break;
        const nodes = par.contents().toArray();
        const idx = nodes.indexOf(cur[0]);
        for (let j = idx - 1; j >= 0; j--) {
          const n = nodes[j];
          const t = (n.type === 'text' ? (n.data || '') : $(n).text()).trim().replace(/\s+/g, ' ');
          if (t) { nearLabel = t; break; }
        }
        cur = par;
      }
      if (nearLabel && nearLabel.length <= 80 && subExplicitRegex.test(nearLabel)) {
        directSubLink = l.href;
        break;
      }
    }
  }

  // D1. A heading that EXPLICITLY names the subtitle/fonts file wins over a
  // generic "Softsub" video heading: a post can offer both as Drive folders,
  // and picking the video first left the dedicated subs folder unused.
  if (!directSubLink) {
    for (const l of allLinks) {
      const isRoot = /(?:workers\.dev|ddl\.[^/]+)\/0:\/?$/i.test(l.href);
      if (!isRoot && l.containerHeading && subExplicitRegex.test(l.containerHeading) &&
          (actionButtonRegex.test(l.text) || subHeadingRegex.test(l.text) ||
           isHostOf(l.href, 'top4top.io') || isHostOf(l.href, 'mediafire.com') ||
           isHostOf(l.href, 'urls.mugi-subs.com') || isHostOf(l.href, 'tinyurl.com') ||
           isAnyHostOf(l.href, ['drive.google.com', 'mega.nz']) || isPcloudPublinkUrl(l.href))) {
        directSubLink = l.href;
        break;
      }
    }
  }

  // D. Contextual match: link inside a container/heading about subtitle
  if (!directSubLink) {
    for (const l of allLinks) {
      const isRoot = /(?:workers\.dev|ddl\.[^/]+)\/0:\/?$/i.test(l.href);
      if (!isRoot && l.containerHeading && subHeadingRegex.test(l.containerHeading) &&
          (actionButtonRegex.test(l.text) || subHeadingRegex.test(l.text) ||
           isHostOf(l.href, 'top4top.io') || isHostOf(l.href, 'mediafire.com') ||
           isHostOf(l.href, 'urls.mugi-subs.com') || isHostOf(l.href, 'tinyurl.com') ||
           isAnyHostOf(l.href, ['drive.google.com', 'mega.nz']) || isPcloudPublinkUrl(l.href))) {
        directSubLink = l.href;
        break;
      }
    }
  }

  // Fallback to parentContext
  if (!directSubLink) {
    for (const l of allLinks) {
      const isRoot = /(?:workers\.dev|ddl\.[^/]+)\/0:\/?$/i.test(l.href);
      if (!isRoot && subHeadingRegex.test(l.parentContext) && (actionButtonRegex.test(l.text) || subHeadingRegex.test(l.text) || isHostOf(l.href, 'top4top.io') || isHostOf(l.href, 'mediafire.com'))) {
        directSubLink = l.href;
        break;
      }
    }
  }

  // C. Find specific cloud & direct download providers (HEVC, H264, Softsub, Buzzheavier)
  let top4top = null;
  let mediafire = null;
  let mega = null;
  let drive = null;
  let pcloud = null;
  let fontsLink = null;
  let proton = null;
  let pixeldrain = null;
  let torrent = null;
  let subdl = null;
  let buzzheavier = null;
  let hevcLink = null;
  let h264Link = null;

  if (pageUrl.toLowerCase().includes('buzzheavier.com')) {
    buzzheavier = pageUrl;
  }

  for (const l of allLinks) {
    const hrefLower = l.href.toLowerCase();
    const textLower = l.text.toLowerCase();
    const ctxLower = (l.containerHeading ? `${l.containerHeading} ${l.parentContext}` : l.parentContext).toLowerCase();

    const isSoft = textLower.includes('soft') || ctxLower.includes('soft') || !ctxLower.includes('hard');
    const isFont = (textLower.includes('الخطوط') || textLower === 'fonts' || (ctxLower.includes('الخطوط') && !ctxLower.includes('ترجم'))) &&
      !textLower.includes('ترجم') && !textLower.includes('sub');

    if (isFont && !fontsLink && !hrefLower.includes('.torrent') && !hrefLower.includes('twitter') && !hrefLower.includes('t.me')) {
      fontsLink = l.href;
    }

    if (isHostOf(l.href, 'top4top.io') && !top4top) top4top = l.href;
    if (isHostOf(l.href, 'mediafire.com') && isSoft && !mediafire) mediafire = l.href;
    if (isAnyHostOf(l.href, ['mega.nz', 'mega.co.nz']) && isSoft && !mega) mega = l.href;
    if (isAnyHostOf(l.href, ['drive.google.com', 'docs.google.com']) && isSoft && !drive) drive = l.href;
    if (isPcloudPublinkUrl(l.href) && isSoft && !pcloud) pcloud = l.href;
    if (isHostOf(l.href, 'proton.me') && isSoft && !proton) proton = l.href;
    if (isHostOf(l.href, 'pixeldrain.com') && isSoft && !pixeldrain) pixeldrain = l.href;
    if (isDirectTorrentFileUrl(l.href) && !torrent) torrent = l.href;
    // SubDL publishes subtitle files on its own info page. That page is not a
    // file download, so it is kept in a dedicated field and resolved later.
    if (!subdl && /^https?:\/\/(?:www\.)?subdl\.com\/s\/info\/[a-z0-9]+/i.test(l.href)) subdl = l.href;
    if (isHostOf(l.href, 'buzzheavier.com') && isSoft && !buzzheavier) buzzheavier = l.href;

    if ((textLower.includes('hevc') || textLower.includes('x265')) && isSoft && !hevcLink) hevcLink = l.href;
    if ((textLower.includes('h264') || textLower.includes('h.264') || textLower.includes('x264')) && isSoft && !h264Link) h264Link = l.href;
  }

  // Resolve shorteners before choosing a download method. This covers the
  // buttons used by Mugi, Mejaow and Blogger sites (TinyURL/URLs/go links).
  if (directSubLink && /(?:urls\.|redirect|go\.|link\.|tinyurl\.com|bit\.ly|t\.co|ouo\.|shrink)/i.test(directSubLink)) {
    directSubLink = await followRedirectUrl(directSubLink);
  }

  // Rocks-Team and Mugi style DDL/worker links lead to a directory or GoIndex.
  // Pick the actual subtitle/archive from that listing.
  if (directSubLink && /(?:workers\.dev|ddl\.[^/]+\/0:|\/0:|(?:subtitle|subtitles|ملفات(?:%20|\s)*الترجمة))/i.test(directSubLink) &&
      !/\.(?:ass|srt|zip|rar|7z)(?:$|[?#])/i.test(directSubLink)) {
    // F3: thread the no-redirect mode into the DDL/GoIndex resolver. The batch
    // options object stays verbatim so normal (non-recovery) callers are unchanged.
    const directoryOptions = { batch: Boolean(options.batch) };
    directoryOptions.redirect = options.redirect;
    const dirUrl = directSubLink;
    const resolvedFile = await resolveSubtitleFromDirectory(dirUrl, effectiveEp, directoryOptions);
    if (resolvedFile) {
      directSubLink = resolvedFile;
      if (!fontsLink) {
        const fontFile = await resolveFontFromDirectory(dirUrl, directoryOptions);
        if (fontFile) fontsLink = fontFile;
      }
    }
  }

  // A subtitle button can itself be a short link. Once expanded, expose the
  // underlying provider as well so the caller can use its folder/file resolver
  // after a plain HTTP download is unsuitable (notably Drive and MediaFire).
  if (/^https?:\/\/(?:www\.)?subdl\.com\/s\/info\/[a-z0-9]+/i.test(directSubLink || '')) {
    if (!subdl) subdl = directSubLink;
    directSubLink = null;
  }
  if (isHostOf(directSubLink, 'top4top.io') && !top4top) top4top = directSubLink;
  if (isHostOf(directSubLink, 'mediafire.com') && !mediafire) mediafire = directSubLink;
  if (isAnyHostOf(directSubLink, ['drive.google.com', 'docs.google.com'])) drive = directSubLink;
  if (isAnyHostOf(directSubLink, ['mega.nz', 'mega.co.nz']) && !mega) mega = directSubLink;
  if (isPcloudPublinkUrl(directSubLink) && !pcloud) pcloud = directSubLink;
  if (isHostOf(directSubLink, 'proton.me') && !proton) proton = directSubLink;
  if (isHostOf(directSubLink, 'pixeldrain.com') && !pixeldrain) pixeldrain = directSubLink;
  if (isDirectTorrentFileUrl(directSubLink) && !torrent) torrent = directSubLink;
  if (isHostOf(directSubLink, 'buzzheavier.com') && !buzzheavier) buzzheavier = directSubLink;

  const bestDownloadUrl = directSubLink || (top4top || mediafire || pcloud || hevcLink || h264Link || mega || drive || proton || pixeldrain || torrent || subdl || buzzheavier || null);

  const result = {
    title,
    pageUrl,
    bestDownloadUrl,
    videoLinks: {
      directSub: directSubLink,
      fonts: fontsLink,
      top4top,
      mediafire,
      mega,
      drive,
      pcloud,
      proton,
      pixeldrain,
      torrent,
      subdl,
      buzzheavier,
      hevc: hevcLink,
      h264: h264Link
    }
  };

  // P1-1b: remember a page WITHOUT a usable link, so the next cycle answers
  // from the cache instead of re-fetching it. A failed fetch never reaches
  // this point (it returns null earlier), so only a genuinely link-less page
  // is remembered — a transient error can never poison the cache.
  if (!result.bestDownloadUrl && !result.videoLinks?.directSub) {
    negativeCacheStore(pageUrl, negativeNowImpl(), currentNegativeTtlMinutes());
  }

  return result;
}

// S1 — the hosts a Buzzheavier download may come from. The code only ever
// references buzzheavier.com, so that is the ONLY known host: an unknown
// host is NEVER fetched (fail closed).
const BUZZHEAVIER_HOSTS = ['buzzheavier.com'];

export function isBuzzheavierHost(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return BUZZHEAVIER_HOSTS.some(d => host === d || host.endsWith(`.${d}`));
}

// The absolute form of a Buzzheavier path (the page uses relative paths).
function buzzheavierAbsolute(pathOrUrl) {
  if (!pathOrUrl) return null;
  const raw = String(pathOrUrl).trim();
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('//')) return `https:${raw}`;
  return `https://buzzheavier.com${raw.startsWith('/') ? '' : '/'}${raw}`;
}

export async function resolveBuzzheavierDownloadUrl(buzzUrl) {
  // S1: the page url itself must be an https url of a known host.
  if (!buzzUrl || !isBuzzheavierHost(buzzUrl)) {
    console.warn(`   ⚠️ Buzzheavier link ignored: it is not hosted by buzzheavier.com (${logSafe(String(buzzUrl || ''))})`);
    return null;
  }

  try {
    const idMatch = buzzUrl.match(/buzzheavier\.com\/([a-zA-Z0-9_-]+)/i);
    const fileId = idMatch ? idMatch[1] : null;
    if (!fileId) return null;

    let downloadPath = null;
    const command = process.platform === 'win32' ? 'curl.exe' : 'curl';

    // 1. Fetch HTML of the buzzheavier page using curl with browser headers.
    // S1/SSRF: NO `-L` here. A 3xx is deliberately NOT followed: a public
    // buzzheavier page must never be able to redirect this process into an
    // internal/metadata address. The host guard above already refuses any
    // lookalike hostname before curl is spawned; the download endpoint below
    // uses `-I` (no -L) and validates every hx-redirect/location itself.
    let html = '';
    try {
      html = execFileSync(command, [
        '-s',
        '--max-time', '30',
        '--user-agent', UA,
        '-H', 'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        '-H', 'Accept-Language: en-US,en;q=0.9',
        buzzUrl
      ], { encoding: 'utf8', timeout: 35000 });
    } catch (e) {
      console.warn(`Curl fetch error for Buzzheavier page:`, e.message);
    }

    if (html) {
      const hxMatch = html.match(/hx-get=["']([^"']*\/download[^"']*)["']/i);
      if (hxMatch) {
        downloadPath = hxMatch[1];
      } else {
        const copyMatch = html.match(/copyDownloadLink\(['"]([^'"]+)['"]\)/i);
        if (copyMatch) {
          downloadPath = copyMatch[1].replace(/\\/g, '');
        }
      }
    }

    if (!downloadPath) {
      downloadPath = `/${fileId}/download`;
    }

    const fullDlUrl = buzzheavierAbsolute(downloadPath);
    // S1: the download endpoint must be an https url of a known host.
    if (!isBuzzheavierHost(fullDlUrl)) {
      console.warn(`   ⚠️ Buzzheavier download endpoint ignored: unknown host (${logSafe(String(fullDlUrl || ''))})`);
      return null;
    }

    // 2. Request the download endpoint with HX-Request: true to obtain the direct CDN URL
    let headerText = '';
    try {
      headerText = execFileSync(command, [
        '-s', '-I',
        '--max-time', '30',
        '--user-agent', UA,
        '-H', 'HX-Request: true',
        '-H', `Referer: ${buzzUrl}`,
        fullDlUrl
      ], { encoding: 'utf8', timeout: 35000 });
    } catch (e) {
      console.warn(`Curl header error for Buzzheavier download endpoint:`, e.message);
    }

    if (headerText) {
      const hxRedirectMatch = headerText.match(/^hx-redirect:\s*(.+)$/im);
      if (hxRedirectMatch) {
        const redirectUrl = buzzheavierAbsolute(hxRedirectMatch[1]);
        // S1: the redirect target must be an https url of a known host — an
        // unknown host is NEVER fetched.
        if (redirectUrl && !isBuzzheavierHost(redirectUrl)) {
          console.warn(`   ⚠️ Buzzheavier redirect ignored: unknown host (${logSafe(redirectUrl)})`);
          return null;
        }
        if (redirectUrl && !redirectUrl.endsWith(`/${fileId}`) && !redirectUrl.endsWith(`/${fileId}/`) && redirectUrl !== buzzUrl) {
          return redirectUrl;
        }
      }

      const locationMatch = headerText.match(/^location:\s*(.+)$/im);
      if (locationMatch) {
        const locUrl = buzzheavierAbsolute(locationMatch[1]);
        if (locUrl && !isBuzzheavierHost(locUrl)) {
          console.warn(`   ⚠️ Buzzheavier redirect ignored: unknown host (${logSafe(locUrl)})`);
          return null;
        }
        if (locUrl && !locUrl.endsWith(`/${fileId}`) && !locUrl.endsWith(`/${fileId}/`) && locUrl !== buzzUrl) {
          return locUrl;
        }
      }
    }

    return fullDlUrl;
  } catch (err) {
    console.warn(`Could not resolve Buzzheavier link ${buzzUrl}:`, err.message);
    return null;
  }
}
