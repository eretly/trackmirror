import test from 'node:test';
import assert from 'node:assert/strict';
import { parseYandexTokenInput } from './token-parser';
import {
  parseTrackTitleAndVersion,
  scoreCandidateMatch,
  rankCandidates,
  buildRomanizedSearchVariants,
  tokenOverlapSimilarity,
  toPhoneticRoman,
  groupTracksByAlbum,
  resolveCandidateExternalLink,
  applyCandidatePreview,
  buildOriginalSearchQuery,
  buildPlatformSearchUrl,
  getExpectedCandidateProvider,
  isForeignProviderMatch,
  countForeignCachedRecords,
  resetForeignCachedRecords,
  stripAlbumEditionTags,
} from './matcher';
import { computeCoverVectorSimilarity } from './cover-similarity';
import { generateTidalWebScript, generateCsvExport } from './export-generators';
import { mergeTracksWithCache } from './library-cache';
import { GET as downloadExtensionZip } from '../app/api/extension/download/route';
import {
  buildRetryAndContinueQueue,
  chunkArray,
  computeTransferHttpRetryDelayMs,
  computeTransferRateLimitDelayMs,
  executeDeezerAddFavorite,
  executeDeezerRemoveFavorite,
  extractBearerToken,
  extractDeezerArl,
  extractDeezerFavoriteIdsFromResponse,
  extractTrackIdFromUrl,
  fetchSpotifyWithFallback,
  filterEligibleTransferRecords,
  getOrInitDeezerSession,
  getSpotifyTokenHint,
  getTransferTargetId,
  invalidateDeezerSessionCache,
  invalidateSpotifyTokenHint,
  isDeezerAuthError,
  isDeezerCsrfError,
  isDeezerDataExistsError,
  isDeezerGatewaySuccess,
  isDeezerQuotaError,
  isPlausibleSpotifyWebToken,
  mapWithConcurrency,
  mergeSetCookiesToHeader,
  parseRetryAfterMs,
  reconcileTransferBatch,
  shouldAcceptSpotifyScriptSession,
} from './transfer-helpers';
import {
  fetchSpotifyEmbedTrack,
  getSpotifyWebClientToken,
  isSpotifyWebApiInCooldown,
  mapPathfinderTrackItem,
  resetSpotifySearchStateForTests,
  searchSpotifyCatalog,
} from './spotify-search';
import { buildZipArchive, computeCrc32 } from './zip-builder';
import { resolvePrimaryFlowAction } from './workflow-helpers';
import { CandidateTrack, TrackMatchRecord, YandexTrack } from './types';

test('parseYandexTokenInput extracts token from full Yandex redirect hash URL', () => {
  const url =
    'https://music.yandex.ru/#access_token=y0__sampleToken1234567890&token_type=bearer&expires_in=31535954&cid=c94fra0xhb3vaeqazyx14e1658';
  const result = parseYandexTokenInput(url);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.data.token, 'y0__sampleToken1234567890');
    assert.equal(result.data.expiresInSeconds, 31535954);
    assert.equal(result.data.cid, 'c94fra0xhb3vaeqazyx14e1658');
    assert.equal(result.data.sourceFormat, 'url_hash');
  }
});

test('parseYandexTokenInput rejects empty or URL without access_token', () => {
  assert.equal(parseYandexTokenInput('   ').ok, false);
  assert.equal(parseYandexTokenInput('https://music.yandex.ru/home').ok, false);
});

test('parseTrackTitleAndVersion separates featuring artists and version tags cleanly', () => {
  const parsed = parseTrackTitleAndVersion('Nightcall (feat. Kavinsky) [Slowed + Reverb]');
  assert.equal(parsed.baseTitle, 'nightcall');
  assert.deepEqual(parsed.featuredArtists, ['kavinsky']);
  assert.equal(parsed.isSpeedMod, true);
});

test('scoreCandidateMatch rejects remix/slowed trap when source is original studio version', () => {
  const source: YandexTrack = {
    index: 1,
    id: '101',
    albumId: '201',
    title: 'After Dark',
    version: null,
    artists: ['Mr.Kitty'],
    albumTitle: 'Time',
    albumVersion: null,
    releaseYear: 2014,
    releaseDate: '2014-08-11',
    durationMs: 257000,
    coverUrl: 'https://avatars.yandex.net/get-music-content/1/cover/400x400',
    available: false,
    unavailableReason: 'rights_removed',
    contentWarning: null,
    genre: 'synthpop',
    isrc: null,
    trackPosition: { volume: 1, index: 4 },
    likedAt: null,
  };

  const slowedTrap: CandidateTrack = {
    id: 'cand-slowed',
    provider: 'itunes',
    title: 'After Dark (Slowed + Reverb)',
    version: 'Slowed + Reverb',
    artists: ['Mr.Kitty'],
    albumTitle: 'After Dark (Slowed)',
    albumType: 'single',
    releaseYear: 2022,
    durationMs: 298000,
    coverUrl: null,
    isrc: null,
    explicit: false,
    previewUrl: null,
    platformLinks: {},
  };

  const originalMatch: CandidateTrack = {
    id: 'cand-orig',
    provider: 'deezer',
    title: 'After Dark',
    version: null,
    artists: ['Mr.Kitty'],
    albumTitle: 'Time',
    albumType: 'album',
    releaseYear: 2014,
    durationMs: 257200,
    coverUrl: null,
    isrc: 'USK9D1400104',
    explicit: false,
    previewUrl: null,
    platformLinks: { tidalId: '99887766' },
  };

  const ranked = rankCandidates(source, [slowedTrap, originalMatch], {
    'cand-slowed': 35,
    'cand-orig': 96,
  });

  assert.equal(ranked[0].candidate.id, 'cand-orig');
  assert.equal(ranked[0].breakdown.status, 'exact');
  assert.notEqual(ranked[1].breakdown.status, 'exact');
  assert.ok(ranked[1].breakdown.warnings.length >= 2);
});

test('scoreCandidateMatch flags compilation albums and remasters instead of silently marking exact', () => {
  const source: YandexTrack = {
    index: 2,
    id: '102',
    albumId: '202',
    title: 'Let It Happen',
    version: null,
    artists: ['Tame Impala'],
    albumTitle: 'Currents',
    albumVersion: null,
    releaseYear: 2015,
    releaseDate: null,
    durationMs: 467000,
    coverUrl: null,
    available: true,
    unavailableReason: null,
    contentWarning: null,
    genre: 'psychedelic rock',
    isrc: null,
    trackPosition: null,
    likedAt: null,
  };

  const compilationCand: CandidateTrack = {
    id: 'cand-comp',
    provider: 'itunes',
    title: 'Let It Happen',
    version: null,
    artists: ['Tame Impala'],
    albumTitle: 'Greatest Hits & Top 2010s',
    albumType: 'compilation',
    releaseYear: 2023,
    durationMs: 467000,
    coverUrl: null,
    isrc: null,
    explicit: false,
    previewUrl: null,
    platformLinks: {},
  };

  const breakdown = scoreCandidateMatch(source, compilationCand, 40);
  assert.equal(breakdown.status, 'review');
  assert.ok(breakdown.warnings.some((w) => w.includes('Сборник')));
});

test('generateTidalWebScript embeds RELIKE_EXISTING flag and preserves chronological order', () => {
  const mockRecords: TrackMatchRecord[] = [
    {
      source: {
        index: 1,
        id: '1',
        albumId: '10',
        title: 'Track One',
        version: null,
        artists: ['Artist A'],
        albumTitle: 'Album A',
        albumVersion: null,
        releaseYear: 2020,
        releaseDate: null,
        durationMs: 180000,
        coverUrl: null,
        available: true,
        unavailableReason: null,
        contentWarning: null,
        genre: null,
        isrc: null,
        trackPosition: null,
        likedAt: null,
      },
      bestMatch: {
        id: 'c1',
        provider: 'demo',
        title: 'Track One',
        version: null,
        artists: ['Artist A'],
        albumTitle: 'Album A',
        albumType: 'album',
        releaseYear: 2020,
        durationMs: 180000,
        coverUrl: null,
        isrc: 'US1234567890',
        explicit: false,
        previewUrl: null,
        platformLinks: { tidalId: '777001', tidalUrl: 'https://listen.tidal.com/track/777001' },
      },
      breakdown: {
        titleScore: 30,
        artistScore: 25,
        versionScore: 20,
        albumReleaseScore: 15,
        durationScore: 10,
        coverVisualScore: 98,
        totalScore: 100,
        status: 'exact',
        reasons: ['Версия 1-в-1: оригинал'],
        warnings: [],
      },
      alternatives: [],
      manualOverride: false,
      transferStatus: 'pending',
    },
    {
      source: {
        index: 2,
        id: '2',
        albumId: '20',
        title: 'Track Two',
        version: 'Acoustic',
        artists: ['Artist B'],
        albumTitle: 'Album B',
        albumVersion: null,
        releaseYear: 2021,
        releaseDate: null,
        durationMs: 200000,
        coverUrl: null,
        available: false,
        unavailableReason: 'rights_removed',
        contentWarning: null,
        genre: null,
        isrc: null,
        trackPosition: null,
        likedAt: null,
      },
      bestMatch: {
        id: 'c2',
        provider: 'demo',
        title: 'Track Two (Acoustic)',
        version: 'Acoustic',
        artists: ['Artist B'],
        albumTitle: 'Album B',
        albumType: 'album',
        releaseYear: 2021,
        durationMs: 200100,
        coverUrl: null,
        isrc: 'US0987654321',
        explicit: false,
        previewUrl: null,
        platformLinks: { tidalId: '777002' },
      },
      breakdown: {
        titleScore: 30,
        artistScore: 25,
        versionScore: 20,
        albumReleaseScore: 15,
        durationScore: 10,
        coverVisualScore: 95,
        totalScore: 100,
        status: 'exact',
        reasons: ['Версия совпадает'],
        warnings: [],
      },
      alternatives: [],
      manualOverride: false,
      transferStatus: 'pending',
    },
  ];

  const script = generateTidalWebScript(mockRecords, {
    relikeExisting: true,
    preserveOldestFirst: true,
    delayMs: 450,
    onlyConfirmedExact: true,
  });

  assert.ok(script.includes('const RELIKE_EXISTING = true;'));
  assert.ok(script.includes('scanIndexedDB'));
  assert.ok(script.includes('waitForLiveAuthHeader'));
  // Ensure generated script has valid JavaScript syntax
  assert.doesNotThrow(() => new Function(script));
  // Index 2 should appear before Index 1 when preserveOldestFirst is true
  assert.ok(script.indexOf('"index": 2') < script.indexOf('"index": 1'));

  const csv = generateCsvExport(mockRecords);
  assert.ok(csv.includes('Track Two'));
  assert.ok(csv.includes('US0987654321'));
});

