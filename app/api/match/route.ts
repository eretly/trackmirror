import { NextRequest, NextResponse } from 'next/server';
import {
  buildRomanizedSearchVariants,
  detectCompilationOrReissue,
  getExpectedCandidateProvider,
  hasCyrillic,
  normalizeText,
  parseTrackTitleAndVersion,
  rankCandidates,
  stripAlbumEditionTags,
  tokenOverlapSimilarity,
} from '@/lib/matcher';
import {
  fetchSpotifyEmbedTrack,
  isSpotifyWebApiInCooldown,
  mapSpotifyRestTrack,
  searchSpotifyCatalog,
  SpotifyRawTrack,
} from '@/lib/spotify-search';
import { fetchSpotifyWithFallback, mapWithConcurrency } from '@/lib/transfer-helpers';
import { CandidateTrack, RankedCandidate, TargetService, YandexTrack } from '@/lib/types';

interface DeezerSearchTrack {
  id: number;
  title: string;
  title_short?: string;
  title_version?: string;
  duration: number;
  explicit_lyrics?: boolean;
  preview?: string;
  link?: string;
  isrc?: string;
  artist?: { name?: string };
  album?: {
    title?: string;
    cover_medium?: string;
    cover_big?: string;
    record_type?: string;
  };
}

interface ItunesSearchTrack {
  trackId: number;
  trackName: string;
  artistName: string;
  collectionName: string;
  trackTimeMillis?: number;
  releaseDate?: string;
  artworkUrl100?: string;
  trackViewUrl?: string;
  previewUrl?: string;
  trackExplicitness?: string;
}

interface TidalRawTrack {
  id: number | string;
  title: string;
  version?: string | null;
  duration: number;
  explicit?: boolean;
  isrc?: string;
  url?: string;
  artists?: Array<{ name?: string }>;
  artist?: { name?: string };
  album?: {
    title?: string;
    cover?: string;
    releaseDate?: string;
    type?: string;
  };
}

interface ProviderSearchResult {
  items: CandidateTrack[];
  rateLimited?: boolean;
  retryAfterMs?: number;
  authExpired?: boolean;
}

interface AlbumCacheEntry {
  tracks: CandidateTrack[];
  cachedAt: number;
}

const ALBUM_CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_ALBUM_CACHE = 400;
const albumTrackCache = new Map<string, AlbumCacheEntry>();
const inFlightAlbumSearches = new Map<string, Promise<ProviderSearchResult>>();

function getAlbumCache(key: string): CandidateTrack[] | null {
  const entry = albumTrackCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > ALBUM_CACHE_TTL_MS) {
    albumTrackCache.delete(key);
    return null;
  }
  return entry.tracks;
}

function setAlbumCache(key: string, tracks: CandidateTrack[]) {
  if (tracks.length === 0) return;
  if (albumTrackCache.size >= MAX_ALBUM_CACHE) {
    const oldestKey = albumTrackCache.keys().next().value;
    if (oldestKey) albumTrackCache.delete(oldestKey);
  }
  albumTrackCache.set(key, { tracks, cachedAt: Date.now() });
}

function buildAlbumCacheKey(service: string, artist: string, albumTitle: string): string {
  return `${service}:${normalizeText(artist)}:${normalizeText(albumTitle)}`;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs = 5500
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal, cache: 'no-store' });
  } finally {
    clearTimeout(timer);
  }
}

