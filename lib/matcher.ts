import {
  CandidateTrack,
  MatchBreakdown,
  MatchStatus,
  RankedCandidate,
  TargetService,
  YandexTrack,
} from './types';

export interface ParsedTitleMeta {
  baseTitle: string;
  versionTokens: string[];
  featuredArtists: string[];
  isRemixOrEdit: boolean;
  isSpeedMod: boolean;
  isLive: boolean;
  isAcoustic: boolean;
  isInstrumental: boolean;
  isRemaster: boolean;
  isExplicitTag: boolean;
}

const SPEED_MOD_RE = /\b(slowed|sped\s*up|speed\s*up|nightcore|reverb|8d|chopped|screwed)\b/i;
const LIVE_RE = /\b(live|concert|unplugged|session|вживую|концерт)\b/i;
const ACOUSTIC_RE = /\b(acoustic|piano\s*version|stripped|акустика)\b/i;
const INSTRUMENTAL_RE = /\b(instrumental|karaoke|minus|минус|инструментал)\b/i;
const REMASTER_RE =
  /\b(remaster(?:ed)?(?:\s*\d{4})?|anniversary|deluxe|expanded|reissue|special\s+edition|bonus\s+track(?:\s+version)?|collector'?s|super\s+deluxe)\b/i;
const REMIX_RE = /\b(remix|mix|edit|vip|bootleg|flip|rework|dub|version|radio\s*edit|extended|club)\b/i;
const FEAT_RE = /^(?:feat\.?|ft\.?|featuring|with|при\s+уч\.?)\s+(.+)$/i;
const COMPILATION_RE =
  /\b(greatest\s+hits|best\s+of|anthology|essential|collection|complete|100\s+hits|top\s+hits|now\s+that'?s\s+what\s+i\s+call|gold\s+hits|сборник|лучшее|легенды)\b/i;
const ALBUM_EDITION_BRACKET_RE =
  /\s*[\(\[]\s*[^)\]]*\b(?:deluxe|expanded|anniversary|special|remaster(?:ed)?|reissue|bonus\s+track(?:s)?|explicit|clean|standard|international|japan(?:ese)?|uk|us|prod\.?(?:\s+by)?)\b[^)\]]*[\)\]]/gi;
const ALBUM_EDITION_DASH_RE =
  /\s+[-–—]\s+(?:deluxe|expanded|anniversary|special|remaster(?:ed)?|reissue|bonus\s+track(?:s)?)(?:\s+(?:edition|version))?.*$/i;
const NEUTRAL_ORIGINAL_VERSION_RE =
  /^(?:original(?:\s+(?:mix|version|edit))?|album\s+version(?:\s+(?:explicit|clean))?|studio\s+version|main\s+version|lp\s+version|single\s+version|explicit(?:\s+version)?|clean(?:\s+version)?|standart|standard)$/i;
const PRODUCER_TAG_RE = /^(?:prod\.?(?:\s+by)?)\s+/i;
const VS_TAG_RE = /^vs\.?\s+(.+)$/i;
const SITE_WATERMARK_RE =
  /^(?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|ru|net|org|uz|kz|ua|info|cc|me|su|club|top|pro|mp3)\b$/i;
const TRAILING_VER_RE = /\bver\.?\b/i;