test('scoreCandidateMatch matches Cyrillic Yandex track against Latin-transliterated Tidal release', () => {
  const source: YandexTrack = {
    index: 3,
    id: '55102931',
    albumId: '8102934',
    title: 'Судно (Борис Рыжий)',
    version: null,
    artists: ['Молчат Дома'],
    albumTitle: 'Этажи',
    albumVersion: null,
    releaseYear: 2018,
    releaseDate: '2018-09-07',
    durationMs: 141000,
    coverUrl: null,
    available: true,
    unavailableReason: null,
    contentWarning: null,
    genre: 'post-punk',
    isrc: null,
    trackPosition: null,
    likedAt: null,
  };

  const cand: CandidateTrack = {
    id: 'dz-7701',
    provider: 'deezer',
    title: 'Sudno (Boris Ryzhy)',
    version: null,
    artists: ['Molchat Doma'],
    albumTitle: 'Etazhi',
    albumType: 'album',
    releaseYear: 2018,
    durationMs: 141200,
    coverUrl: null,
    isrc: 'US38Y1800108',
    explicit: false,
    previewUrl: null,
    platformLinks: { tidalId: '129812031' },
  };

  const breakdown = scoreCandidateMatch(source, cand, 100);
  assert.equal(breakdown.status, 'exact');
  assert.ok(breakdown.totalScore >= 85);
});

test('auto-romanization matches Паранойя <-> Paranojya and Язык <-> Jazyk accurately', () => {
  assert.equal(tokenOverlapSimilarity('Паранойя', 'Paranojya'), 1);
  assert.equal(tokenOverlapSimilarity('Паранойя', 'Paranoia'), 1);
  assert.equal(tokenOverlapSimilarity('Язык', 'Jazyk'), 1);
  assert.equal(tokenOverlapSimilarity('Язык', 'Yazyk'), 1);
  assert.equal(tokenOverlapSimilarity('Язык', 'Yazik'), 1);
  // English-to-English must stay strict (no fuzzy phonetic matching)
  assert.ok(tokenOverlapSimilarity('After Dark', 'After Dawn') < 0.6);

  const source: YandexTrack = {
    index: 4,
    id: '9001',
    albumId: '8001',
    title: 'Паранойя',
    version: null,
    artists: ['Некий Артист'],
    albumTitle: 'Паранойя',
    albumVersion: null,
    releaseYear: 2021,
    releaseDate: '2021-05-01',
    durationMs: 106000,
    coverUrl: null,
    available: true,
    unavailableReason: null,
    contentWarning: null,
    genre: null,
    isrc: null,
    trackPosition: null,
    likedAt: null,
  };

  const cand: CandidateTrack = {
    id: 'dz-9001',
    provider: 'deezer',
    title: 'Paranojya',
    version: null,
    artists: ['Nekij Artist'],
    albumTitle: 'Paranojya',
    albumType: 'single',
    releaseYear: 2021,
    durationMs: 105700,
    coverUrl: null,
    isrc: null,
    explicit: false,
    previewUrl: null,
    platformLinks: {},
  };

  const breakdown = scoreCandidateMatch(source, cand, 94);
  assert.equal(breakdown.status, 'exact');
  assert.ok(breakdown.totalScore >= 90);
  assert.equal(breakdown.titleScore, 30);

  const searchVariants = buildRomanizedSearchVariants('Язык Паранойя');
  assert.ok(searchVariants.some((v) => /jazyk/i.test(v)));
  assert.ok(searchVariants.some((v) => /paranojya/i.test(v)));
});

test('mergeTracksWithCache preserves confirmed and rejected decisions while queueing new tracks', () => {
  const existingTrack: YandexTrack = {
    index: 1,
    id: '101',
    albumId: '201',
    title: 'Track 101',
    version: null,
    artists: ['Artist'],
    albumTitle: 'Album',
    albumVersion: null,
    releaseYear: 2021,
    releaseDate: null,
    durationMs: 180000,
    coverUrl: null,
    available: true,
    unavailableReason: null,
    contentWarning: null,
    genre: null,
    isrc: null,
    trackPosition: null,
    likedAt: null,
  };
  const brandNewTrack: YandexTrack = {
    ...existingTrack,
    index: 2,
    id: '102',
    title: 'Brand New Track',
  };

  const merged = mergeTracksWithCache([existingTrack, brandNewTrack], {
    '101': {
      bestMatch: null,
      breakdown: {
        titleScore: 0,
        artistScore: 0,
        versionScore: 0,
        albumReleaseScore: 0,
        durationScore: 0,
        coverVisualScore: null,
        totalScore: 0,
        status: 'missing',
        reasons: [],
        warnings: ['Отброшено пользователем'],
      },
      alternatives: [],
      manualOverride: true,
      userDecision: 'rejected',
      rejectedCandidateIds: ['cand-bad'],
      transferStatus: 'pending',
      cachedAt: '2026-12-03T10:00:00Z',
    },
  });

  assert.equal(merged.length, 2);
  assert.equal(merged[0].userDecision, 'rejected');
  assert.equal(merged[0].breakdown.status, 'missing');
  assert.deepEqual(merged[0].rejectedCandidateIds, ['cand-bad']);
  assert.equal(merged[1].breakdown.status, 'pending');
});

test('toPhoneticRoman aligns Oxxxymiron with Оксимирон and distinctive titles fall into review instead of missing', () => {
  assert.equal(toPhoneticRoman('Oxxxymiron'), toPhoneticRoman('Оксимирон'));
  assert.ok(tokenOverlapSimilarity('Oxxxymiron', 'Оксимирон') >= 0.9);

  const source: YandexTrack = {
    index: 128,
    id: '128001',
    albumId: '228001',
    title: 'Сага об орлах и Канарейках',
    version: null,
    artists: ['Oxxxymiron'],
    albumTitle: 'miXXXtape II',
    albumVersion: null,
    releaseYear: 2013,
    releaseDate: null,
    durationMs: 163000,
    coverUrl: null,
    available: true,
    unavailableReason: null,
    contentWarning: null,
    genre: 'rap',
    isrc: null,
    trackPosition: null,
    likedAt: null,
  };

  const schokkCandidate: CandidateTrack = {
    id: 'dz-schokk-128',
    provider: 'deezer',
    title: 'Сага об орлах и канарейках',
    version: null,
    artists: ['Schokk'],
    albumTitle: 'Schizzo',
    albumType: 'album',
    releaseYear: 2013,
    durationMs: 340000,
    coverUrl: null,
    isrc: null,
    explicit: true,
    previewUrl: null,
    platformLinks: {},
  };

  const distinctiveBreakdown = scoreCandidateMatch(source, schokkCandidate, null);
  assert.equal(distinctiveBreakdown.status, 'review');

  // Short single-word title with completely wrong artist and wrong duration must still be missing
  const shortSource: YandexTrack = {
    ...source,
    index: 146,
    title: 'Athens',
    durationMs: 62000,
  };
  const unrelatedShort: CandidateTrack = {
    ...schokkCandidate,
    title: 'Athens',
    artists: ['Random Band'],
    durationMs: 220000,
  };
  const shortBreakdown = scoreCandidateMatch(shortSource, unrelatedShort, null);
  assert.equal(shortBreakdown.status, 'missing');
});

test('scoreCandidateMatch promotes exact ISRC match to exact even when primary artist formatting differs', () => {
  const source: YandexTrack = {
    index: 109,
    id: '109001',
    albumId: '90010',
    title: 'Зеркала',
    version: null,
    artists: ['Johnyboy'],
    albumTitle: 'Холод 2',
    albumVersion: null,
    releaseYear: 2012,
    releaseDate: null,
    durationMs: 188000,
    coverUrl: null,
    available: true,
    unavailableReason: null,
    contentWarning: null,
    genre: 'hip-hop',
    isrc: 'RUXX11200009',
    trackPosition: null,
    likedAt: null,
  };

  const candidate: CandidateTrack = {
    id: 'sp-109',
    provider: 'spotify',
    title: 'Зеркала',
    version: null,
    artists: ['Джонибой'],
    albumTitle: 'Холод 2',
    albumType: 'album',
    releaseYear: 2012,
    durationMs: 187500,
    coverUrl: null,
    isrc: 'RUXX11200009',
    explicit: true,
    previewUrl: null,
    platformLinks: { spotifyId: 'sp109' },
  };

  const breakdown = scoreCandidateMatch(source, candidate, null);
  assert.equal(breakdown.status, 'exact');
  assert.ok(breakdown.reasons.some((r) => r.includes('ISRC совпадает')));
});