async function searchSpotifyAlbumTracks(
  artist: string,
  albumTitle: string,
  token: string,
  clientToken?: string | null
): Promise<ProviderSearchResult> {
  const cacheKey = buildAlbumCacheKey('spotify', artist, albumTitle);
  const cached = getAlbumCache(cacheKey);
  if (cached) return { items: cached };

  if (isSpotifyWebApiInCooldown()) {
    return { items: [] };
  }

  const existing = inFlightAlbumSearches.get(cacheKey);
  if (existing) return existing;

  const job = (async (): Promise<ProviderSearchResult> => {

  const cleanAlb = albumTitle.replace(/[«»"']/g, '').trim();
  const cleanArt = artist.replace(/[«»"']/g, '').trim();

  try {
    const query = cleanArt ? `album:${cleanAlb} artist:${cleanArt}` : cleanAlb;
    const searchUrl = `https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=album&limit=4`;
    const res = await fetchSpotifyWithFallback(searchUrl, { method: 'GET' }, token, clientToken);
    if (res.status === 401) return { items: [], authExpired: true };
    if (res.status === 429 || !res.ok) return { items: [] };

    const data = await res.json();
    const rawAlbums: Array<SpotifyRawTrack['album'] & { id: string; name: string }> =
      data?.albums?.items || [];
    if (rawAlbums.length === 0) return { items: [] };

    const srcFlags = detectCompilationOrReissue(cleanAlb);
    const srcBase = stripAlbumEditionTags(cleanAlb);
    const albums = [...rawAlbums].sort((a, b) => {
      const aSim = tokenOverlapSimilarity(srcBase || cleanAlb, stripAlbumEditionTags(a.name || ''));
      const bSim = tokenOverlapSimilarity(srcBase || cleanAlb, stripAlbumEditionTags(b.name || ''));
      if (Math.abs(bSim - aSim) > 0.05) return bSim - aSim;
      const aReissue = detectCompilationOrReissue(a.name || '').isReissue ? 1 : 0;
      const bReissue = detectCompilationOrReissue(b.name || '').isReissue ? 1 : 0;
      if (!srcFlags.isReissue && aReissue !== bReissue) return aReissue - bReissue;
      return 0;
    });

    const allTracks: CandidateTrack[] = [];
    for (const alb of albums.slice(0, 1)) {
      const tracksRes = await fetchSpotifyWithFallback(
        `https://api.spotify.com/v1/albums/${encodeURIComponent(alb.id)}/tracks?limit=50`,
        { method: 'GET' },
        token,
        clientToken
      );
      if (tracksRes.ok) {
        const tracksJson = await tracksRes.json();
        const rawItems: SpotifyRawTrack[] = tracksJson?.items || [];
        for (const t of rawItems) {
          allTracks.push(mapSpotifyRestTrack(t, alb));
        }
      }
    }

    if (allTracks.length > 0) {
      setAlbumCache(cacheKey, allTracks);
    }
    return { items: allTracks };
  } catch {
    return { items: [] };
  }
  })();

  inFlightAlbumSearches.set(cacheKey, job);
  try {
    return await job;
  } finally {
    inFlightAlbumSearches.delete(cacheKey);
  }
}

async function fetchSpotifyTrackById(
  spotifyId: string,
  token: string,
  clientToken?: string | null
): Promise<ProviderSearchResult> {
  if (!isSpotifyWebApiInCooldown()) {
    try {
      const res = await fetchSpotifyWithFallback(
        `https://api.spotify.com/v1/tracks/${encodeURIComponent(spotifyId)}`,
        { method: 'GET' },
        token,
        clientToken
      );
      if (res.status === 401) return { items: [], authExpired: true };
      if (res.ok) {
        const item: SpotifyRawTrack = await res.json();
        if (item?.id) return { items: [mapSpotifyRestTrack(item)] };
      }
    } catch {
      // fall through to public embed lookup
    }
  }
  const embedTrack = await fetchSpotifyEmbedTrack(spotifyId);
  return { items: embedTrack ? [embedTrack] : [] };
}

async function searchTidal(
  query: string,
  token: string,
  clientToken?: string | null,
  countryCode = 'US'
): Promise<ProviderSearchResult> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  };
  if (clientToken) headers['x-tidal-token'] = clientToken;

  const url = `https://api.tidal.com/v1/search/tracks?query=${encodeURIComponent(query)}&limit=10&countryCode=${encodeURIComponent(countryCode)}`;
  try {
    let res = await fetchWithTimeout(url, { headers });
    if (res.status === 429) {
      await sleep(1800);
      res = await fetchWithTimeout(url, { headers });
    }
    if (res.status === 401 || res.status === 403) return { items: [], authExpired: true };
    if (res.status === 429) return { items: [], rateLimited: true, retryAfterMs: 4000 };
    if (!res.ok) return { items: [] };

    const data = await res.json();
    const items: TidalRawTrack[] = data?.items || [];
    return { items: items.map(mapTidalTrack) };
  } catch {
    return { items: [] };
  }
}

async function fetchTidalTrackById(
  tidalId: string,
  token: string,
  clientToken?: string | null,
  countryCode = 'US'
): Promise<ProviderSearchResult> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  };
  if (clientToken) headers['x-tidal-token'] = clientToken;
  try {
    const res = await fetchWithTimeout(
      `https://api.tidal.com/v1/tracks/${encodeURIComponent(tidalId)}?countryCode=${encodeURIComponent(countryCode)}`,
      { headers }
    );
    if (res.status === 401 || res.status === 403) return { items: [], authExpired: true };
    if (res.status === 429) return { items: [], rateLimited: true, retryAfterMs: 4000 };
    if (!res.ok) return { items: [] };
    const item: TidalRawTrack = await res.json();
    if (!item?.id) return { items: [] };
    return { items: [mapTidalTrack(item)] };
  } catch {
    return { items: [] };
  }
}

