import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolation: temp cwd BEFORE importing src modules so data/posted.json and
// data/title-map.json in the repo are never touched by this test file.
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prefix2-collision-'));
process.chdir(tempDir);

const {
  getReleaseKeys,
  computeReleaseKeySet,
  isReleaseAlreadyPosted,
  isReleaseAlreadyPostedOrDispatched,
  seasonOfReleaseTitle,
  stripTrailingEpisodeMarker,
} = await import('../src/telegram-client.mjs');

// ---------------------------------------------------------------------------
// The production incident (2026-12-02): "Sekai Saikyou no Majo, Hajimemashita"
// episode 09 was silently skipped because the 2-word prefix family
// (`token_ep_9_sekai_saikyou` / `official_ep_9_sekai_saikyou`) generated from
// the DIFFERENT anime "Sekai Saikyou no Kouei Meikyuukoku no Shinjin
// Tansakusha" matched. The 2-word prefix is now emitted only for titles that
// have exactly two significant words.
// ---------------------------------------------------------------------------

const majoTitle = (ep) => `[Crunchyroll] Sekai Saikyou no Majo, Hajimemashita - ${String(ep).padStart(2, '0')}`;
const koueiTitle = (ep) => `[Crunchyroll] Sekai Saikyou no Kouei Meikyuukoku no Shinjin Tansakusha - ${String(ep).padStart(2, '0')}`;

// Real AniList identity of the show (data/title-map.json, id 211778).
const MAJO_RESOLVED = {
  id: 211778,
  romaji: 'Sekai Saikyou no Majo, Hajimemashita',
  english: "The World's Strongest Witch",
  synonyms: ['Sekamajo', '世界最強の魔女、始めました'],
};

function keysFor(title, resolved = null) {
  return computeReleaseKeySet(title, { isOfficial: true, resolved }).keys;
}

// The keys stored in data/posted.json for Kouei episodes 09-12 since
// 2026-11-09 (2-word prefix family + the show's own specific families).
function koueiStoredKeys(ep) {
  const n = String(ep);
  const pad = String(ep).padStart(2, '0');
  return [
    `token_ep_${n}_sekai_saikyou`,
    `official_ep_${n}_sekai_saikyou`,
    `token_ep_${pad}_sekai_saikyou`,
    `official_ep_${pad}_sekai_saikyou`,
    `token_ep_${n}_sekai_saikyou_kouei`,
    `token_ep_${n}_sekai_saikyou_kouei_meikyuukoku`,
    `official_ep_${n}_sekai_saikyou_kouei`,
    `official_ep_${n}_sekai_saikyou_kouei_meikyuukoku`,
    `official_ep_${n}_sekai_saikyou_no_kou`,
    `canon_sekai_saikyou_kouei_ep_${n}`,
    `official_sekai_saikyou_kouei_ep_${n}`,
    `sekai_saikyou_no_kouei_meikyuukoku_no_shinjin_tansakusha_${pad}`,
    `crunchyroll_sekai_saikyou_no_kouei_meikyuukoku_no_shinjin_tansakusha_${pad}`,
  ];
}

test('Kouei 09-12 keys no longer suppress Majo 09-12 (resolved=null)', () => {
  for (const ep of [9, 10, 11, 12]) {
    const posted = new Set(koueiStoredKeys(ep));
    const keys = keysFor(majoTitle(ep), null);

    assert.equal(
      isReleaseAlreadyPosted(posted, keys),
      false,
      `Majo ${ep} must not be suppressed by Kouei's stored keys`,
    );
    // The colliding 2-word family must not be generated at all.
    assert.ok(!keys.includes(`token_ep_${ep}_sekai_saikyou`), `no token_ep_${ep}_sekai_saikyou`);
    assert.ok(!keys.includes(`official_ep_${ep}_sekai_saikyou`), `no official_ep_${ep}_sekai_saikyou`);
    assert.ok(!keys.includes(`token_ep_${String(ep).padStart(2, '0')}_sekai_saikyou`), `no padded token key for ep ${ep}`);
    // The 3-word family that legitimately bridges short/long titles stays.
    assert.ok(keys.includes(`token_ep_${ep}_sekai_saikyou_majo`), `token_ep_${ep}_sekai_saikyou_majo must remain`);
  }
});