test('groupTracksByAlbum clusters same-album tracks sequentially while preserving relative order', () => {
  const mk = (index: number, artist: string, albumTitle: string | null) => ({
    source: {
      index,
      id: String(index),
      albumId: albumTitle ? albumTitle : null,
      title: `Track ${index}`,
      version: null,
      artists: [artist],
      albumTitle,
      albumVersion: null,
      releaseYear: 2012,
      releaseDate: null,
      durationMs: 180000,
      coverUrl: null,
      available: true,
      unavailableReason: null,
      contentWarning: null,
      genre: null,
      isrc: null,
      trackPosition: null,
      likedAt: null,
    } as YandexTrack,
  });

  const input = [
    mk(1, 'Johnyboy', 'Холод 2'),
    mk(2, 'Oxxxymiron', 'miXXXtape III'),
    mk(3, 'Johnyboy', 'Холод 2'),
    mk(4, 'Artist C', null),
    mk(5, 'Oxxxymiron', 'miXXXtape III'),
  ];

  const grouped = groupTracksByAlbum(input).map((x) => x.source.index);
  assert.deepEqual(grouped, [1, 3, 2, 5, 4]);
});

test('resolveCandidateExternalLink returns target platform track URL first, then fallback track URL, then search URL', () => {
  const base: CandidateTrack = {
    id: 'dz-123',
    provider: 'deezer',
    title: 'Athens',
    version: null,
    artists: ['Oxxxymiron'],
    albumTitle: 'miXXXtape III',
    albumType: 'album',
    releaseYear: 2021,
    durationMs: 62000,
    coverUrl: null,
    isrc: null,
    explicit: true,
    previewUrl: null,
    platformLinks: {
      deezerId: '998877',
      deezerUrl: 'https://www.deezer.com/track/998877',
      spotifyId: 'spTrack11',
      spotifyUrl: 'https://open.spotify.com/track/spTrack11',
    },
  };

  assert.deepEqual(resolveCandidateExternalLink(base, 'spotify'), {
    url: 'https://open.spotify.com/track/spTrack11',
    platformLabel: 'Spotify',
  });

  // Fallback to actual found platform track when preferred target link is missing
  const deezerOnly: CandidateTrack = {
    ...base,
    platformLinks: { deezerId: '998877', deezerUrl: 'https://www.deezer.com/track/998877' },
  };
  assert.deepEqual(resolveCandidateExternalLink(deezerOnly, 'spotify'), {
    url: 'https://www.deezer.com/track/998877',
    platformLabel: 'Deezer',
  });

  // Search fallback when no platform links exist
  const noLinks: CandidateTrack = { ...base, platformLinks: {} };
  const fallback = resolveCandidateExternalLink(noLinks, 'tidal');
  assert.ok(fallback.url.startsWith('https://tidal.com/search?q='));
  assert.equal(fallback.platformLabel, 'Поиск Tidal');
});

test('applyCandidatePreview swaps bestMatch into review state without marking confirmed or exact', () => {
  const source: YandexTrack = {
    index: 1,
    id: 'ym-1',
    albumId: 'alb-1',
    title: 'After Dark',
    version: null,
    artists: ['Mr.Kitty'],
    albumTitle: 'Time',
    albumVersion: null,
    releaseYear: 2014,
    releaseDate: null,
    durationMs: 257000,
    coverUrl: null,
    available: true,
    unavailableReason: null,
    contentWarning: null,
    genre: null,
    isrc: null,
    trackPosition: null,
    likedAt: null,
  };

  const candA: CandidateTrack = {
    id: 'c-a',
    provider: 'spotify',
    title: 'After Dark',
    version: null,
    artists: ['Mr.Kitty'],
    albumTitle: 'Time',
    albumType: 'album',
    releaseYear: 2014,
    durationMs: 257000,
    coverUrl: 'https://example.com/a.jpg',
    isrc: null,
    explicit: false,
    previewUrl: null,
    platformLinks: { spotifyUrl: 'https://open.spotify.com/track/a' },
  };

  const candB: CandidateTrack = {
    ...candA,
    id: 'c-b',
    title: 'After Dark (Live)',
    version: 'Live',
    coverUrl: 'https://example.com/b.jpg',
    platformLinks: { spotifyUrl: 'https://open.spotify.com/track/b' },
  };

  const ranked = rankCandidates(source, [candA, candB]);
  const preview = applyCandidatePreview(source, ranked, candA);

  assert.equal(preview.bestMatch.id, 'c-a');
  assert.equal(preview.breakdown.status, 'review');
  assert.equal(preview.manualOverride, false);
  assert.equal(preview.userDecision, null);
});

test('buildOriginalSearchQuery and buildPlatformSearchUrl preserve original Cyrillic artist and title', () => {
  const cyrSource: YandexTrack = {
    index: 109,
    id: '109',
    albumId: '1',
    title: 'Зеркала',
    version: null,
    artists: ['Johnyboy'],
    albumTitle: 'Холод 2',
    albumVersion: null,
    releaseYear: 2012,
    releaseDate: null,
    durationMs: 188000,
    coverUrl: null,
    available: true,
    unavailableReason: null,
    contentWarning: null,
    genre: null,
    isrc: null,
    trackPosition: null,
    likedAt: null,
  };

  const query = buildOriginalSearchQuery(cyrSource);
  assert.equal(query, 'Johnyboy Зеркала');
  const url = buildPlatformSearchUrl(query, 'spotify');
  assert.equal(
    url,
    `https://open.spotify.com/search/${encodeURIComponent('Johnyboy Зеркала')}`
  );
  assert.equal(url.toLowerCase().includes('zerkala'), false);
});

test('foreign-provider detection and resetForeignCachedRecords clear stale Deezer matches under Spotify while keeping manual/native matches', () => {
  assert.equal(getExpectedCandidateProvider('spotify'), 'spotify');
  assert.equal(getExpectedCandidateProvider('tidal'), 'tidal');
  assert.equal(getExpectedCandidateProvider('apple'), 'itunes');
  assert.equal(getExpectedCandidateProvider('deezer'), 'deezer');

  const mkCand = (id: string, provider: CandidateTrack['provider']): CandidateTrack => ({
    id,
    provider,
    title: 'After Dark',
    version: null,
    artists: ['Mr.Kitty'],
    albumTitle: 'Time',
    albumType: 'album',
    releaseYear: 2014,
    durationMs: 257000,
    coverUrl: null,
    isrc: null,
    explicit: false,
    previewUrl: null,
    platformLinks: {},
  });

  const deezerCand = mkCand('dz-1', 'deezer');
  const spotifyCand = mkCand('sp-1', 'spotify');
  const demoCand = mkCand('dm-1', 'demo');

  assert.equal(isForeignProviderMatch(deezerCand, 'spotify'), true);
  assert.equal(isForeignProviderMatch(spotifyCand, 'spotify'), false);
  assert.equal(isForeignProviderMatch(demoCand, 'spotify'), false);
  assert.equal(isForeignProviderMatch(null, 'spotify'), false);

  const mkRecord = (
    id: string,
    cand: CandidateTrack | null,
    manualOverride: boolean
  ): TrackMatchRecord => ({
    source: {
      index: 1,
      id,
      albumId: 'alb',
      title: 'Track',
      version: null,
      artists: ['Artist'],
      albumTitle: 'Album',
      albumVersion: null,
      releaseYear: 2020,
      releaseDate: null,
      durationMs: 180000,
      coverUrl: null,
      available: true,
      unavailableReason: null,
      contentWarning: null,
      genre: null,
      isrc: null,
      trackPosition: null,
      likedAt: null,
    },
    bestMatch: cand,
    breakdown: {
      titleScore: 30,
      artistScore: 25,
      versionScore: 20,
      albumReleaseScore: 15,
      durationScore: 10,
      coverVisualScore: null,
      totalScore: cand ? 92 : 0,
      status: cand ? 'exact' : 'missing',
      reasons: [],
      warnings: [],
    },
    alternatives: cand ? [{ candidate: cand, breakdown: { titleScore: 30, artistScore: 25, versionScore: 20, albumReleaseScore: 15, durationScore: 10, coverVisualScore: null, totalScore: 92, status: 'exact', reasons: [], warnings: [] } }] : [],
    manualOverride,
    userDecision: manualOverride ? 'confirmed' : null,
    transferStatus: 'pending',
  });

  const recs = [
    mkRecord('1', deezerCand, false), // stale non-manual Deezer under Spotify -> must reset
    mkRecord('2', deezerCand, true),  // manually confirmed by user -> preserve
    mkRecord('3', spotifyCand, false), // valid Spotify match -> preserve
    mkRecord('4', null, false),        // missing -> preserve
  ];

  assert.equal(countForeignCachedRecords(recs, 'spotify'), 1);

  const cleaned = resetForeignCachedRecords(recs, 'spotify');
  assert.equal(cleaned[0].bestMatch, null);
  assert.equal(cleaned[0].breakdown.status, 'pending');
  assert.equal(cleaned[0].alternatives.length, 0);
  assert.equal(cleaned[1].bestMatch?.id, 'dz-1');
  assert.equal(cleaned[1].breakdown.status, 'exact');
  assert.equal(cleaned[2].bestMatch?.id, 'sp-1');
  assert.equal(cleaned[3].breakdown.status, 'missing');
  assert.equal(countForeignCachedRecords(cleaned, 'spotify'), 0);
});