function mapTidalTrack(item: TidalRawTrack): CandidateTrack {
  const releaseDate = item.album?.releaseDate || '';
  const releaseYear = /^\d{4}/.test(releaseDate)
    ? Number.parseInt(releaseDate.slice(0, 4), 10)
    : null;
  const coverUuid = item.album?.cover;
  const coverUrl = coverUuid
    ? `https://resources.tidal.com/images/${coverUuid.replace(/-/g, '/')}/640x640.jpg`
    : null;
  const rawType = (item.album?.type || '').toLowerCase();
  const albumType =
    rawType === 'compilation'
      ? 'compilation'
      : rawType === 'single'
        ? 'single'
        : rawType === 'ep'
          ? 'ep'
          : rawType === 'album'
            ? 'album'
            : 'unknown';
  const idStr = String(item.id);
  const artists =
    item.artists && item.artists.length > 0
      ? item.artists.map((a) => a.name || '').filter(Boolean)
      : item.artist?.name
        ? [item.artist.name]
        : [];

  return {
    id: `td-${idStr}`,
    provider: 'tidal',
    title: item.title,
    version: item.version || null,
    artists,
    albumTitle: item.album?.title || '',
    albumType,
    releaseYear,
    durationMs: (item.duration || 0) * 1000,
    coverUrl,
    isrc: item.isrc || null,
    explicit: Boolean(item.explicit),
    previewUrl: null,
    platformLinks: {
      tidalId: idStr,
      tidalUrl: item.url || `https://tidal.com/browse/track/${idStr}`,
    },
  };
}

function mapDeezerTrack(
  item: DeezerSearchTrack,
  albumOverride?: { title?: string; cover_big?: string; cover_medium?: string; record_type?: string; release_date?: string }
): CandidateTrack {
  const alb = albumOverride || item.album;
  const rawAlbumType = alb?.record_type;
  const albumType =
    rawAlbumType === 'compile'
      ? 'compilation'
      : rawAlbumType === 'single'
        ? 'single'
        : rawAlbumType === 'ep'
          ? 'ep'
          : rawAlbumType === 'album'
            ? 'album'
            : 'unknown';

  const releaseYear =
    albumOverride?.release_date && /^\d{4}/.test(albumOverride.release_date)
      ? Number.parseInt(albumOverride.release_date.slice(0, 4), 10)
      : null;

  return {
    id: `dz-${item.id}`,
    provider: 'deezer',
    title: item.title,
    version: item.title_version?.replace(/^\(|\)$/g, '').trim() || null,
    artists: item.artist?.name ? [item.artist.name] : [],
    albumTitle: alb?.title || '',
    albumType,
    releaseYear,
    durationMs: (item.duration || 0) * 1000,
    coverUrl: alb?.cover_big || alb?.cover_medium || null,
    isrc: item.isrc || null,
    explicit: Boolean(item.explicit_lyrics),
    previewUrl: item.preview || null,
    platformLinks: {
      deezerId: String(item.id),
      deezerUrl: item.link || `https://www.deezer.com/track/${item.id}`,
    },
  };
}