export function stripAlbumEditionTags(albumTitle: string | null | undefined): string {
  if (!albumTitle) return '';
  return albumTitle
    .replace(ALBUM_EDITION_BRACKET_RE, ' ')
    .replace(ALBUM_EDITION_DASH_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[’'`´]/g, "'")
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractBracketSegments(text: string): { clean: string; brackets: string[] } {
  const brackets: string[] = [];
  const clean = text
    .replace(/\(([^)]+)\)|\[([^\]]+)\]/g, (_, p1, p2) => {
      const inner = (p1 || p2 || '').trim();
      if (inner) brackets.push(inner);
      return ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();

  // Also check trailing " - Remastered 2011", " - Slowed + Reverb", " - prod. by ...", " - Vs ..."
  const dashSplit = clean.split(/\s+[-–—]\s+/);
  if (dashSplit.length > 1) {
    const tail = dashSplit[dashSplit.length - 1].trim();
    if (
      SPEED_MOD_RE.test(tail) ||
      LIVE_RE.test(tail) ||
      ACOUSTIC_RE.test(tail) ||
      INSTRUMENTAL_RE.test(tail) ||
      REMASTER_RE.test(tail) ||
      REMIX_RE.test(tail) ||
      PRODUCER_TAG_RE.test(tail) ||
      FEAT_RE.test(tail) ||
      VS_TAG_RE.test(tail) ||
      TRAILING_VER_RE.test(tail)
    ) {
      brackets.push(tail);
      return {
        clean: dashSplit.slice(0, -1).join(' - ').trim(),
        brackets,
      };
    }
  }

  return { clean, brackets };
}

export function parseTrackTitleAndVersion(
  title: string,
  explicitVersion?: string | null
): ParsedTitleMeta {
  const { clean, brackets } = extractBracketSegments(title);
  if (explicitVersion && explicitVersion.trim()) {
    brackets.push(explicitVersion.trim());
  }

  const featuredArtists: string[] = [];
  const versionTokens: string[] = [];

  for (const seg of brackets) {
    const trimmedSeg = seg.trim();
    const featMatch = trimmedSeg.match(FEAT_RE);
    if (featMatch) {
      const splitArtists = featMatch[1]
        .split(/,|&|\band\b/i)
        .map((a) => normalizeText(a))
        .filter(Boolean);
      featuredArtists.push(...splitArtists);
    } else if (PRODUCER_TAG_RE.test(trimmedSeg) || SITE_WATERMARK_RE.test(trimmedSeg)) {
      // ignore producer credits like "(prod. NOYY)" and MP3 site tags like "[Yoshlar.com]"
    } else {
      const normSeg = normalizeText(trimmedSeg);
      if (normSeg && !NEUTRAL_ORIGINAL_VERSION_RE.test(normSeg)) {
        versionTokens.push(normSeg);
      }
    }
  }

  const combinedVersion = versionTokens.join(' ');
  const isSpeedMod = SPEED_MOD_RE.test(combinedVersion);
  const isLive = LIVE_RE.test(combinedVersion);
  const isAcoustic = ACOUSTIC_RE.test(combinedVersion);
  const isInstrumental = INSTRUMENTAL_RE.test(combinedVersion);
  const isRemaster = REMASTER_RE.test(combinedVersion);
  const isRemixOrEdit =
    !isSpeedMod && !isLive && !isAcoustic && !isInstrumental && !isRemaster && REMIX_RE.test(combinedVersion);

  return {
    baseTitle: normalizeText(clean),
    versionTokens,
    featuredArtists,
    isRemixOrEdit,
    isSpeedMod,
    isLive,
    isAcoustic,
    isInstrumental,
    isRemaster,
    isExplicitTag: /\bexplicit\b/i.test(title) || /\bexplicit\b/i.test(explicitVersion || ''),
  };
}

export function detectCompilationOrReissue(albumTitle: string | null | undefined): {
  isCompilation: boolean;
  isReissue: boolean;
} {
  if (!albumTitle) return { isCompilation: false, isReissue: false };
  return {
    isCompilation: COMPILATION_RE.test(albumTitle),
    isReissue: REMASTER_RE.test(albumTitle),
  };
}

const CYRILLIC_RE = /[а-яё]/i;

const CYRILLIC_TO_LATIN: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh',
  з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o',
  п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts',
  ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

const CYRILLIC_PHONETIC: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh',
  з: 'z', и: 'i', й: 'j', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o',
  п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts',
  ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'i', ь: '', э: 'e', ю: 'ju', я: 'ja',
};

export function hasCyrillic(value: string): boolean {
  return CYRILLIC_RE.test(value);
}

export function transliterateCyrillic(value: string): string {
  return value.replace(/[а-яёА-ЯЁ]/g, (ch) => {
    const lower = ch.toLowerCase();
    const mapped = CYRILLIC_TO_LATIN[lower] ?? lower;
    if (ch !== lower && mapped.length > 0) {
      return mapped[0].toUpperCase() + mapped.slice(1);
    }
    return mapped;
  });
}

export function transliterateSlavicJ(value: string): string {
  const map: Record<string, string> = {
    ...CYRILLIC_TO_LATIN,
    й: 'j',
    х: 'h',
    ц: 'c',
    щ: 'sch',
    я: 'ja',
    ю: 'ju',
    ё: 'jo',
  };
  return value
    .replace(/йя/gi, (m) => (m[0] === 'Й' ? 'Jya' : 'jya'))
    .replace(/[а-яёА-ЯЁ]/g, (ch) => {
      const lower = ch.toLowerCase();
      const mapped = map[lower] ?? lower;
      if (ch !== lower && mapped.length > 0) {
        return mapped[0].toUpperCase() + mapped.slice(1);
      }
      return mapped;
    });
}

export function buildRomanizedSearchVariants(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed || !hasCyrillic(trimmed)) return [];

  const variants = new Set<string>();
  const std = transliterateCyrillic(trimmed).replace(/\s+/g, ' ').trim();
  const slavic = transliterateSlavicJ(trimmed).replace(/\s+/g, ' ').trim();
  // Also jya -> ya variant (e.g. "Язык" -> "Jazyk", "Паранойя" -> "Paranojya")
  const jyaVariant = trimmed
    .replace(/йя/gi, 'jya')
    .replace(/^я/gi, 'ja')
    .replace(/(\s)я/gi, '$1ja')
    .replace(/[а-яёА-ЯЁ]/g, (ch) => {
      const lower = ch.toLowerCase();
      const mapped = (lower === 'й' ? 'j' : CYRILLIC_TO_LATIN[lower]) ?? lower;
      if (ch !== lower && mapped.length > 0) {
        return mapped[0].toUpperCase() + mapped.slice(1);
      }
      return mapped;
    })
    .replace(/\s+/g, ' ')
    .trim();

  if (jyaVariant && jyaVariant.toLowerCase() !== trimmed.toLowerCase()) variants.add(jyaVariant);
  if (std && std.toLowerCase() !== trimmed.toLowerCase()) variants.add(std);
  if (slavic && slavic.toLowerCase() !== trimmed.toLowerCase()) variants.add(slavic);

  return Array.from(variants);
}

export function toPhoneticRoman(value: string): string {
  const lower = normalizeText(value)
    .replace(/['’`]/g, '')
    // Align mixed-script abbreviations like Latin "MC" <-> Cyrillic "МС" and common Latin/Cyrillic prefixes
    .replace(/\b(?:mc|мс)\b/g, 'ms');
  let s = lower.replace(/[а-яё]/g, (ch) => CYRILLIC_PHONETIC[ch] ?? ch);
  s = s
    .replace(/([a-z])\1+/g, '$1') // collapse double/triple letters (e.g. oxxxymiron -> oximiron) before x->ks
    .replace(/shch|sch/g, 'shch')
    .replace(/kh/g, 'h')
    .replace(/ph/g, 'f')
    .replace(/x/g, 'ks')
    .replace(/tz/g, 'ts')
    .replace(/jya|ya|ia|ja/g, 'ja')
    .replace(/yu|iu|ju/g, 'ju')
    .replace(/yo|jo/g, 'jo')
    .replace(/ye|ie|je/g, 'je')
    .replace(/y(?=ja|ju|jo|je)/g, 'j')
    .replace(/w/g, 'v')
    .replace(/y/g, 'i')
    .replace(/j+/g, 'j')
    .replace(/([aoue])j(?=\s|$)/g, '$1i')
    .replace(/ij(?=\s|$)/g, 'i')
    .replace(/([a-z])\1+/g, '$1')
    .trim();
  return s;
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      if (a[i - 1] === b[j - 1]) {
        prev[j] = diag;
      } else {
        prev[j] = 1 + Math.min(diag, prev[j - 1], prev[j]);
      }
      diag = tmp;
    }
  }
  return prev[b.length];
}

function softPhoneticTokenSimilarity(phonA: string, phonB: string): number {
  if (phonA === phonB) return 1;
  const tokensA = phonA.split(' ').filter(Boolean);
  const tokensB = phonB.split(' ').filter(Boolean);
  if (tokensA.length === 0 || tokensB.length === 0) return 0;

  const usedB = new Set<number>();
  let totalSim = 0;

  for (const ta of tokensA) {
    let bestIdx = -1;
    let bestSim = 0;
    for (let j = 0; j < tokensB.length; j++) {
      if (usedB.has(j)) continue;
      const tb = tokensB[j];
      if (ta === tb) {
        bestIdx = j;
        bestSim = 1;
        break;
      }
      const maxLen = Math.max(ta.length, tb.length);
      if (maxLen >= 4) {
        const dist = levenshteinDistance(ta, tb);
        const sim = 1 - dist / maxLen;
        if (sim >= 0.75 && sim > bestSim) {
          bestIdx = j;
          bestSim = sim;
        }
      }
    }
    if (bestIdx !== -1) {
      usedB.add(bestIdx);
      totalSim += bestSim;
    }
  }

  const unionSize = tokensA.length + tokensB.length - usedB.size;
  return unionSize > 0 ? totalSim / unionSize : 0;
}

function jaccardTokens(normA: string, normB: string): number {
  if (normA === normB) return 1;
  const setA = new Set(normA.split(' ').filter(Boolean));
  const setB = new Set(normB.split(' ').filter(Boolean));
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection++;
  }
  const union = new Set([...setA, ...setB]).size;
  return intersection / union;
}