test('same-album Deluxe Edition with matching cover ranks cleanly above unrelated releases and below standard album', () => {
  assert.equal(stripAlbumEditionTags('Rise (Deluxe Edition)'), 'Rise');
  assert.equal(stripAlbumEditionTags('Currents [Expanded Edition]'), 'Currents');

  const source: YandexTrack = {
    index: 812,
    id: '812',
    albumId: '8120',
    title: 'Not Gonna Die',
    version: null,
    artists: ['Skillet'],
    albumTitle: 'Rise',
    albumVersion: null,
    releaseYear: 2013,
    releaseDate: '2013-06-25',
    durationMs: 225000,
    coverUrl: null,
    available: true,
    unavailableReason: null,
    contentWarning: null,
    genre: 'rock',
    isrc: null,
    trackPosition: null,
    likedAt: null,
  };

  const vitalSigns: CandidateTrack = {
    id: 'sp-vital',
    provider: 'spotify',
    title: 'Not Gonna Die',
    version: null,
    artists: ['Skillet'],
    albumTitle: 'Vital Signs',
    albumType: 'album',
    releaseYear: null,
    durationMs: 225300,
    coverUrl: null,
    isrc: null,
    explicit: false,
    previewUrl: null,
    platformLinks: {},
  };

  const singleRelease: CandidateTrack = {
    ...vitalSigns,
    id: 'sp-single',
    albumTitle: 'Not Gonna Die',
    albumType: 'single',
  };

  const riseDeluxe: CandidateTrack = {
    ...vitalSigns,
    id: 'sp-deluxe',
    albumTitle: 'Rise (Deluxe Edition)',
    albumType: 'album',
  };

  const riseStandard: CandidateTrack = {
    ...vitalSigns,
    id: 'sp-std',
    albumTitle: 'Rise',
    albumType: 'album',
  };

  // Without standard edition: Deluxe (same base album + matching 89% cover) must beat Vital Signs & Single
  const withoutStandard = rankCandidates(source, [vitalSigns, singleRelease, riseDeluxe], {
    'sp-vital': 40,
    'sp-single': 42,
    'sp-deluxe': 89,
  });
  assert.equal(withoutStandard[0].candidate.id, 'sp-deluxe');
  assert.ok(withoutStandard[0].breakdown.totalScore >= 88);
  assert.ok(withoutStandard[0].breakdown.totalScore > withoutStandard[1].breakdown.totalScore + 15);
  assert.equal(withoutStandard[0].breakdown.status, 'review');

  // With standard edition present: standard Rise must beat Deluxe and auto-confirm as exact
  const withStandard = rankCandidates(source, [riseDeluxe, riseStandard, vitalSigns], {
    'sp-deluxe': 89,
    'sp-std': 94,
    'sp-vital': 40,
  });
  assert.equal(withStandard[0].candidate.id, 'sp-std');
  assert.equal(withStandard[0].breakdown.status, 'exact');
  assert.ok(withStandard[0].breakdown.totalScore > withStandard[1].breakdown.totalScore);
});

test('computeCoverVectorSimilarity separates unrelated artwork from near-identical edition artwork', () => {
  const artA = Array.from({ length: 48 }, (_, i) => ((i % 7) + 1) / 8);
  const artASlightlyCompressed = artA.map((v, i) => Math.max(0, Math.min(1, v + (i % 2 === 0 ? 0.03 : -0.02))));
  const artInverted = artA.map((v) => 1 - v);

  const sameScore = computeCoverVectorSimilarity(artA, artASlightlyCompressed);
  const diffScore = computeCoverVectorSimilarity(artA, artInverted);

  assert.ok(sameScore !== null && sameScore >= 90);
  assert.ok(diffScore !== null && diffScore <= 35);
});

test('neutral Original Mix / Album Version / prod. tags do not trigger remix -45 penalty', () => {
  const artalasky: YandexTrack = {
    index: 332,
    id: 'ym-332',
    albumId: 'alb-332',
    title: 'Ночная смена',
    version: null,
    artists: ['Artalasky'],
    albumTitle: 'Ночная смена',
    albumVersion: null,
    releaseYear: 2021,
    releaseDate: null,
    durationMs: 185000,
    coverUrl: null,
    available: true,
    unavailableReason: null,
    contentWarning: null,
    genre: null,
    isrc: null,
    trackPosition: null,
    likedAt: null,
  };

  const candOriginalMix: CandidateTrack = {
    id: 'sp-orig-mix',
    provider: 'spotify',
    title: 'Ночная смена (Original Mix)',
    version: 'Original Mix',
    artists: ['Artalasky'],
    albumTitle: 'Ночная смена',
    albumType: 'single',
    releaseYear: 2021,
    durationMs: 185100,
    coverUrl: null,
    isrc: null,
    explicit: false,
    previewUrl: null,
    platformLinks: {},
  };

  const mixRes = scoreCandidateMatch(artalasky, candOriginalMix, 92);
  assert.equal(mixRes.status, 'exact');
  assert.equal(mixRes.versionScore, 20);

  const tyrone: YandexTrack = {
    ...artalasky,
    index: 410,
    id: 'ym-410',
    title: 'Sink Or Swim',
    artists: ['Tyrone Wells'],
    albumTitle: 'Remain',
    releaseYear: 2009,
    durationMs: 215000,
  };

  const candAlbumVersion: CandidateTrack = {
    id: 'sp-alb-ver',
    provider: 'spotify',
    title: 'Sink Or Swim (Album Version)',
    version: 'Album Version',
    artists: ['Tyrone Wells'],
    albumTitle: 'Remain',
    albumType: 'album',
    releaseYear: 2009,
    durationMs: 215200,
    coverUrl: null,
    isrc: null,
    explicit: false,
    previewUrl: null,
    platformLinks: {},
  };

  const albVerRes = scoreCandidateMatch(tyrone, candAlbumVersion, 86);
  assert.equal(albVerRes.status, 'exact');
  assert.equal(albVerRes.versionScore, 20);

  const sundrome: YandexTrack = {
    ...artalasky,
    index: 310,
    id: 'ym-310',
    title: 'В пластиковом мире',
    version: 'prod. NOYY',
    artists: ['$undrome'],
    albumTitle: 'В пластиковом мире',
    releaseYear: 2020,
    durationMs: 140000,
  };

  const candProd: CandidateTrack = {
    id: 'sp-prod',
    provider: 'spotify',
    title: 'В пластиковом мире (prod. NOYY)',
    version: 'prod. NOYY',
    artists: ['$undrome'],
    albumTitle: 'В пластиковом мире (prod. NOYY)',
    albumType: 'single',
    releaseYear: 2020,
    durationMs: 140100,
    coverUrl: null,
    isrc: null,
    explicit: true,
    previewUrl: null,
    platformLinks: {},
  };

  const prodRes = scoreCandidateMatch(sindromeOrSundrome(sundrome), candProd, 88);
  assert.equal(prodRes.status, 'exact');
  assert.equal(prodRes.versionScore, 20);
  assert.equal(prodRes.albumReleaseScore, 15);
});

function sindromeOrSundrome(track: YandexTrack): YandexTrack {
  return track;
}

test('Cyrillic МС matches Latin MC in artist comparison with full artistScore', () => {
  const source: YandexTrack = {
    index: 338,
    id: 'ym-338',
    albumId: 'alb-338',
    title: 'Батя в здании',
    version: null,
    artists: ['МС Хованский'],
    albumTitle: 'Моё гэнгста',
    albumVersion: null,
    releaseYear: 2017,
    releaseDate: null,
    durationMs: 147000,
    coverUrl: null,
    available: true,
    unavailableReason: null,
    contentWarning: null,
    genre: 'rap',
    isrc: null,
    trackPosition: null,
    likedAt: null,
  };

  const cand: CandidateTrack = {
    id: 'sp-mc',
    provider: 'spotify',
    title: 'Батя в здании',
    version: null,
    artists: ['MC Хованский'],
    albumTitle: 'Моё гэнгста',
    albumType: 'album',
    releaseYear: 2017,
    durationMs: 147200,
    coverUrl: null,
    isrc: null,
    explicit: true,
    previewUrl: null,
    platformLinks: {},
  };

  const breakdown = scoreCandidateMatch(source, cand, 90);
  assert.equal(breakdown.artistScore, 25);
  assert.equal(breakdown.status, 'exact');
});

test('computeCoverVectorSimilarity tolerates brightness shifts and corner stickers while rejecting unrelated art', () => {
  // 256 pixels * 3 channels = 768 floats (16x16 RGB)
  const baseVec: number[] = [];
  for (let p = 0; p < 256; p++) {
    const r = ((p % 16) / 15) * 0.6 + 0.15;
    const g = (Math.floor(p / 16) / 15) * 0.5 + 0.12;
    const b = ((p % 5) / 4) * 0.4 + 0.1;
    baseVec.push(r, g, b);
  }

  // Shifted +0.16 brightness + high-contrast white Parental Advisory badge in bottom-right corner (20 pixels)
  const shiftedWithSticker = [...baseVec];
  for (let p = 0; p < 256; p++) {
    const row = Math.floor(p / 16);
    const col = p % 16;
    const isSticker = row >= 12 && col >= 11; // 20/256 (~7.8% pixels)
    const i = p * 3;
    if (isSticker) {
      shiftedWithSticker[i] = 0.98;
      shiftedWithSticker[i + 1] = 0.98;
      shiftedWithSticker[i + 2] = 0.98;
    } else {
      shiftedWithSticker[i] = Math.min(1, shiftedWithSticker[i] + 0.16);
      shiftedWithSticker[i + 1] = Math.min(1, shiftedWithSticker[i + 1] + 0.16);
      shiftedWithSticker[i + 2] = Math.min(1, shiftedWithSticker[i + 2] + 0.16);
    }
  }

  const unrelatedInverted = baseVec.map((v) => 1 - v);

  const sameScore = computeCoverVectorSimilarity(baseVec, shiftedWithSticker);
  const diffScore = computeCoverVectorSimilarity(baseVec, unrelatedInverted);

  assert.ok(sameScore !== null && sameScore >= 85, `Expected >= 85, got ${sameScore}`);
  assert.ok(diffScore !== null && diffScore <= 45, `Expected <= 45, got ${diffScore}`);
});