test("Kouei 09-12 keys no longer suppress Majo 09-12 with the real AniList identity (English title The World's Strongest Witch)", () => {
  for (const ep of [9, 10, 11, 12]) {
    const posted = new Set(koueiStoredKeys(ep));
    const keys = keysFor(majoTitle(ep), MAJO_RESOLVED);

    assert.equal(
      isReleaseAlreadyPosted(posted, keys),
      false,
      `Majo ${ep} must not be suppressed when resolved to AniList 211778`,
    );
    // The English-title variant must not fall back to a 2-word prefix either.
    assert.ok(!keys.includes(`token_ep_${ep}_world_s`), `no token_ep_${ep}_world_s`);
    assert.ok(!keys.includes(`official_ep_${ep}_world_s`), `no official_ep_${ep}_world_s`);
    assert.ok(!keys.includes(`token_ep_${String(ep).padStart(2, '0')}_world_s`), `no padded English 2-word token key for ep ${ep}`);
  }
});

test('reverse direction: Majo keys do not suppress Kouei', () => {
  for (const ep of [9, 10, 11, 12]) {
    const posted = new Set(keysFor(majoTitle(ep), MAJO_RESOLVED));
    const keys = keysFor(koueiTitle(ep), null);

    assert.equal(
      isReleaseAlreadyPosted(posted, keys),
      false,
      `Kouei ${ep} must not be suppressed by Majo's stored keys`,
    );
  }
});

test('re-arrival of the same episode from the same show stays suppressed', () => {
  for (const ep of [9, 10, 11, 12]) {
    const posted = new Set(keysFor(majoTitle(ep), MAJO_RESOLVED));
    const candidate = keysFor(majoTitle(ep), MAJO_RESOLVED);

    assert.equal(
      isReleaseAlreadyPosted(posted, candidate),
      true,
      `Majo ${ep} re-arrival must stay suppressed`,
    );
  }
});

test('a new-code candidate is still suppressed by OLD stored keys (including the old 2-word prefix)', () => {
  // Episode 08 was published before the fix, so the stored state contains the
  // old 2-word prefix keys. The new candidate no longer emits them, but must
  // still be recognised through the remaining families.
  const oldStored = new Set(keysFor(majoTitle(8), null));
  for (const legacy of [
    'token_ep_8_sekai_saikyou',
    'official_ep_8_sekai_saikyou',
    'token_ep_08_sekai_saikyou',
    'official_ep_08_sekai_saikyou',
  ]) {
    oldStored.add(legacy);
  }

  const candidate = keysFor(majoTitle(8), null);
  assert.ok(!candidate.includes('token_ep_8_sekai_saikyou'), 'new candidate must not emit the 2-word prefix');
  assert.equal(
    isReleaseAlreadyPosted(oldStored, candidate),
    true,
    'new candidate must still be suppressed by the old stored keys',
  );
});

test('Tsuihou Sareta Tensei Juukishi / Tsuihou Sareta Cheat Fuyo Majutsushi do not collide via prefix2', () => {
  const juukishi = '[Crunchyroll] Tsuihou Sareta Tensei Juukishi wa Game Chishiki de Musou Suru - 05';
  const majutsushi = '[Crunchyroll] Tsuihou Sareta Cheat Fuyo Majutsushi wa Kimama na Second Life wo Ouka Suru - 05';

  const a = keysFor(juukishi);
  const b = keysFor(majutsushi);

  for (const keys of [a, b]) {
    assert.ok(!keys.includes('token_ep_5_tsuihou_sareta'), 'no 2-word token prefix for a 3+ word title');
    assert.ok(!keys.includes('official_ep_5_tsuihou_sareta'), 'no 2-word official prefix for a 3+ word title');
  }

  assert.equal(isReleaseAlreadyPosted(new Set(a), b), false, 'Juukishi must not suppress Majutsushi');
  assert.equal(isReleaseAlreadyPosted(new Set(b), a), false, 'Majutsushi must not suppress Juukishi');
});

test('two-word titles keep the previous prefix2 bridge', () => {
  const solo = getReleaseKeys('[SubsPlease] Solo Leveling - 02', false);
  assert.ok(solo.includes('token_ep_2_solo_leveling'), 'token_ep_2_solo_leveling must remain');
  assert.ok(solo.includes('token_ep_02_solo_leveling'), 'token_ep_02_solo_leveling must remain');
  assert.ok(solo.includes('token_ep_2_solo_leveling_02'), 'the pre-existing prefix3 form must be unchanged');

  const soloOfficial = getReleaseKeys('[SubsPlease] Solo Leveling - 02', true);
  assert.ok(soloOfficial.includes('official_ep_2_solo_leveling'), 'official_ep_2_solo_leveling must remain');

  const chitose = getReleaseKeys('[SubsPlease] Chitose-kun - 02', false);
  assert.ok(chitose.includes('token_ep_2_chitose_kun'), 'token_ep_2_chitose_kun must remain');
});