export function tokenOverlapSimilarity(a: string, b: string): number {
  const normA = normalizeText(a);
  const normB = normalizeText(b);
  if (!normA || !normB) return 0;

  const direct = jaccardTokens(normA, normB);
  if (direct === 1) return 1;

  // Apply multi-standard romanization & phonetic alignment when Cyrillic script is involved
  if (hasCyrillic(normA) || hasCyrillic(normB)) {
    const stdTranslit = jaccardTokens(
      transliterateCyrillic(normA).toLowerCase(),
      transliterateCyrillic(normB).toLowerCase()
    );
    const phonSim = softPhoneticTokenSimilarity(
      toPhoneticRoman(normA),
      toPhoneticRoman(normB)
    );
    return Math.max(direct, stdTranslit, phonSim);
  }

  return direct;
}

export function scoreCandidateMatch(
  source: YandexTrack,
  candidate: CandidateTrack,
  coverVisualScore: number | null = null
): MatchBreakdown {
  const srcMeta = parseTrackTitleAndVersion(source.title, source.version);
  const candMeta = parseTrackTitleAndVersion(candidate.title, candidate.version);

  const reasons: string[] = [];
  const warnings: string[] = [];

  // 1. Base Title Score (0..30)
  // Compute symmetric check across "(tag)" vs "- tag" formatting when special version tags agree
  const srcHasSpecial =
    srcMeta.isSpeedMod ||
    srcMeta.isLive ||
    srcMeta.isAcoustic ||
    srcMeta.isInstrumental ||
    srcMeta.isRemixOrEdit;
  const candHasSpecial =
    candMeta.isSpeedMod ||
    candMeta.isLive ||
    candMeta.isAcoustic ||
    candMeta.isInstrumental ||
    candMeta.isRemixOrEdit;

  let titleSim = tokenOverlapSimilarity(srcMeta.baseTitle, candMeta.baseTitle);
  const fullSrcCombined = normalizeText([source.title, source.version].filter(Boolean).join(' '));
  const fullCandCombined = normalizeText(
    [candidate.title, candidate.version].filter(Boolean).join(' ')
  );
  if (fullSrcCombined && fullCandCombined && srcHasSpecial === candHasSpecial) {
    const fullTitleSim = tokenOverlapSimilarity(fullSrcCombined, fullCandCombined);
    if (fullTitleSim >= 0.96) {
      titleSim = Math.max(titleSim, fullTitleSim);
    }
  }

  const titleScore = Math.round(titleSim * 30);
  if (titleSim >= 0.96) {
    reasons.push(
      hasCyrillic(source.title) && !hasCyrillic(candidate.title)
        ? 'Название совпадает по романизации'
        : 'Точное совпадение названия'
    );
  } else if (titleSim < 0.65) {
    warnings.push(`Название отличается (${Math.round(titleSim * 100)}%)`);
  }

  // 2. Artist Score (0..25)
  const normalizeArtistToken = (s: string) =>
    normalizeText(s).replace(/\b(?:mc|мс)\b/g, 'mc');
  const artistsMatchPair = (aRaw: string, bRaw: string): boolean => {
    const sa = normalizeArtistToken(aRaw);
    const ca = normalizeArtistToken(bRaw);
    if (!sa || !ca) return false;
    const saLat = transliterateCyrillic(sa).toLowerCase();
    const caLat = transliterateCyrillic(ca).toLowerCase();
    const saCompact = sa.replace(/\s+/g, '');
    const caCompact = ca.replace(/\s+/g, '');
    const saLatCompact = saLat.replace(/\s+/g, '');
    const caLatCompact = caLat.replace(/\s+/g, '');
    if (
      ca === sa ||
      ca.includes(sa) ||
      sa.includes(ca) ||
      caLat === saLat ||
      caLat.includes(saLat) ||
      saLat.includes(caLat) ||
      (saCompact.length >= 4 && (caCompact === saCompact || caLatCompact === saLatCompact))
    ) {
      return true;
    }
    const involveCyrillic = hasCyrillic(sa) || hasCyrillic(ca);
    if (involveCyrillic) {
      const saPhon = toPhoneticRoman(sa);
      const caPhon = toPhoneticRoman(ca);
      if (saPhon && caPhon) {
        const saPhonCompact = saPhon.replace(/\s+/g, '');
        const caPhonCompact = caPhon.replace(/\s+/g, '');
        return (
          caPhon === saPhon ||
          caPhon.includes(saPhon) ||
          saPhon.includes(caPhon) ||
          (saPhonCompact.length >= 4 && caPhonCompact === saPhonCompact) ||
          softPhoneticTokenSimilarity(saPhon, caPhon) >= 0.8
        );
      }
    }
    return false;
  };

  const srcArtists = [...source.artists.map(normalizeArtistToken), ...srcMeta.featuredArtists].filter(Boolean);
  const candArtists = [...candidate.artists.map(normalizeArtistToken), ...candMeta.featuredArtists].filter(Boolean);
  let artistMatches = 0;
  for (const sa of srcArtists) {
    if (candArtists.some((ca) => artistsMatchPair(sa, ca))) {
      artistMatches++;
    }
  }
  const artistRatio = srcArtists.length > 0 ? artistMatches / srcArtists.length : 0;
  const artistScore = Math.round(artistRatio * 25);
  if (artistRatio === 1) {
    reasons.push('Все исполнители совпадают');
  } else if (artistRatio === 0) {
    warnings.push('Исполнитель не совпадает');
  }

  // Verify battle "(vs Opponent)" consistency so "(vs. KLAVA BRAVO)" never silently matches a solo track
  const extractVsOpponents = (tokens: string[]): string[] =>
    tokens
      .map((t) => t.match(VS_TAG_RE)?.[1]?.trim() || '')
      .filter(Boolean);
  const srcVs = extractVsOpponents(srcMeta.versionTokens);
  const candVs = extractVsOpponents(candMeta.versionTokens);
  const missingSrcVs = srcVs.filter(
    (opp) => ![...candArtists, ...candVs].some((poolItem) => artistsMatchPair(opp, poolItem))
  );
  const missingCandVs = candVs.filter(
    (opp) => ![...srcArtists, ...srcVs].some((poolItem) => artistsMatchPair(opp, poolItem))
  );
  const hasVsConflict = missingSrcVs.length > 0 || missingCandVs.length > 0;

  // 3. Version Parity (-45 to +20) — Core 1-to-1 discipline
  let versionScore = 0;

  if (hasVsConflict) {
    versionScore = -35;
    const missingDesc = [...missingSrcVs, ...missingCandVs].join(', ');
    warnings.push(`Конфликт участников баттла (vs ${missingDesc})`);
  } else if (!srcHasSpecial && !candHasSpecial) {
    if (srcMeta.isRemaster === candMeta.isRemaster) {
      versionScore = 20;
      reasons.push(srcMeta.isRemaster ? 'Обе версии: ремастер' : 'Версия 1-в-1: оригинал');
    } else {
      versionScore = -12;
      warnings.push(
        candMeta.isRemaster
          ? 'Ловушка перевыпуска: кандидат помечен как Remaster'
          : 'Источник — ремастер, кандидат — без пометки ремастера'
      );
    }
  } else if (srcHasSpecial !== candHasSpecial) {
    versionScore = -45;
    warnings.push(
      srcHasSpecial
        ? `Потеряна версия трека (${srcMeta.versionTokens.join(', ')})`
        : `Лишняя модификация версии (${candMeta.versionTokens.join(', ')})`
    );
  } else {
    // Both have special version tags — verify they match in kind AND tokens
    const kindMatch =
      srcMeta.isSpeedMod === candMeta.isSpeedMod &&
      srcMeta.isLive === candMeta.isLive &&
      srcMeta.isAcoustic === candMeta.isAcoustic &&
      srcMeta.isInstrumental === candMeta.isInstrumental;
    const tokenSim = tokenOverlapSimilarity(
      srcMeta.versionTokens.join(' '),
      candMeta.versionTokens.join(' ')
    );
    if (kindMatch && tokenSim >= 0.5) {
      versionScore = 20;
      reasons.push(`Версия совпадает (${candMeta.versionTokens.join(', ') || 'оригинал'})`);
    } else {
      versionScore = -35;
      warnings.push(
        `Конфликт версий: «${srcMeta.versionTokens.join(', ')}» vs «${candMeta.versionTokens.join(', ')}»`
      );
    }
  }

  // 4. Album & Release Type (-25 to +15)
  let albumReleaseScore = 0;
  const srcFullAlbum = [source.albumTitle, source.albumVersion].filter(Boolean).join(' ').trim();
  const candFullAlbum = candidate.albumTitle || '';
  const srcAlbumFlags = detectCompilationOrReissue(srcFullAlbum);
  const candAlbumFlags = detectCompilationOrReissue(candFullAlbum);
  const isCandCompilation = candidate.albumType === 'compilation' || candAlbumFlags.isCompilation;
  const srcBaseAlbum = stripAlbumEditionTags(source.albumTitle || srcFullAlbum);
  const candBaseAlbum = stripAlbumEditionTags(candFullAlbum);
  const baseAlbumSim =
    srcBaseAlbum && candBaseAlbum ? tokenOverlapSimilarity(srcBaseAlbum, candBaseAlbum) : 0;
  const isSameAlbumReissueMismatch =
    baseAlbumSim >= 0.85 && candAlbumFlags.isReissue && !srcAlbumFlags.isReissue;
  const isOtherReissueMismatch =
    baseAlbumSim < 0.85 && candAlbumFlags.isReissue && !srcAlbumFlags.isReissue;
  const isCandSingleOfTitle =
    candidate.albumType === 'single' &&
    Boolean(candBaseAlbum) &&
    tokenOverlapSimilarity(candBaseAlbum, srcMeta.baseTitle) >= 0.8;

  if (isCandCompilation && !srcAlbumFlags.isCompilation) {
    albumReleaseScore -= 22;
    warnings.push(`Сборник вместо оригинального релиза («${candidate.albumTitle}»)`);
  } else if (srcBaseAlbum && candBaseAlbum && baseAlbumSim >= 0.85) {
    if (isSameAlbumReissueMismatch) {
      albumReleaseScore += 8;
      warnings.push(`Издание Deluxe / переиздание того же альбома («${candidate.albumTitle}»)`);
    } else {
      albumReleaseScore += 15;
      reasons.push('Оригинальный альбом совпадает');
    }
  } else if (isOtherReissueMismatch) {
    albumReleaseScore -= 14;
    warnings.push(`Переиздание / Deluxe-релиз («${candidate.albumTitle}»)`);
  } else if (srcBaseAlbum && candBaseAlbum) {
    if (baseAlbumSim >= 0.45) {
      albumReleaseScore += 5;
    } else if (isCandSingleOfTitle) {
      albumReleaseScore -= 7;
      warnings.push(`Сингл вместо альбомного релиза («${candidate.albumTitle}»)`);
    } else {
      albumReleaseScore -= 12;
      warnings.push(`Другой релиз: «${candidate.albumTitle}»`);
    }
  } else {
    albumReleaseScore += 6;
  }

  // Year consistency bonus/penalty
  if (source.releaseYear && candidate.releaseYear) {
    const yearDelta = Math.abs(source.releaseYear - candidate.releaseYear);
    if (yearDelta === 0) {
      albumReleaseScore = Math.min(15, albumReleaseScore + 3);
    } else if (yearDelta >= 4 && !srcAlbumFlags.isCompilation) {
      albumReleaseScore -= 6;
      warnings.push(`Год релиза отличается: ${source.releaseYear} vs ${candidate.releaseYear}`);
    }
  }

  // 5. Duration Delta (-20 to +10)
  let durationScore = 5;
  if (source.durationMs && candidate.durationMs) {
    const diffSec = Math.abs(source.durationMs - candidate.durationMs) / 1000;
    if (diffSec <= 1.5) {
      durationScore = 10;
      reasons.push(`Длительность идентична (±${diffSec.toFixed(1)}с)`);
    } else if (diffSec <= 3.5) {
      durationScore = 5;
      reasons.push(`Длительность близка (±${diffSec.toFixed(1)}с)`);
    } else if (diffSec <= 6) {
      durationScore = -4;
      warnings.push(`Сдвиг длительности ±${diffSec.toFixed(1)}с`);
    } else {
      durationScore = -20;
      warnings.push(`Разная длительность (±${diffSec.toFixed(1)}с — возможен другой монтаж)`);
    }
  }

  // 6. Visual Cover Art Similarity adjustment (if computed)
  let coverDelta = 0;
  if (coverVisualScore !== null) {
    if (coverVisualScore >= 78) {
      coverDelta = 10;
      reasons.push(`Обложка совпадает на ${Math.round(coverVisualScore)}%`);
    } else if (coverVisualScore >= 52) {
      coverDelta = 0;
      reasons.push(`Обложка похожа (${Math.round(coverVisualScore)}%)`);
    } else {
      coverDelta = -18;
      warnings.push(`Обложки визуально различаются (${Math.round(coverVisualScore)}%)`);
    }
  }

  // 7. ISRC exact master verification bonus
  const isrcExact = Boolean(
    source.isrc &&
      candidate.isrc &&
      source.isrc.trim().toUpperCase() === candidate.isrc.trim().toUpperCase()
  );
  let isrcBonus = 0;
  if (isrcExact) {
    isrcBonus = 18;
    reasons.push(`ISRC совпадает 1-в-1 (${candidate.isrc})`);
  }

  const rawTotal =
    titleScore + artistScore + versionScore + albumReleaseScore + durationScore + coverDelta + isrcBonus;
  let totalScore = Math.max(0, Math.min(100, rawTotal));
  if (isSameAlbumReissueMismatch && totalScore > 93) {
    totalScore = 93;
  }

  const titleTokenCount = srcMeta.baseTitle.split(' ').filter(Boolean).length;
  const isDistinctiveTitleMatch =
    titleSim >= 0.88 &&
    versionScore >= 0 &&
    (durationScore >= 5 ||
      (coverVisualScore !== null && coverVisualScore >= 70) ||
      (titleTokenCount >= 3 && srcMeta.baseTitle.length >= 14));

  let status: MatchStatus;
  const hasCriticalWarning =
    versionScore < 0 ||
    isCandCompilation ||
    isSameAlbumReissueMismatch ||
    isOtherReissueMismatch ||
    durationScore <= -15 ||
    (coverVisualScore !== null && coverVisualScore < 48);

  const yearConsistentForRebrand =
    !source.releaseYear ||
    !candidate.releaseYear ||
    Math.abs(source.releaseYear - candidate.releaseYear) <= 1;
  const isCoverVerifiedRebrand =
    artistRatio === 0 &&
    srcMeta.baseTitle.length >= 4 &&
    titleSim >= 0.98 &&
    versionScore === 20 &&
    baseAlbumSim >= 0.9 &&
    Boolean(candBaseAlbum && candBaseAlbum.length >= 4) &&
    durationScore === 10 &&
    yearConsistentForRebrand &&
    coverVisualScore !== null &&
    coverVisualScore >= 90 &&
    !hasCriticalWarning;

  if (isCoverVerifiedRebrand) {
    reasons.push('Релиз подтверждён по названию, альбому, длительности и обложке (смена имени артиста)');
  }

  if (titleSim < 0.2 && !isrcExact) {
    totalScore = Math.min(totalScore, 35);
    status = 'missing';
  } else if (
    totalScore >= 82 &&
    !hasCriticalWarning &&
    (artistRatio > 0 || isrcExact || isCoverVerifiedRebrand) &&
    titleSim >= 0.7
  ) {
    status = 'exact';
  } else if (
    (totalScore >= 48 && artistRatio > 0) ||
    (titleSim >= 0.8 && artistRatio >= 0.8 && versionScore >= 0) ||
    isrcExact ||
    isDistinctiveTitleMatch
  ) {
    status = 'review';
  } else {
    status = 'missing';
  }

  if (status === 'review' && totalScore > 92) {
    totalScore = 92;
  }

  return {
    titleScore,
    artistScore,
    versionScore,
    albumReleaseScore,
    durationScore,
    coverVisualScore,
    totalScore,
    status,
    reasons,
    warnings,
  };
}