async function searchDeezer(query: string): Promise<ProviderSearchResult> {
  const url = `https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=8`;
  try {
    let res = await fetchWithTimeout(url);
    if (!res.ok) {
      if (res.status === 429) return { items: [], rateLimited: true, retryAfterMs: 3000 };
      return { items: [] };
    }
    let data = await res.json();
    // Deezer signals rate-limit via HTTP 200 + { error: { code: 4 } }
    if (data?.error?.code === 4) {
      await sleep(1600);
      res = await fetchWithTimeout(url);
      if (!res.ok) return { items: [], rateLimited: true, retryAfterMs: 3000 };
      data = await res.json();
      if (data?.error?.code === 4) {
        return { items: [], rateLimited: true, retryAfterMs: 3500 };
      }
    }

    const items: DeezerSearchTrack[] = data?.data || [];
    return { items: items.map((t) => mapDeezerTrack(t)) };
  } catch {
    return { items: [] };
  }
}

async function searchDeezerAlbumTracks(
  artist: string,
  albumTitle: string
): Promise<ProviderSearchResult> {
  const cacheKey = buildAlbumCacheKey('deezer', artist, albumTitle);
  const cached = getAlbumCache(cacheKey);
  if (cached) return { items: cached };

  const existing = inFlightAlbumSearches.get(cacheKey);
  if (existing) return existing;

  const job = (async (): Promise<ProviderSearchResult> => {
    try {
      const q = `${artist} ${albumTitle}`.trim();
      const res = await fetchWithTimeout(
        `https://api.deezer.com/search/album?q=${encodeURIComponent(q)}&limit=3`
      );
      if (!res.ok) return { items: [] };
      const data = await res.json();
      if (data?.error?.code === 4) {
        return { items: [], rateLimited: true, retryAfterMs: 3500 };
      }

      const albums = data?.data || [];
      if (albums.length === 0) return { items: [] };

      const alb = albums[0];
      const albRes = await fetchWithTimeout(`https://api.deezer.com/album/${alb.id}`);
      if (!albRes.ok) return { items: [] };
      const albJson = await albRes.json();
      if (albJson?.error?.code === 4) {
        return { items: [], rateLimited: true, retryAfterMs: 3500 };
      }

      const rawTracks: DeezerSearchTrack[] = albJson?.tracks?.data || [];
      const mapped = rawTracks.map((t) =>
        mapDeezerTrack(t, {
          title: albJson.title || alb.title,
          cover_big: albJson.cover_big || alb.cover_big,
          cover_medium: albJson.cover_medium || alb.cover_medium,
          record_type: albJson.record_type || alb.record_type,
          release_date: albJson.release_date,
        })
      );

      if (mapped.length > 0) setAlbumCache(cacheKey, mapped);
      return { items: mapped };
    } catch {
      return { items: [] };
    }
  })();

  inFlightAlbumSearches.set(cacheKey, job);
  try {
    return await job;
  } finally {
    inFlightAlbumSearches.delete(cacheKey);
  }
}