// ---------------------------------------------------------------------------
// Trailing episode markers: E02 / EP02 / E 02 / EP 02 / S1 E02
//
// The word count must strip these markers too, otherwise a two-word title
// looks like a three-word title (coreKey `solo_leveling_e02`) and silently
// loses the prefix2 bridge — which re-opens duplicates between "- 02" and
// "E02" releases of the same episode.
// ---------------------------------------------------------------------------

const MARKER_FORMS = ['E02', 'EP02', 'E 02', 'EP 02', 'S1 E02'];

test('E/EP trailing markers keep prefix2 for token and official keys (padded + unpadded)', () => {
  for (const form of MARKER_FORMS) {
    const title = `[SubsPlease] Solo Leveling ${form}`;

    const fansubKeys = getReleaseKeys(title, false);
    for (const ev of ['2', '02']) {
      assert.ok(
        fansubKeys.includes(`token_ep_${ev}_solo_leveling`),
        `${form}: token_ep_${ev}_solo_leveling must be emitted`,
      );
    }

    const officialKeys = getReleaseKeys(title, true);
    for (const ev of ['2', '02']) {
      assert.ok(
        officialKeys.includes(`token_ep_${ev}_solo_leveling`),
        `${form}: token_ep_${ev}_solo_leveling must be emitted in official mode`,
      );
      assert.ok(
        officialKeys.includes(`official_ep_${ev}_solo_leveling`),
        `${form}: official_ep_${ev}_solo_leveling must be emitted in official mode`,
      );
    }
  }
});

test('"- 02" and every E/EP marker form deduplicate against each other', () => {
  const canonical = '[SubsPlease] Solo Leveling - 02';

  for (const form of MARKER_FORMS) {
    const variant = `[SubsPlease] Solo Leveling ${form}`;

    // Official path (the Erai/Crunchyroll production path).
    const canonicalOfficial = new Set(getReleaseKeys(canonical, true));
    const variantOfficial = getReleaseKeys(variant, true);
    assert.equal(
      isReleaseAlreadyPosted(canonicalOfficial, variantOfficial),
      true,
      `${form}: canonical "- 02" keys must suppress the marker variant`,
    );
    assert.equal(
      isReleaseAlreadyPosted(new Set(variantOfficial), getReleaseKeys(canonical, true)),
      true,
      `${form}: marker-variant keys must suppress the canonical "- 02" release`,
    );

    // Fansub path (token family only, no official_* keys).
    const canonicalFansub = new Set(getReleaseKeys(canonical, false));
    const variantFansub = getReleaseKeys(variant, false);
    assert.equal(
      isReleaseAlreadyPosted(canonicalFansub, variantFansub),
      true,
      `${form}: fansub "- 02" keys must suppress the marker variant`,
    );
  }
});

test('S01E02 (already normalized to "_02") keeps prefix2 as well', () => {
  const keys = getReleaseKeys('[SubsPlease] Solo Leveling S01E02', false);
  assert.ok(keys.includes('token_ep_2_solo_leveling'));
  assert.ok(keys.includes('token_ep_02_solo_leveling'));
});

test('a title word "E" is not mistaken for an episode marker ("Level E - 02")', () => {
  const dashed = getReleaseKeys('[SubsPlease] Level E - 02', false);
  assert.ok(dashed.includes('token_ep_2_level_e'), 'Level E - 02 must keep the title word E');
  assert.ok(dashed.includes('token_ep_02_level_e'));

  const marked = getReleaseKeys('[SubsPlease] Level E E02', false);
  assert.ok(marked.includes('token_ep_2_level_e'), 'Level E E02 must keep the title word E');
});