test('review status caps totalScore at 92 so compilation/reissue warnings never show confusing 100%', () => {
  const source: YandexTrack = {
    index: 436,
    id: 'ym-436',
    albumId: 'alb-436',
    title: 'Where Is My Mind?',
    version: null,
    artists: ['Pixies'],
    albumTitle: 'Surfer Rosa',
    albumVersion: null,
    releaseYear: 1988,
    releaseDate: null,
    durationMs: 233000,
    coverUrl: null,
    available: true,
    unavailableReason: null,
    contentWarning: null,
    genre: 'rock',
    isrc: 'US4AD8800107',
    trackPosition: null,
    likedAt: null,
  };

  const compilationCand: CandidateTrack = {
    id: 'sp-comp-436',
    provider: 'spotify',
    title: 'Where Is My Mind?',
    version: null,
    artists: ['Pixies'],
    albumTitle: 'Wave of Mutilation: Best of Pixies',
    albumType: 'compilation',
    releaseYear: 2004,
    durationMs: 233000,
    coverUrl: null,
    isrc: 'US4AD8800107',
    explicit: false,
    previewUrl: null,
    platformLinks: {},
  };

  const breakdown = scoreCandidateMatch(source, compilationCand, 95);
  assert.equal(breakdown.status, 'review');
  assert.ok(breakdown.totalScore <= 92, `Expected <= 92, got ${breakdown.totalScore}`);
});

test('transfer helpers extract Deezer arl cookies, Bearer tokens, and fallback track IDs from URLs', () => {
  const sampleArl = 'a'.repeat(192);
  assert.equal(extractDeezerArl(sampleArl), sampleArl);
  assert.equal(extractDeezerArl(`sid=xyz123; arl=${sampleArl}; dz_lang=ru`), sampleArl);
  assert.equal(extractDeezerArl(JSON.stringify({ arl: sampleArl })), sampleArl);
  assert.equal(extractDeezerArl('short'), null);

  assert.equal(extractBearerToken('Bearer my_tok_123'), 'my_tok_123');
  assert.equal(extractBearerToken('{"accessToken":"sp_tok_abc"}'), 'sp_tok_abc');

  assert.equal(
    extractTrackIdFromUrl('https://open.spotify.com/track/4iV5W9uYEdYUVa79Axb7Rh?si=123', 'spotify'),
    '4iV5W9uYEdYUVa79Axb7Rh'
  );
  assert.equal(extractTrackIdFromUrl('https://listen.tidal.com/track/777001', 'tidal'), '777001');
  assert.equal(extractTrackIdFromUrl('https://www.deezer.com/ru/track/13456789', 'deezer'), '13456789');

  const urlOnlyRecord: Pick<TrackMatchRecord, 'bestMatch'> = {
    bestMatch: {
      id: 'cand-url',
      provider: 'deezer',
      title: 'Test',
      version: null,
      artists: ['Artist'],
      albumTitle: 'Album',
      albumType: 'album',
      releaseYear: 2020,
      durationMs: 180000,
      coverUrl: null,
      isrc: null,
      explicit: false,
      previewUrl: null,
      platformLinks: {
        deezerUrl: 'https://www.deezer.com/track/55443322',
        spotifyUrl: 'https://open.spotify.com/track/abc999XYZ',
        tidalUrl: 'https://tidal.com/browse/track/998877',
      },
    },
  };

  assert.equal(getTransferTargetId(urlOnlyRecord, 'deezer'), '55443322');
  assert.equal(getTransferTargetId(urlOnlyRecord, 'spotify'), 'abc999XYZ');
  assert.equal(getTransferTargetId(urlOnlyRecord, 'tidal'), '998877');
  assert.equal(parseRetryAfterMs('6'), 6000);
  assert.equal(parseRetryAfterMs('120'), 20000);
});

test('filterEligibleTransferRecords preserves oldest-first order and filters remaining/error queues', () => {
  const mkRec = (
    index: number,
    status: 'exact' | 'review' | 'missing',
    transferStatus: TrackMatchRecord['transferStatus']
  ): TrackMatchRecord => ({
    source: {
      index,
      id: `ym-${index}`,
      albumId: 'alb',
      title: `Track ${index}`,
      version: null,
      artists: ['Artist'],
      albumTitle: 'Album',
      albumVersion: null,
      releaseYear: 2022,
      releaseDate: null,
      durationMs: 180000,
      coverUrl: null,
      available: true,
      unavailableReason: null,
      contentWarning: null,
      genre: null,
      isrc: null,
      trackPosition: null,
      likedAt: null,
    },
    bestMatch: null,
    breakdown: {
      titleScore: 30,
      artistScore: 25,
      versionScore: 20,
      albumReleaseScore: 15,
      durationScore: 10,
      coverVisualScore: null,
      totalScore: 100,
      status,
      reasons: [],
      warnings: [],
    },
    alternatives: [],
    manualOverride: false,
    transferStatus,
  });

  const recs = [
    mkRec(1, 'exact', 'transferred'),
    mkRec(2, 'review', 'pending'),
    mkRec(3, 'exact', 'error'),
    mkRec(4, 'exact', 'pending'),
  ];

  const remainingExact = filterEligibleTransferRecords(recs, {
    onlyConfirmedExact: true,
    preserveOldestFirst: true,
    mode: 'remaining',
  });
  assert.deepEqual(
    remainingExact.map((r) => r.source.index),
    [4, 3]
  );

  const errorOnly = filterEligibleTransferRecords(recs, {
    onlyConfirmedExact: true,
    preserveOldestFirst: true,
    mode: 'errors',
  });
  assert.deepEqual(
    errorOnly.map((r) => r.source.index),
    [3]
  );

  const withReview = filterEligibleTransferRecords(recs, {
    onlyConfirmedExact: false,
    preserveOldestFirst: false,
    mode: 'all',
  });
  assert.deepEqual(
    withReview.map((r) => r.source.index),
    [1, 2, 3, 4]
  );
});

test('Deezer gateway validators reject false/error results, detect DATA_EXISTS, merge cookies, and check Spotify expiry', () => {
  // Never treat results: false as transferred!
  assert.equal(isDeezerGatewaySuccess({ error: [], results: false }), false);
  assert.equal(isDeezerGatewaySuccess({ error: [], results: null }), false);
  assert.equal(isDeezerGatewaySuccess({ error: { VALID_TOKEN_REQUIRED: 'Invalid CSRF' }, results: true }), false);
  assert.equal(isDeezerGatewaySuccess({ error: [], results: true }), true);
  assert.equal(isDeezerGatewaySuccess({ error: {}, results: { USER: {} } }), true);

  assert.equal(isDeezerDataExistsError({ error: { DATA_EXISTS: 'Track already exists' } }), true);
  assert.equal(isDeezerDataExistsError({ error: [] }), false);

  const mergedCookie = mergeSetCookiesToHeader(
    ['sid=fr999abc; Path=/; HttpOnly', 'dzr_uniq_id=dzr123; Path=/'],
    'my_arl_token'
  );
  assert.ok(mergedCookie.includes('sid=fr999abc'));
  assert.ok(mergedCookie.includes('dzr_uniq_id=dzr123'));
  assert.ok(mergedCookie.includes('arl=my_arl_token'));

  const now = 1_700_000_000_000;
  assert.equal(
    shouldAcceptSpotifyScriptSession(
      {
        accessToken: 'BQ_valid_non_anonymous_token_123456',
        isAnonymous: false,
        accessTokenExpirationTimestampMs: now + 120_000,
      },
      now
    ),
    true
  );
  assert.equal(
    shouldAcceptSpotifyScriptSession(
      {
        accessToken: 'BQ_expired_token_123456789012345',
        isAnonymous: false,
        accessTokenExpirationTimestampMs: now + 5_000,
      },
      now
    ),
    false
  );
  assert.equal(
    shouldAcceptSpotifyScriptSession(
      {
        accessToken: 'BQ_anon_token_123456789012345678',
        isAnonymous: true,
        accessTokenExpirationTimestampMs: now + 120_000,
      },
      now
    ),
    false
  );
});