async function fetchDeezerTrackIsrc(deezerId: string): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(`https://api.deezer.com/track/${deezerId}`, {}, 2500);
    if (!res.ok) return null;
    const data = await res.json();
    return data?.isrc || null;
  } catch {
    return null;
  }
}

async function searchItunes(query: string): Promise<ProviderSearchResult> {
  try {
    const res = await fetchWithTimeout(
      `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=song&limit=8`
    );
    if (res.status === 403 || res.status === 429) {
      return { items: [], rateLimited: true, retryAfterMs: 3500 };
    }
    if (!res.ok) return { items: [] };
    const data = await res.json();
    const items: ItunesSearchTrack[] = data?.results || [];

    return {
      items: items.map((item) => {
        const year =
          item.releaseDate && /^\d{4}/.test(item.releaseDate)
            ? Number.parseInt(item.releaseDate.slice(0, 4), 10)
            : null;
        const highResCover = item.artworkUrl100
          ? item.artworkUrl100.replace(/100x100bb\.(jpg|png)/i, '400x400bb.$1')
          : null;

        return {
          id: `it-${item.trackId}`,
          provider: 'itunes',
          title: item.trackName,
          version: null,
          artists: item.artistName
            ? item.artistName.split(/,|&/).map((s) => s.trim()).filter(Boolean)
            : [],
          albumTitle: item.collectionName || '',
          albumType: 'unknown',
          releaseYear: year,
          durationMs: item.trackTimeMillis || 0,
          coverUrl: highResCover,
          isrc: null,
          explicit: item.trackExplicitness === 'explicit',
          previewUrl: item.previewUrl || null,
          platformLinks: {
            appleMusicUrl: item.trackViewUrl,
          },
        };
      }),
    };
  } catch {
    return { items: [] };
  }
}

async function enrichWithOdesli(candidate: CandidateTrack): Promise<CandidateTrack> {
  const sourceUrl =
    candidate.platformLinks.spotifyUrl ||
    candidate.platformLinks.tidalUrl ||
    candidate.platformLinks.deezerUrl ||
    candidate.platformLinks.appleMusicUrl;
  if (!sourceUrl) return candidate;

  try {
    const res = await fetchWithTimeout(
      `https://api.song.link/v1-alpha.1/links?url=${encodeURIComponent(sourceUrl)}`,
      {},
      3000
    );
    if (!res.ok) return candidate;
    const data = await res.json();
    const links = data?.linksByPlatform || {};
    const tidalUrl: string | undefined = links.tidal?.url;
    const tidalIdMatch = tidalUrl?.match(/\/track\/(\d+)/);
    const spotifyUrl: string | undefined = links.spotify?.url;
    const spotifyIdMatch = spotifyUrl?.match(/\/track\/([A-Za-z0-9]+)/);

    return {
      ...candidate,
      platformLinks: {
        ...candidate.platformLinks,
        tidalUrl: tidalUrl || candidate.platformLinks.tidalUrl,
        tidalId: tidalIdMatch?.[1] || candidate.platformLinks.tidalId,
        spotifyUrl: spotifyUrl || candidate.platformLinks.spotifyUrl,
        spotifyId: spotifyIdMatch?.[1] || candidate.platformLinks.spotifyId,
        appleMusicUrl: links.appleMusic?.url || candidate.platformLinks.appleMusicUrl,
        deezerUrl: links.deezer?.url || candidate.platformLinks.deezerUrl,
        youtubeMusicUrl: links.youtubeMusic?.url,
        songLinkUrl: data?.pageUrl,
      },
    };
  } catch {
    return candidate;
  }
}