test('E/EP marker forms do not resurrect the Majo 2-word prefix', () => {
  for (const form of ['E09', 'EP09', 'E 09', 'EP 09', 'S1 E09']) {
    const keys = getReleaseKeys(`[Crunchyroll] Sekai Saikyou no Majo, Hajimemashita ${form}`, true);
    assert.ok(!keys.includes('token_ep_9_sekai_saikyou'), `${form}: no 2-word prefix`);
    assert.ok(!keys.includes('official_ep_9_sekai_saikyou'), `${form}: no 2-word official prefix`);
    assert.ok(keys.includes('token_ep_9_sekai_saikyou_majo'), `${form}: prefix3 must remain`);
  }
});

// ---------------------------------------------------------------------------
// The shared episode grammar (S1E02 / S1EP02 / Episode 02 / E02) must keep the
// work-title word count stable even with trailing quality/font tags, and the
// dedup must work in BOTH directions on BOTH the fansub and official paths.
// ---------------------------------------------------------------------------

const MARKERS_WITH_TAGS = [
  'S1E02', 'S1EP02', 'Episode 02', 'E02',
].flatMap((marker) => ['[1080p]', '[+Fonts]', '1080p'].map((tag) => `${marker} ${tag}`));

test('shared grammar: marker + trailing tag yields the same work title', () => {
  for (const variant of MARKERS_WITH_TAGS) {
    assert.equal(
      stripTrailingEpisodeMarker(`[SubsPlease] Solo Leveling ${variant}`),
      '[SubsPlease] Solo Leveling',
      `${variant}: work title must drop the marker and the tag`,
    );
  }
});

test('marker + trailing tag emits token/official prefix2 (padded + unpadded)', () => {
  for (const variant of MARKERS_WITH_TAGS) {
    const title = `[SubsPlease] Solo Leveling ${variant}`;
    const fansubKeys = getReleaseKeys(title, false);
    const officialKeys = getReleaseKeys(title, true);

    for (const ev of ['2', '02']) {
      assert.ok(fansubKeys.includes(`token_ep_${ev}_solo_leveling`), `${variant}: fansub token_ep_${ev}`);
      assert.ok(officialKeys.includes(`token_ep_${ev}_solo_leveling`), `${variant}: official token_ep_${ev}`);
      assert.ok(officialKeys.includes(`official_ep_${ev}_solo_leveling`), `${variant}: official_ep_${ev}`);
    }
  }
});

test('marker + trailing tag dedupes against "- 02" both ways (fansub + official)', () => {
  const canonical = '[SubsPlease] Solo Leveling - 02';

  for (const variant of MARKERS_WITH_TAGS) {
    const title = `[SubsPlease] Solo Leveling ${variant}`;

    for (const isOfficial of [false, true]) {
      const mode = isOfficial ? 'official' : 'fansub';
      const canonicalKeys = getReleaseKeys(canonical, isOfficial);
      const variantKeys = getReleaseKeys(title, isOfficial);

      assert.equal(
        isReleaseAlreadyPosted(new Set(canonicalKeys), variantKeys),
        true,
        `${variant} (${mode}): "- 02" must suppress the variant`,
      );
      assert.equal(
        isReleaseAlreadyPosted(new Set(variantKeys), canonicalKeys),
        true,
        `${variant} (${mode}): the variant must suppress "- 02"`,
      );
    }
  }
});

test('season-marked works keep season isolation (no season-less prefix2)', () => {
  for (const title of [
    '[SubsPlease] Solo Leveling Season 2 - 02',
    '[SubsPlease] Solo Leveling S2E02',
    '[SubsPlease] Solo Leveling S2EP02',
    '[SubsPlease] Solo Leveling S2 E02',
  ]) {
    const keys = getReleaseKeys(title, true);
    assert.ok(!keys.includes('token_ep_2_solo_leveling'), `${title}: no token prefix2`);
    assert.ok(!keys.includes('official_ep_2_solo_leveling'), `${title}: no official prefix2`);
  }

  // Season 1 spellings still bridge.
  for (const title of ['[SubsPlease] Solo Leveling S1E02', '[SubsPlease] Solo Leveling S1EP02']) {
    const keys = getReleaseKeys(title, true);
    assert.ok(keys.includes('token_ep_2_solo_leveling'), `${title}: season 1 keeps prefix2`);
  }
});

// ---------------------------------------------------------------------------
// Release extensions are stripped by the SAME artifact normalizer the episode
// parser uses (.ass/.srt/.zip/.rar/.7z). Without it the work title keeps
// "e02.ass" and the prefix2 bridge disappears.
// ---------------------------------------------------------------------------