test('fetchSpotifyWithFallback omits client-token first and retries with client-token on 400/403, while buildRetryAndContinueQueue resumes entire tail', async () => {
  const seenHeaders: Array<Record<string, string>> = [];
  const mockFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const hdrs = (init?.headers || {}) as Record<string, string>;
    seenHeaders.push(hdrs);
    if (!hdrs['client-token']) {
      return new Response('bad request', { status: 400 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  const res = await fetchSpotifyWithFallback(
    'https://api.spotify.com/v1/me',
    { method: 'GET' },
    'sp-bearer-123',
    'sp-client-456',
    mockFetch
  );
  assert.equal(res.status, 200);
  assert.equal(seenHeaders.length, 2);
  assert.equal(seenHeaders[0]['client-token'], undefined);
  assert.match(seenHeaders[0]['User-Agent'] || '', /Chrome\//);
  assert.equal(seenHeaders[1]['client-token'], 'sp-client-456');

  assert.equal(isPlausibleSpotifyWebToken('BQA_valid_mock_spotify_token_12345678901234567890'), true);
  assert.equal(isPlausibleSpotifyWebToken('short_tok'), false);
  assert.equal(isPlausibleSpotifyWebToken('BQA invalid whitespace token 12345678901234567890'), false);
  assert.equal(isPlausibleSpotifyWebToken('BQA_invalid_chars_<script>_12345678901234567890'), false);

  // If first attempt succeeds without client-token, do not issue a second call
  const cleanHeaders: Array<Record<string, string>> = [];
  const okFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    cleanHeaders.push((init?.headers || {}) as Record<string, string>);
    return new Response(JSON.stringify({ id: 'u1' }), { status: 200 });
  }) as typeof fetch;

  const okRes = await fetchSpotifyWithFallback(
    'https://api.spotify.com/v1/me',
    { method: 'GET' },
    'sp-bearer-123',
    'sp-client-456',
    okFetch
  );
  assert.equal(okRes.status, 200);
  assert.equal(cleanHeaders.length, 1);
  assert.equal(cleanHeaders[0]['client-token'], undefined);

  // buildRetryAndContinueQueue places stopped track first and preserves remaining tracks
  const mkRec = (id: string, index: number): TrackMatchRecord => ({
    source: {
      index,
      id,
      albumId: null,
      title: `Track ${id}`,
      version: null,
      artists: ['Artist'],
      albumTitle: null,
      albumVersion: null,
      releaseYear: null,
      releaseDate: null,
      durationMs: 180000,
      coverUrl: null,
      available: true,
      unavailableReason: null,
      contentWarning: null,
      genre: null,
      isrc: null,
      trackPosition: null,
      likedAt: null,
    },
    candidates: [],
    bestMatch: null,
    coverSimilarity: null,
    breakdown: {
      status: 'exact',
      totalScore: 100,
      titleScore: 40,
      artistScore: 30,
      versionScore: 15,
      durationScore: 10,
      albumScore: 5,
      reasons: [],
      warnings: [],
    },
    userDecision: 'auto',
    manualOverride: false,
    transferStatus: id === 't2' ? 'error' : 'not_transferred',
  });

  const ordered = [mkRec('t1', 1), mkRec('t2', 2), mkRec('t3', 3), mkRec('t4', 4)];
  const resumed = buildRetryAndContinueQueue(ordered, 't2');
  assert.deepEqual(
    resumed.map((r) => r.source.id),
    ['t2', 't1', 't3', 't4']
  );
});

test('Deezer gateway favorite helpers call song.addFavorites and song.removeFavorites with IDS and parse favorite lists', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const mockDeezerFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    calls.push({ url: String(url), body });
    return new Response(JSON.stringify({ error: [], results: true }), { status: 200 });
  }) as typeof fetch;

  const addRes = await executeDeezerAddFavorite(
    '1615812912',
    'tok123',
    'sid=fr1; arl=arl1',
    mockDeezerFetch
  );
  assert.equal(addRes.ok, true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.includes('method=song.addFavorites'));
  assert.deepEqual(calls[0].body, { IDS: ['1615812912'] });

  const rmRes = await executeDeezerRemoveFavorite(
    ['1615812912', '998877'],
    null,
    'tok123',
    'sid=fr1; arl=arl1',
    mockDeezerFetch
  );
  assert.equal(rmRes.ok, true);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].url.includes('method=song.removeFavorites'));
  assert.deepEqual(calls[1].body, { IDS: ['1615812912', '998877'] });

  // Auth error detection stops immediately instead of falling back blindly
  const authMock = (async () =>
    new Response(
      JSON.stringify({ error: { NEED_USER_AUTH_REQUIRED: 'Require user auth' }, results: {} }),
      { status: 200 }
    )) as typeof fetch;
  const authOutcome = await executeDeezerAddFavorite('1615812912', 'tok', 'arl=bad', authMock);
  assert.equal(authOutcome.ok, false);
  assert.equal(authOutcome.authError, true);

  assert.equal(isDeezerAuthError({ error: { NEED_USER_AUTH_REQUIRED: 'Require user auth' } }), true);
  assert.equal(isDeezerCsrfError({ error: { VALID_TOKEN_REQUIRED: 'Invalid CSRF' } }), true);
  assert.deepEqual(
    extractDeezerFavoriteIdsFromResponse({
      results: { data: [{ SNG_ID: '111' }, { SNG_ID: 222 }, { id: '333' }, { SNG_ID: '111' }] },
    }),
    ['111', '222', '333']
  );

  const fallbackCookie = mergeSetCookiesToHeader([], 'my_arl', 'fr_sess_99');
  assert.ok(fallbackCookie.includes('sid=fr_sess_99'));
  assert.ok(fallbackCookie.includes('arl=my_arl'));
});

test('Deezer QUOTA_ERROR stops immediately with rateLimited=true without burning fallback attempts', async () => {
  assert.equal(
    isDeezerQuotaError({ error: { QUOTA_ERROR: 'Quota exceeded on playlist add songs' } }),
    true
  );
  assert.equal(isDeezerQuotaError({ error: [] }), false);

  let callCount = 0;
  const quotaMock = (async () => {
    callCount++;
    return new Response(
      JSON.stringify({
        error: { QUOTA_ERROR: 'Quota exceeded on playlist add songs' },
        results: {},
      }),
      { status: 200 }
    );
  }) as typeof fetch;

  const res = await executeDeezerAddFavorite('1615812912', 'tok', 'sid=1; arl=2', quotaMock);
  assert.equal(res.ok, false);
  assert.equal(res.rateLimited, true);
  assert.equal(callCount, 1);

  const rmRes = await executeDeezerRemoveFavorite(['1615812912'], null, 'tok', 'sid=1; arl=2', quotaMock);
  assert.equal(rmRes.ok, false);
  assert.equal(rmRes.rateLimited, true);
  assert.equal(callCount, 2);
});