function mergeCandidates(existing: CandidateTrack[], incoming: CandidateTrack[]) {
  const seenIds = new Set(existing.map((c) => c.id));
  for (const item of incoming) {
    if (!seenIds.has(item.id)) {
      existing.push(item);
      seenIds.add(item.id);
    }
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const tracks: YandexTrack[] = Array.isArray(body?.tracks) ? body.tracks.slice(0, 24) : [];
    const resolveOdesli = Boolean(body?.resolveOdesli);
    const customQuery = typeof body?.customQuery === 'string' ? body.customQuery.trim() : '';
    const targetService: TargetService = body?.targetService || 'spotify';
    const targetAuth = body?.targetAuth as
      | { token?: string; clientToken?: string | null; countryCode?: string | null }
      | undefined;

    if (tracks.length === 0) {
      return NextResponse.json({ results: [] });
    }

    if ((targetService === 'spotify' || targetService === 'tidal') && !targetAuth?.token) {
      const serviceLabel = targetService === 'spotify' ? 'Spotify' : 'Tidal';
      return NextResponse.json({
        results: tracks.map((t) => ({ trackId: t.id, ranked: [], skipped: true })),
        authError: `Сессия ${serviceLabel} не подключена. Чтобы искать и проверять треки напрямую в ${serviceLabel} (а не в Deezer), подключите веб-сессию.`,
        rateLimited: false,
        retryAfterMs: 0,
      });
    }

    const expectedProvider = getExpectedCandidateProvider(targetService);

    let authError: string | null = null;
    let rateLimited = false;
    let retryAfterMs = 0;

    async function runPrimaryTargetSearch(query: string): Promise<ProviderSearchResult> {
      if (targetService === 'spotify') {
        return targetAuth?.token
          ? searchSpotifyCatalog(query, targetAuth.token, { clientToken: targetAuth.clientToken })
          : { items: [] };
      }
      if (targetService === 'tidal') {
        return targetAuth?.token
          ? searchTidal(
              query,
              targetAuth.token,
              targetAuth.clientToken,
              targetAuth.countryCode || 'US'
            )
          : { items: [] };
      }
      if (targetService === 'apple') {
        return searchItunes(query);
      }
      return searchDeezer(query);
    }

    const workerConcurrency =
      tracks.length <= 1
        ? 1
        : targetService === 'spotify'
          ? 4
          : targetService === 'tidal'
            ? 3
            : 5;

    const results = await mapWithConcurrency(
      tracks,
      workerConcurrency,
      async (source): Promise<{ trackId: string; ranked: RankedCandidate[]; skipped?: boolean }> => {
        if (authError || rateLimited) {
          return { trackId: source.id, ranked: [], skipped: true };
        }

        const parsed = parseTrackTitleAndVersion(source.title, source.version);
        const primaryArtist = source.artists[0] || '';
        const cleanBaseTitle = parsed.baseTitle || source.title;
        const versionStr = source.version ? ` ${source.version}` : '';
        const strictQuery = customQuery || `${primaryArtist} ${cleanBaseTitle}${versionStr}`.trim();
        const broadQuery = customQuery || `${primaryArtist} ${cleanBaseTitle}`.trim();

        const combined: CandidateTrack[] = [];
        const hasBestExact = () => {
          if (combined.length === 0) return false;
          const r = rankCandidates(source, combined);
          return r[0]?.breakdown.status === 'exact';
        };
        const hasStrongCandidate = () => {
          if (combined.length === 0) return false;
          const r = rankCandidates(source, combined);
          const top = r[0];
          return Boolean(
            top &&
              (top.breakdown.status === 'exact' ||
                (top.breakdown.status === 'review' && top.breakdown.totalScore >= 82))
          );
        };

        const checkOutcome = (res: ProviderSearchResult) => {
          if (res.authExpired) {
            authError = `Сессия ${targetService === 'spotify' ? 'Spotify' : 'Tidal'} истекла или отклонена. Обновите подключение во вкладке «Перенос».`;
            return false;
          }
          if (res.rateLimited) {
            rateLimited = true;
            retryAfterMs = Math.max(retryAfterMs, res.retryAfterMs || 4000);
            return false;
          }
          if (authError || rateLimited) {
            return false;
          }
          mergeCandidates(combined, res.items);
          return true;
        };

        if (!customQuery) {
          // Tier 1 for Tidal: Exact ISRC search (Spotify runs Pathfinder first to avoid /v1/search 429 cooldowns)
          if (source.isrc && targetService === 'tidal' && targetAuth?.token) {
            const isrcRes = await runPrimaryTargetSearch(source.isrc);
            if (!checkOutcome(isrcRes)) {
              return { trackId: source.id, ranked: [], skipped: true };
            }
          }

          // Tier 2: Instant in-memory Album Cache lookup strictly for targetService
          if (!hasBestExact() && source.albumTitle && primaryArtist) {
            const cachedAlbum = getAlbumCache(
              buildAlbumCacheKey(targetService, primaryArtist, source.albumTitle)
            );
            if (cachedAlbum) {
              mergeCandidates(combined, cachedAlbum);
            }
          }
        }

        // Tier 3: Primary query search (uses Spotify Pathfinder GraphQL directly!)
        if (!hasBestExact()) {
          const primaryRes = await runPrimaryTargetSearch(strictQuery);
          if (!checkOutcome(primaryRes)) {
            return { trackId: source.id, ranked: [], skipped: true };
          }
        }

        // Tier 4: Broad artist + baseTitle (without noisy version brackets)
        if (!hasStrongCandidate() && strictQuery !== broadQuery) {
          const broadRes = await runPrimaryTargetSearch(broadQuery);
          if (!checkOutcome(broadRes)) {
            return { trackId: source.id, ranked: [], skipped: true };
          }
        }

        // Tier 4b: Spaced CamelCase artist variant (e.g. "MickeyMouse" -> "Mickey Mouse")
        const spacedArtist = primaryArtist.replace(/([\p{Ll}])([\p{Lu}])/gu, '$1 $2').trim();
        if (!customQuery && !hasStrongCandidate() && spacedArtist && spacedArtist !== primaryArtist) {
          const spacedRes = await runPrimaryTargetSearch(`${spacedArtist} ${cleanBaseTitle}`.trim());
          if (!checkOutcome(spacedRes)) {
            return { trackId: source.id, ranked: [], skipped: true };
          }
        }

        // Spotify ISRC REST fallback ONLY when Pathfinder did not already yield a strong match
        if (
          !customQuery &&
          !hasStrongCandidate() &&
          source.isrc &&
          targetService === 'spotify' &&
          targetAuth?.token &&
          !isSpotifyWebApiInCooldown()
        ) {
          const isrcRes = await runPrimaryTargetSearch(`isrc:${source.isrc}`);
          if (!checkOutcome(isrcRes)) {
            return { trackId: source.id, ranked: [], skipped: true };
          }
        }

        // Tier 5: Album tracklist fetch or scoped field search (skip if already strong match)
        if (!customQuery && !hasStrongCandidate() && source.albumTitle && primaryArtist) {
          if (targetService === 'spotify' && targetAuth?.token) {
            const albRes = await searchSpotifyAlbumTracks(
              primaryArtist,
              source.albumTitle,
              targetAuth.token,
              targetAuth.clientToken
            );
            if (!checkOutcome(albRes)) {
              return { trackId: source.id, ranked: [], skipped: true };
            }
            if (!hasStrongCandidate() && !isSpotifyWebApiInCooldown()) {
              const scopedRes = await searchSpotifyCatalog(
                `track:${cleanBaseTitle} artist:${primaryArtist}`,
                targetAuth.token,
                { clientToken: targetAuth.clientToken }
              );
              if (!checkOutcome(scopedRes)) {
                return { trackId: source.id, ranked: [], skipped: true };
              }
            }
          } else if (targetService === 'deezer') {
            const dzAlbRes = await searchDeezerAlbumTracks(primaryArtist, source.albumTitle);
            if (dzAlbRes.items.length > 0) {
              mergeCandidates(combined, dzAlbRes.items);
            }
          }
        }

        // Tier 6: Auto-Romanization variants for Cyrillic titles/artists
        if (
          !hasStrongCandidate() &&
          (hasCyrillic(broadQuery) || hasCyrillic(source.title) || hasCyrillic(primaryArtist))
        ) {
          const romanVariants = buildRomanizedSearchVariants(broadQuery).slice(0, 2);
          for (const rv of romanVariants) {
            const rvRes = await runPrimaryTargetSearch(rv);
            if (!checkOutcome(rvRes)) break;
            if (hasStrongCandidate()) break;
          }
          if (authError || rateLimited) {
            return { trackId: source.id, ranked: [], skipped: true };
          }
        }

        // Tier 7: Title-only discovery for distinctive titles
        if (!customQuery && !hasStrongCandidate() && cleanBaseTitle.length >= 5) {
          const titleOnlyRes = await runPrimaryTargetSearch(cleanBaseTitle);
          if (!checkOutcome(titleOnlyRes)) {
            return { trackId: source.id, ranked: [], skipped: true };
          }
        }

        // Tier 8: Cross-catalog ISRC / Odesli ID bridge -> always resolve inside targetService catalog
        if (
          !customQuery &&
          !hasStrongCandidate() &&
          (targetService === 'spotify' || targetService === 'tidal') &&
          targetAuth?.token
        ) {
          const dzBridge = await searchDeezer(broadQuery);
          if (dzBridge.items.length > 0) {
            const dzTop = rankCandidates(source, dzBridge.items)[0];
            if (dzTop && dzTop.breakdown.status !== 'missing') {
              const dzNumericId = dzTop.candidate.platformLinks.deezerId;
              if (dzNumericId) {
                const discoveredIsrc = await fetchDeezerTrackIsrc(dzNumericId);
                if (discoveredIsrc && (targetService !== 'spotify' || !isSpotifyWebApiInCooldown())) {
                  const bridgeRes = await runPrimaryTargetSearch(
                    targetService === 'spotify' ? `isrc:${discoveredIsrc}` : discoveredIsrc
                  );
                  if (!checkOutcome(bridgeRes)) {
                    return { trackId: source.id, ranked: [], skipped: true };
                  }
                }
              }
              if (combined.length === 0) {
                const odesliResolved = await enrichWithOdesli(dzTop.candidate);
                if (targetService === 'spotify' && odesliResolved.platformLinks.spotifyId) {
                  const directRes = await fetchSpotifyTrackById(
                    odesliResolved.platformLinks.spotifyId,
                    targetAuth.token,
                    targetAuth.clientToken
                  );
                  if (!checkOutcome(directRes)) {
                    return { trackId: source.id, ranked: [], skipped: true };
                  }
                } else if (targetService === 'tidal' && odesliResolved.platformLinks.tidalId) {
                  const directRes = await fetchTidalTrackById(
                    odesliResolved.platformLinks.tidalId,
                    targetAuth.token,
                    targetAuth.clientToken,
                    targetAuth.countryCode || 'US'
                  );
                  if (!checkOutcome(directRes)) {
                    return { trackId: source.id, ranked: [], skipped: true };
                  }
                }
              }
            }
          }
        }

        // Strict catalog invariant: never return foreign-provider tracks
        const strictCatalogCandidates = combined.filter((c) => c.provider === expectedProvider);
        const ranked = rankCandidates(source, strictCatalogCandidates);
        if (resolveOdesli && ranked.length > 0 && ranked[0].breakdown.status !== 'missing') {
          ranked[0] = {
            ...ranked[0],
            candidate: await enrichWithOdesli(ranked[0].candidate),
          };
        }

        return {
          trackId: source.id,
          ranked: ranked.slice(0, 8),
        };
      }
    );

    return NextResponse.json({
      results,
      authError,
      rateLimited,
      retryAfterMs,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Ошибка поиска совпадений';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