const EXTENSION_FORMS = ['E02.ass', 'S1E02.ass', 'Episode 02.zip'];

test('release extensions are stripped from the work title', () => {
  for (const form of EXTENSION_FORMS) {
    assert.equal(
      stripTrailingEpisodeMarker(`[SubsPlease] Solo Leveling ${form}`),
      '[SubsPlease] Solo Leveling',
      `${form}: extension + marker must be stripped`,
    );
  }
});

test('release extensions keep token/official prefix2 (padded + unpadded)', () => {
  for (const form of EXTENSION_FORMS) {
    const title = `[SubsPlease] Solo Leveling ${form}`;
    const fansubKeys = getReleaseKeys(title, false);
    const officialKeys = getReleaseKeys(title, true);

    for (const ev of ['2', '02']) {
      assert.ok(fansubKeys.includes(`token_ep_${ev}_solo_leveling`), `${form}: fansub token_ep_${ev}`);
      assert.ok(officialKeys.includes(`token_ep_${ev}_solo_leveling`), `${form}: official token_ep_${ev}`);
      assert.ok(officialKeys.includes(`official_ep_${ev}_solo_leveling`), `${form}: official_ep_${ev}`);
    }
  }
});

test('release extensions dedupe against "- 02" both ways (fansub + official)', () => {
  const canonical = '[SubsPlease] Solo Leveling - 02';

  for (const form of EXTENSION_FORMS) {
    const title = `[SubsPlease] Solo Leveling ${form}`;

    for (const isOfficial of [false, true]) {
      const mode = isOfficial ? 'official' : 'fansub';
      const canonicalKeys = getReleaseKeys(canonical, isOfficial);
      const variantKeys = getReleaseKeys(title, isOfficial);

      assert.equal(
        isReleaseAlreadyPosted(new Set(canonicalKeys), variantKeys),
        true,
        `${form} (${mode}): "- 02" must suppress the variant`,
      );
      assert.equal(
        isReleaseAlreadyPosted(new Set(variantKeys), canonicalKeys),
        true,
        `${form} (${mode}): the variant must suppress "- 02"`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// Season derivation comes from the SAME EPISODE_SEASON_RE match the parser and
// the stripper use — no independent guard regex. S2Episode02/S02Episode02 must
// therefore be season 2: no season-less prefix2, no suppression by season 1,
// and their own self-dedup intact.
// ---------------------------------------------------------------------------

const SEASON2_FORMS = ['S2Episode02', 'S02Episode02'];

test('S2Episode02 / S02Episode02 are season 2 and emit no season-less prefix2', () => {
  for (const form of SEASON2_FORMS) {
    const title = `[SubsPlease] Solo Leveling ${form}`;
    assert.equal(seasonOfReleaseTitle(title), 2, `${form}: season must be 2`);

    const keys = getReleaseKeys(title, true);
    assert.ok(!keys.includes('token_ep_2_solo_leveling'), `${form}: no token prefix2`);
    assert.ok(!keys.includes('official_ep_2_solo_leveling'), `${form}: no official prefix2`);
  }
});

test('S2Episode02 / S02Episode02 are not blocked by season 1 and still self-dedupe', () => {
  const season1Keys = new Set(getReleaseKeys('[SubsPlease] Solo Leveling - 02', true));

  for (const form of SEASON2_FORMS) {
    const title = `[SubsPlease] Solo Leveling ${form}`;
    const candidateKeys = getReleaseKeys(title, true);
    const season = seasonOfReleaseTitle(title);

    assert.equal(
      isReleaseAlreadyPostedOrDispatched(season1Keys, candidateKeys, { season }),
      false,
      `${form}: season-1 keys must NOT block the season-2 release`,
    );
    assert.equal(
      isReleaseAlreadyPostedOrDispatched(new Set(candidateKeys), candidateKeys, { season }),
      true,
      `${form}: self-dedup must stay correct`,
    );
  }
});

test('season-1 Episode forms keep prefix2 and stay unmarked', () => {
  for (const form of ['S1Episode02', 'S01Episode02', 'S1E02', 'S1EP02']) {
    const title = `[SubsPlease] Solo Leveling ${form}`;
    assert.equal(seasonOfReleaseTitle(title), null, `${form}: season 1 is unmarked`);
    assert.ok(
      getReleaseKeys(title, true).includes('token_ep_2_solo_leveling'),
      `${form}: season 1 keeps prefix2`,
    );
  }
});