test('Spotify catalog search uses Pathfinder, caches queries, survives REST ISRC 429 cooldown, and parses embed fallback', async () => {
  resetSpotifySearchStateForTests();

  const seenUrls: string[] = [];
  const mockFetch = (async (url: RequestInfo | URL) => {
    const u = String(url);
    seenUrls.push(u);

    if (u.includes('api.spotify.com/v1/search?q=isrc')) {
      return new Response('rate limited', {
        status: 429,
        headers: { 'Retry-After': '15' },
      });
    }

    if (u.includes('api-partner.spotify.com/pathfinder/v1/query')) {
      return new Response(
        JSON.stringify({
          data: {
            searchV2: {
              tracksV2: {
                items: [
                  {
                    item: {
                      data: {
                        __typename: 'Track',
                        uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
                        name: 'After Dark',
                        duration: { totalMilliseconds: 257000 },
                        contentRating: { label: 'NONE' },
                        artists: { items: [{ profile: { name: 'Mr.Kitty' } }] },
                        albumOfTrack: {
                          name: 'Time',
                          type: 'ALBUM',
                          date: { year: 2014 },
                          coverArt: {
                            sources: [{ url: 'https://i.scdn.co/image/cover300', width: 300 }],
                          },
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        }),
        { status: 200 }
      );
    }

    if (u.includes('open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT')) {
      return new Response(
        `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
          props: {
            pageProps: {
              state: {
                data: {
                  entity: {
                    id: '4cOdK2wGLETKBW3PvgPWqT',
                    name: 'After Dark',
                    duration: 257000,
                    isExplicit: false,
                    releaseDate: { isoString: '2014-08-11T00:00:00Z' },
                    artists: [{ name: 'Mr.Kitty' }],
                    visualIdentity: {
                      image: [{ url: 'https://i.scdn.co/image/embed300', maxWidth: 300 }],
                    },
                  },
                },
              },
            },
          },
        })}</script></html>`,
        { status: 200 }
      );
    }

    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  // ISRC 429 triggers REST cooldown WITHOUT stalling the batch
  const isrcOutcome = await searchSpotifyCatalog('isrc:USK9D1400104', 'sp-web-tok', {
    clientToken: 'sp-client-tok',
    fetchImpl: mockFetch,
  });
  assert.equal(isrcOutcome.rateLimited, undefined);
  assert.equal(isSpotifyWebApiInCooldown(), true);

  // Subsequent text query goes straight to Pathfinder & caches result
  const textOutcome = await searchSpotifyCatalog('Mr.Kitty After Dark', 'sp-web-tok', {
    clientToken: 'sp-client-tok',
    fetchImpl: mockFetch,
  });
  assert.equal(textOutcome.items.length, 1);
  assert.equal(textOutcome.items[0].provider, 'spotify');
  assert.equal(textOutcome.items[0].platformLinks.spotifyId, '4cOdK2wGLETKBW3PvgPWqT');
  assert.equal(textOutcome.items[0].albumTitle, 'Time');

  const countBeforeCacheHit = seenUrls.length;
  const cachedOutcome = await searchSpotifyCatalog('Mr.Kitty After Dark', 'sp-web-tok', {
    clientToken: 'sp-client-tok',
    fetchImpl: mockFetch,
  });
  assert.equal(cachedOutcome.items.length, 1);
  assert.equal(seenUrls.length, countBeforeCacheHit);

  // Direct embed track fallback parser
  const embedCand = await fetchSpotifyEmbedTrack('4cOdK2wGLETKBW3PvgPWqT', mockFetch);
  assert.ok(embedCand);
  assert.equal(embedCand?.title, 'After Dark');
  assert.equal(embedCand?.durationMs, 257000);

  // Defensive mapper ignores non-Track wrappers
  assert.equal(mapPathfinderTrackItem({ data: { __typename: 'Artist', name: 'X' } }), null);
});

test('computeTransferRateLimitDelayMs starts Deezer waits at 15s and reconcileTransferBatch deduplicates retried tracks', () => {
  // Deezer quota / 429 retry starts directly at 15s on attempt 1
  assert.equal(
    computeTransferRateLimitDelayMs({ service: 'deezer', retryAfterMs: 15000, attempt: 1 }),
    15000
  );
  assert.equal(
    computeTransferRateLimitDelayMs({ service: 'deezer', retryAfterMs: 7000, attempt: 1 }),
    15000
  );
  assert.equal(
    computeTransferRateLimitDelayMs({ service: 'deezer', retryAfterMs: 15000, attempt: 2 }),
    18000
  );
  assert.equal(
    computeTransferHttpRetryDelayMs({
      service: 'deezer',
      status: 429,
      retryAfterHeader: null,
      attempt: 1,
    }),
    15000
  );

  // Batch reconciliation across partial rate-limit retries never double-counts or drifts
  const runStatuses = new Map<string, TrackMatchRecord['transferStatus']>();

  const batch1 = reconcileTransferBatch({
    runStatuses,
    itemResults: [
      { trackId: 't1', status: 'transferred' },
      { trackId: 't2', status: 'transferred' },
    ],
    autoRetryErrorIds: new Set(),
    total: 5,
  });
  assert.equal(batch1.completedIds.size, 2);
  assert.equal(batch1.stats.done, 2);
  assert.equal(batch1.stats.transferred, 2);

  // Simulate an auto-retried error on t3 and a duplicate t2 entry in a retry response
  const batch2 = reconcileTransferBatch({
    runStatuses,
    itemResults: [
      { trackId: 't2', status: 'transferred' },
      { trackId: 't3', status: 'error', error: 'Transient error' },
    ],
    autoRetryErrorIds: new Set(['t3']),
    total: 5,
  });
  assert.deepEqual(Array.from(batch2.completedIds), ['t2']);
  assert.equal(batch2.stats.done, 2);
  assert.equal(batch2.stats.transferred, 2);
  assert.equal(batch2.stats.errors, 0);

  // t3 succeeds on retry along with t4, t5; t6 stops with error and MUST NOT increment done
  const batch3 = reconcileTransferBatch({
    runStatuses,
    itemResults: [
      { trackId: 't3', status: 'transferred' },
      { trackId: 't4', status: 'reliked' },
      { trackId: 't5', status: 'skipped' },
      { trackId: 't6', status: 'error', error: 'Rejected by service' },
    ],
    autoRetryErrorIds: new Set(),
    total: 6,
  });
  assert.deepEqual(batch3.stats, {
    done: 5,
    total: 6,
    transferred: 3,
    reliked: 1,
    skipped: 1,
    errors: 1,
  });
});

test('buildZipArchive produces valid PKZIP headers, CRC32, and EOCD metadata', () => {
  const helloBytes = new TextEncoder().encode('hello trackmirror');
  const crc = computeCrc32(helloBytes);
  assert.equal(crc >>> 0, crc);

  const zip = buildZipArchive([
    { name: 'trackmirror-extension/manifest.json', data: new TextEncoder().encode('{"manifest_version":3}') },
    { name: 'trackmirror-extension/hello.txt', data: helloBytes },
  ]);

  assert.equal(zip[0], 0x50);
  assert.equal(zip[1], 0x4b);
  assert.equal(zip[2], 0x03);
  assert.equal(zip[3], 0x04);

  const eocdOffset = zip.length - 22;
  assert.equal(zip[eocdOffset], 0x50);
  assert.equal(zip[eocdOffset + 1], 0x4b);
  assert.equal(zip[eocdOffset + 2], 0x05);
  assert.equal(zip[eocdOffset + 3], 0x06);

  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  assert.equal(view.getUint16(eocdOffset + 8, true), 2);
  assert.equal(view.getUint16(eocdOffset + 10, true), 2);
});

test('resolvePrimaryFlowAction separates matching first and transfer second cleanly', () => {
  assert.deepEqual(
    resolvePrimaryFlowAction({
      activeTab: 'matching',
      hasLibrary: false,
      targetService: 'spotify',
      hasTargetSession: false,
      pendingCount: 0,
      exactCount: 0,
      eligibleCount: 0,
      remainingTransferCount: 0,
      doneTransferCount: 0,
      isMatching: false,
      isTransferring: false,
      isClearingLikes: false,
    }),
    { kind: 'connect_yandex', disabled: false }
  );

  assert.deepEqual(
    resolvePrimaryFlowAction({
      activeTab: 'matching',
      hasLibrary: true,
      targetService: 'spotify',
      hasTargetSession: false,
      pendingCount: 10,
      exactCount: 0,
      eligibleCount: 0,
      remainingTransferCount: 0,
      doneTransferCount: 0,
      isMatching: false,
      isTransferring: false,
      isClearingLikes: false,
    }),
    { kind: 'connect_target', disabled: false }
  );

  // Deezer allows matching even before arl cookie is connected
  assert.deepEqual(
    resolvePrimaryFlowAction({
      activeTab: 'matching',
      hasLibrary: true,
      targetService: 'deezer',
      hasTargetSession: false,
      pendingCount: 5,
      exactCount: 4,
      eligibleCount: 4,
      remainingTransferCount: 4,
      doneTransferCount: 0,
      isMatching: false,
      isTransferring: false,
      isClearingLikes: false,
    }),
    { kind: 'match_pending', disabled: false }
  );

  // On matching tab after all tracks matched, CTA routes to transfer tab without auto-starting
  assert.deepEqual(
    resolvePrimaryFlowAction({
      activeTab: 'matching',
      hasLibrary: true,
      targetService: 'deezer',
      hasTargetSession: true,
      pendingCount: 0,
      exactCount: 9,
      eligibleCount: 9,
      remainingTransferCount: 9,
      doneTransferCount: 0,
      isMatching: false,
      isTransferring: false,
      isClearingLikes: false,
    }),
    { kind: 'go_to_transfer', disabled: false }
  );

  // On transfer tab with partial progress, CTA resumes remaining tracks
  assert.deepEqual(
    resolvePrimaryFlowAction({
      activeTab: 'transfer',
      hasLibrary: true,
      targetService: 'deezer',
      hasTargetSession: true,
      pendingCount: 0,
      exactCount: 9,
      eligibleCount: 9,
      remainingTransferCount: 3,
      doneTransferCount: 6,
      isMatching: false,
      isTransferring: false,
      isClearingLikes: false,
    }),
    { kind: 'transfer_remaining', disabled: false }
  );

  assert.deepEqual(
    resolvePrimaryFlowAction({
      activeTab: 'transfer',
      hasLibrary: true,
      targetService: 'deezer',
      hasTargetSession: true,
      pendingCount: 0,
      exactCount: 9,
      eligibleCount: 9,
      remainingTransferCount: 0,
      doneTransferCount: 9,
      isMatching: false,
      isTransferring: false,
      isClearingLikes: false,
    }),
    { kind: 'all_done', disabled: true }
  );
});

test('mapWithConcurrency preserves order and bounds parallelism while chunkArray splits cleanly', async () => {
  assert.deepEqual(chunkArray([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunkArray([], 5), []);

  let active = 0;
  let maxActive = 0;
  const inputs = [40, 10, 30, 5, 25, 15, 20];
  const outputs = await mapWithConcurrency(inputs, 3, async (delayMs, idx) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, delayMs));
    active--;
    return `${idx}:${delayMs}`;
  });

  assert.ok(maxActive <= 3 && maxActive >= 2);
  assert.deepEqual(
    outputs,
    inputs.map((v, idx) => `${idx}:${v}`)
  );
});

test('Spotify preferClientToken, token deduplication, and Deezer session cache cut redundant calls', async () => {
  resetSpotifySearchStateForTests();

  // 4 concurrent client-token requests should trigger only 1 HTTP call
  let clientTokCalls = 0;
  const mockClientTokFetch = (async () => {
    clientTokCalls++;
    await new Promise((r) => setTimeout(r, 15));
    return new Response(
      JSON.stringify({ granted_token: { token: 'anon-ct-123', expires_after_seconds: 1800 } }),
      { status: 200 }
    );
  }) as typeof fetch;

  const ctResults = await Promise.all([
    getSpotifyWebClientToken(mockClientTokFetch),
    getSpotifyWebClientToken(mockClientTokFetch),
    getSpotifyWebClientToken(mockClientTokFetch),
    getSpotifyWebClientToken(mockClientTokFetch),
  ]);
  assert.equal(clientTokCalls, 1);
  assert.deepEqual(ctResults, ['anon-ct-123', 'anon-ct-123', 'anon-ct-123', 'anon-ct-123']);

  // preferClientToken skips initial 400/403 probe round-trip after hint is learned
  const tok = 'sp-user-token-0123456789abcdefghijklmnopqrstuvwxyz';
  invalidateSpotifyTokenHint(tok);
  const hint = getSpotifyTokenHint(tok);
  let sentRequests = 0;
  const probeFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    sentRequests++;
    const hdrs = (init?.headers || {}) as Record<string, string>;
    if (!hdrs['client-token']) {
      return new Response('missing client-token', { status: 403 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  const r1 = await fetchSpotifyWithFallback(
    'https://api.spotify.com/v1/me/tracks',
    { method: 'PUT' },
    tok,
    'ct-xyz',
    probeFetch,
    {
      preferClientToken: hint.preferClientToken,
      onClientTokenNeeded: () => {
        hint.preferClientToken = true;
      },
    }
  );
  assert.equal(r1.status, 200);
  assert.equal(sentRequests, 2);
  assert.equal(hint.preferClientToken, true);

  const r2 = await fetchSpotifyWithFallback(
    'https://api.spotify.com/v1/me/tracks',
    { method: 'PUT' },
    tok,
    'ct-xyz',
    probeFetch,
    { preferClientToken: hint.preferClientToken }
  );
  assert.equal(r2.status, 200);
  assert.equal(sentRequests, 3); // only 1 call on second request!

  // Deezer session cache avoids repeating deezer.getUserData across batches
  const sampleArl = 'z'.repeat(128);
  invalidateDeezerSessionCache(sampleArl);
  let dzInitCalls = 0;
  const dzFetch = (async () => {
    dzInitCalls++;
    return new Response(
      JSON.stringify({
        error: [],
        results: {
          USER: { USER_ID: 777, LOVEDTRACKS_ID: '888' },
          checkForm: `csrf-${dzInitCalls}`,
          SESSION_ID: 'sid-1',
        },
      }),
      { status: 200 }
    );
  }) as typeof fetch;

  const s1 = await getOrInitDeezerSession(sampleArl, false, dzFetch);
  const s2 = await getOrInitDeezerSession(sampleArl, false, dzFetch);
  assert.equal(dzInitCalls, 1);
  assert.equal(s1.ok && s1.session.apiToken, 'csrf-1');
  assert.equal(s2.ok && s2.session.apiToken, 'csrf-1');

  const s3 = await getOrInitDeezerSession(sampleArl, true, dzFetch);
  assert.equal(dzInitCalls, 2);
  assert.equal(s3.ok && s3.session.apiToken, 'csrf-2');
});

test('extension ZIP download places manifest.json and files at root without wrapper folder', async () => {
  const res = await downloadExtensionZip();
  assert.equal(res.status, 200);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Parse local file headers (0x04034b50) to collect archived entry names
  const names: string[] = [];
  let cursor = 0;
  const decoder = new TextDecoder();
  while (cursor + 30 <= bytes.length && view.getUint32(cursor, true) === 0x04034b50) {
    const nameLen = view.getUint16(cursor + 26, true);
    const extraLen = view.getUint16(cursor + 28, true);
    const compSize = view.getUint32(cursor + 18, true);
    const name = decoder.decode(bytes.subarray(cursor + 30, cursor + 30 + nameLen));
    names.push(name);
    cursor += 30 + nameLen + extraLen + compSize;
  }

  assert.ok(names.includes('manifest.json'));
  assert.ok(names.includes('background.js'));
  assert.ok(names.includes('bridge.js'));
  assert.ok(names.every((n) => !n.includes('/')));
});

test('matcher handles dash vs brackets, vs battle credits, spaced artist names, and cover-verified rebrands without false positives', () => {
  const baseSource: YandexTrack = {
    index: 1,
    id: 'ym-base',
    albumId: 'alb-base',
    title: 'Base',
    version: null,
    artists: ['Artist'],
    albumTitle: 'Album',
    albumVersion: null,
    releaseYear: 2022,
    releaseDate: null,
    durationMs: 180000,
    coverUrl: null,
    available: true,
    unavailableReason: null,
    contentWarning: null,
    genre: null,
    isrc: null,
    trackPosition: null,
    likedAt: null,
  };

  // 1. "(Spin- Off)" / "(Russian ver.)" / "(prod. by ...)" vs "- Spin- Off" / "- Russian ver." / "- prod. by ..."
  const spinRes = scoreCandidateMatch(
    { ...baseSource, title: 'Враг среди нас', version: 'Spin- Off', artists: ['Asylllum'], albumTitle: 'Враг среди нас (Spin- Off)', durationMs: 195000 },
    { id: 'sp-95', provider: 'spotify', title: 'Враг среди нас - Spin- Off', version: null, artists: ['Asylllum'], albumTitle: 'Враг среди нас (Spin- Off)', albumType: 'single', releaseYear: 2022, durationMs: 195000, coverUrl: null, isrc: null, explicit: true, previewUrl: null, platformLinks: {} },
    96
  );
  assert.equal(spinRes.status, 'exact');

  const rusVerRes = scoreCandidateMatch(
    { ...baseSource, title: 'Soap Lagoon', version: 'Russian ver.', artists: ['Onsa Media'], albumTitle: 'Soap Lagoon (Russian ver.)', durationMs: 223000 },
    { id: 'sp-407', provider: 'spotify', title: 'Soap Lagoon - Russian ver.', version: null, artists: ['Onsa Media'], albumTitle: 'Soap Lagoon (Russian ver.)', albumType: 'single', releaseYear: 2022, durationMs: 223000, coverUrl: null, isrc: null, explicit: false, previewUrl: null, platformLinks: {} },
    95
  );
  assert.equal(rusVerRes.status, 'exact');

  const prodDashRes = scoreCandidateMatch(
    { ...baseSource, title: 'Эго', version: 'prod. by spbwaves', artists: ['Lida'], albumTitle: 'Новая рок звезда', durationMs: 142000 },
    { id: 'sp-473', provider: 'spotify', title: 'Эго - prod. by spbwaves', version: null, artists: ['Lida'], albumTitle: 'Новая рок звезда', albumType: 'album', releaseYear: 2022, durationMs: 142000, coverUrl: null, isrc: null, explicit: true, previewUrl: null, platformLinks: {} },
    94
  );
  assert.equal(prodDashRes.status, 'exact');

  // 2. Space-collapsed artist names ("MickeyMouse" <-> "Mickey Mouse", "skandaWoo" <-> "skanda Woo")
  const spacedArtistRes = scoreCandidateMatch(
    { ...baseSource, title: 'Заново', artists: ['MickeyMouse'], albumTitle: 'HellTown', durationMs: 199000 },
    { id: 'sp-334', provider: 'spotify', title: 'Заново', version: null, artists: ['Mickey Mouse'], albumTitle: 'HellTown', albumType: 'album', releaseYear: 2022, durationMs: 199000, coverUrl: null, isrc: null, explicit: false, previewUrl: null, platformLinks: {} },
    95
  );
  assert.equal(spacedArtistRes.artistScore, 25);
  assert.equal(spacedArtistRes.status, 'exact');

  // 3. Battle track "(Vs Opponent)" matches when all participants align, and rejects mismatched opponent
  const battleOk = scoreCandidateMatch(
    { ...baseSource, title: 'Round 2 (Vs Никита Мастяк)', artists: ['Palmdropov'], albumTitle: 'КУБОК МЦ: ULTIMATE', durationMs: 149000 },
    { id: 'sp-330', provider: 'spotify', title: 'Round 2 - Vs Palmdropov', version: null, artists: ['Никита Мастяк', 'Palmdropov'], albumTitle: 'КУБОК МЦ: ULTIMATE', albumType: 'album', releaseYear: 2022, durationMs: 149000, coverUrl: null, isrc: null, explicit: true, previewUrl: null, platformLinks: {} },
    94
  );
  assert.equal(battleOk.status, 'exact');

  const battleMismatch = scoreCandidateMatch(
    { ...baseSource, title: 'Round 1 (vs. KLAVA BRAVO) (prod by haake)', artists: ['Palmdropov'], albumTitle: 'Round 1', durationMs: 128000 },
    { id: 'sp-329', provider: 'spotify', title: 'Round 1 (prod. by one time)', version: null, artists: ['Palmdropov'], albumTitle: 'КУБОК МЦ: KARMA (BPM)', albumType: 'album', releaseYear: 2022, durationMs: 128000, coverUrl: null, isrc: null, explicit: true, previewUrl: null, platformLinks: {} },
    40
  );
  assert.notEqual(battleMismatch.status, 'exact');

  // 4. Cover-verified artist rebrand (Palyn -> AP$ENT) promotes to exact ONLY with matching album, duration, year & >=90% cover
  const rebrandOk = scoreCandidateMatch(
    { ...baseSource, title: 'Основная причина', artists: ['Palyn'], albumTitle: 'Основная причина', releaseYear: 2021, durationMs: 168000 },
    { id: 'sp-506', provider: 'spotify', title: 'Основная причина', version: null, artists: ['AP$ENT'], albumTitle: 'Основная причина', albumType: 'single', releaseYear: 2021, durationMs: 168000, coverUrl: null, isrc: null, explicit: false, previewUrl: null, platformLinks: {} },
    95
  );
  assert.equal(rebrandOk.status, 'exact');

  // Different artist + different album + different cover ("Ветер перемен": Никита Мастяк vs MC Khovansky) NEVER becomes exact
  const falseDifferentArtist = scoreCandidateMatch(
    { ...baseSource, title: 'Ветер перемен', artists: ['Никита Мастяк'], albumTitle: 'Альбом 1', releaseYear: 2019, durationMs: 89000 },
    { id: 'sp-102', provider: 'spotify', title: 'Ветер перемен', version: null, artists: ['MC Khovansky'], albumTitle: '17 зависимый', albumType: 'album', releaseYear: 2020, durationMs: 89000, coverUrl: null, isrc: null, explicit: true, previewUrl: null, platformLinks: {} },
    30
  );
  assert.notEqual(falseDifferentArtist.status, 'exact');

  // 5. Completely different song from same album ("В туалете клуба" vs "HEARTBREAKER") must never show as 75% review
  const wrongSongSameAlbum = scoreCandidateMatch(
    { ...baseSource, title: 'В туалете клуба', artists: ['Neverlove'], albumTitle: 'NU GLAM', releaseYear: 2022, durationMs: 163000 },
    { id: 'sp-505', provider: 'spotify', title: 'HEARTBREAKER', version: null, artists: ['Neverlove', 'ЛАЗАРУС'], albumTitle: 'NU GLAM', albumType: 'album', releaseYear: 2022, durationMs: 163000, coverUrl: null, isrc: null, explicit: true, previewUrl: null, platformLinks: {} },
    95
  );
  assert.equal(wrongSongSameAlbum.status, 'missing');
  assert.ok(wrongSongSameAlbum.totalScore <= 35);
});