export function rankCandidates(
  source: YandexTrack,
  candidates: CandidateTrack[],
  coverScoresByCandidateId?: Record<string, number | null>
): RankedCandidate[] {
  return candidates
    .map((candidate) => {
      const coverScore = coverScoresByCandidateId?.[candidate.id] ?? null;
      return {
        candidate,
        breakdown: scoreCandidateMatch(source, candidate, coverScore),
      };
    })
    .sort((a, b) => {
      if (b.breakdown.totalScore !== a.breakdown.totalScore) {
        return b.breakdown.totalScore - a.breakdown.totalScore;
      }
      const coverA = a.breakdown.coverVisualScore ?? 0;
      const coverB = b.breakdown.coverVisualScore ?? 0;
      return coverB - coverA;
    });
}

export function formatDuration(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return '—';
  const totalSec = Math.round(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function groupTracksByAlbum<T extends { source: YandexTrack }>(items: T[]): T[] {
  if (items.length <= 1) return items;
  const groups = new Map<string, T[]>();
  const order: string[] = [];

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    const album = item.source.albumTitle ? normalizeText(item.source.albumTitle) : '';
    const artist = item.source.artists[0] ? normalizeText(item.source.artists[0]) : '';
    const key = album ? `${artist}::${album}` : `__single_${idx}`;

    let bucket = groups.get(key);
    if (!bucket) {
      bucket = [];
      groups.set(key, bucket);
      order.push(key);
    }
    bucket.push(item);
  }

  const result: T[] = [];
  for (const key of order) {
    const bucket = groups.get(key);
    if (bucket) result.push(...bucket);
  }
  return result;
}

export function resolveCandidateExternalLink(
  candidate: CandidateTrack,
  targetService: TargetService
): { url: string; platformLabel: string } {
  const links = candidate.platformLinks || {};

  const byService: Record<TargetService, { url: string | null; label: string }> = {
    spotify: {
      url:
        links.spotifyUrl ||
        (links.spotifyId ? `https://open.spotify.com/track/${encodeURIComponent(links.spotifyId)}` : null),
      label: 'Spotify',
    },
    tidal: {
      url:
        links.tidalUrl ||
        (links.tidalId ? `https://listen.tidal.com/track/${encodeURIComponent(links.tidalId)}` : null),
      label: 'Tidal',
    },
    apple: {
      url: links.appleMusicUrl || null,
      label: 'Apple Music',
    },
    deezer: {
      url:
        links.deezerUrl ||
        (links.deezerId ? `https://www.deezer.com/track/${encodeURIComponent(links.deezerId)}` : null),
      label: 'Deezer',
    },
  };

  const preferred = byService[targetService];
  if (preferred?.url) {
    return { url: preferred.url, platformLabel: preferred.label };
  }

  for (const svc of ['spotify', 'tidal', 'deezer', 'apple'] as TargetService[]) {
    if (byService[svc].url) {
      return { url: byService[svc].url!, platformLabel: byService[svc].label };
    }
  }

  if (links.songLinkUrl) {
    return { url: links.songLinkUrl, platformLabel: 'Song.link' };
  }
  if (links.youtubeMusicUrl) {
    return { url: links.youtubeMusicUrl, platformLabel: 'YouTube Music' };
  }

  const query = encodeURIComponent(`${candidate.artists[0] || ''} ${candidate.title}`.trim());
  const fallbackSearch: Record<TargetService, { url: string; platformLabel: string }> = {
    spotify: { url: `https://open.spotify.com/search/${query}`, platformLabel: 'Поиск Spotify' },
    tidal: { url: `https://tidal.com/search?q=${query}`, platformLabel: 'Поиск Tidal' },
    apple: { url: `https://music.apple.com/search?term=${query}`, platformLabel: 'Поиск Apple Music' },
    deezer: { url: `https://www.deezer.com/search/${query}`, platformLabel: 'Поиск Deezer' },
  };
  return fallbackSearch[targetService];
}

export function applyCandidatePreview(
  source: YandexTrack,
  alternatives: RankedCandidate[],
  candidate: CandidateTrack
): {
  bestMatch: CandidateTrack;
  breakdown: MatchBreakdown;
  manualOverride: false;
  userDecision: null;
} {
  const altMatch = alternatives.find((a) => a.candidate.id === candidate.id);
  const baseBreakdown = altMatch
    ? altMatch.breakdown
    : scoreCandidateMatch(source, candidate, null);

  return {
    bestMatch: candidate,
    breakdown: {
      ...baseBreakdown,
      status: 'review',
    },
    manualOverride: false,
    userDecision: null,
  };
}

export function buildOriginalSearchQuery(source: YandexTrack): string {
  const artist = source.artists[0] || '';
  const hasVerInTitle =
    Boolean(source.version) &&
    source.title.toLowerCase().includes((source.version || '').toLowerCase());
  const versionSuffix = source.version && !hasVerInTitle ? ` ${source.version}` : '';
  return `${artist} ${source.title}${versionSuffix}`.trim();
}

export function buildPlatformSearchUrl(query: string, targetService: TargetService): string {
  const encoded = encodeURIComponent(query.trim());
  switch (targetService) {
    case 'spotify':
      return `https://open.spotify.com/search/${encoded}`;
    case 'tidal':
      return `https://tidal.com/search?q=${encoded}`;
    case 'apple':
      return `https://music.apple.com/search?term=${encoded}`;
    case 'deezer':
      return `https://www.deezer.com/search/${encoded}`;
  }
}

export function getExpectedCandidateProvider(
  targetService: TargetService
): CandidateTrack['provider'] {
  switch (targetService) {
    case 'spotify':
      return 'spotify';
    case 'tidal':
      return 'tidal';
    case 'apple':
      return 'itunes';
    case 'deezer':
      return 'deezer';
  }
}

export function isForeignProviderMatch(
  candidate: CandidateTrack | null | undefined,
  targetService: TargetService
): boolean {
  if (!candidate) return false;
  if (candidate.provider === 'demo') return false;
  return candidate.provider !== getExpectedCandidateProvider(targetService);
}

export function countForeignCachedRecords(
  records: Array<{ bestMatch: CandidateTrack | null; manualOverride?: boolean }>,
  targetService: TargetService
): number {
  let count = 0;
  for (const r of records) {
    if (!r.manualOverride && isForeignProviderMatch(r.bestMatch, targetService)) {
      count++;
    }
  }
  return count;
}

export function resetForeignCachedRecords<
  T extends {
    bestMatch: CandidateTrack | null;
    breakdown: MatchBreakdown;
    alternatives: RankedCandidate[];
    manualOverride: boolean;
    userDecision?: 'confirmed' | 'rejected' | null;
  },
>(records: T[], targetService: TargetService): T[] {
  return records.map((rec) => {
    if (rec.manualOverride || !isForeignProviderMatch(rec.bestMatch, targetService)) {
      return rec;
    }
    return {
      ...rec,
      bestMatch: null,
      alternatives: [],
      manualOverride: false,
      userDecision: null,
      breakdown: {
        titleScore: 0,
        artistScore: 0,
        versionScore: 0,
        albumReleaseScore: 0,
        durationScore: 0,
        coverVisualScore: null,
        totalScore: 0,
        status: 'pending',
        reasons: [],
        warnings: [],
      },
    };
  });
}
