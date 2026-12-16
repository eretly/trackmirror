import { CandidateTrack } from './types';
import { fetchSpotifyWithFallback, parseRetryAfterMs } from './transfer-helpers';

export interface SpotifyRawTrack {
  id: string;
  name: string;
  duration_ms: number;
  explicit?: boolean;
  preview_url?: string | null;
  external_ids?: { isrc?: string };
  external_urls?: { spotify?: string };
  artists?: Array<{ name?: string }>;
  album?: {
    id?: string;
    name?: string;
    album_type?: string;
    release_date?: string;
    images?: Array<{ url?: string; width?: number }>;
  };
}

export interface SpotifySearchResult {
  items: CandidateTrack[];
  rateLimited?: boolean;
  retryAfterMs?: number;
  authExpired?: boolean;
}

const DEFAULT_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const DEFAULT_SEARCH_TRACKS_HASH =
  'b02683192a98dde7966b5e6655a79eeb62713eab703eda9902c932818dd52751';

const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_SEARCH_CACHE = 600;
const searchCache = new Map<string, { items: CandidateTrack[]; cachedAt: number }>();

let cachedHash: { value: string; expiresAt: number } = {
  value: DEFAULT_SEARCH_TRACKS_HASH,
  expiresAt: 0,
};

let cachedAnonymousClientToken: { value: string; expiresAt: number } | null = null;
let webApiCooldownUntil = 0;
let inFlightClientToken: Promise<string | null> | null = null;
let inFlightHashRefresh: Promise<string> | null = null;
const inFlightSearchQueries = new Map<string, Promise<SpotifySearchResult>>();

export function resetSpotifySearchStateForTests() {
  searchCache.clear();
  inFlightSearchQueries.clear();
  cachedHash = { value: DEFAULT_SEARCH_TRACKS_HASH, expiresAt: 0 };
  cachedAnonymousClientToken = null;
  inFlightClientToken = null;
  inFlightHashRefresh = null;
  webApiCooldownUntil = 0;
}

async function fetchSpotifyTimeout(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
  timeoutMs = 5500
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, {
      ...init,
      signal: init.signal || controller.signal,
      cache: 'no-store',
    });
  } finally {
    clearTimeout(timer);
  }
}

export function isSpotifyWebApiInCooldown(nowMs = Date.now()): boolean {
  return webApiCooldownUntil > nowMs;
}

export function mapSpotifyRestTrack(
  item: SpotifyRawTrack,
  fallbackAlbum?: SpotifyRawTrack['album']
): CandidateTrack {
  const album = item.album || fallbackAlbum;
  const releaseDate = album?.release_date || '';
  const releaseYear = /^\d{4}/.test(releaseDate)
    ? Number.parseInt(releaseDate.slice(0, 4), 10)
    : null;
  const rawAlbumType = album?.album_type;
  const albumType =
    rawAlbumType === 'compilation'
      ? 'compilation'
      : rawAlbumType === 'single'
        ? 'single'
        : rawAlbumType === 'album'
          ? 'album'
          : 'unknown';
  const coverUrl =
    album?.images?.find((img) => (img.width || 0) >= 300 && (img.width || 0) <= 640)?.url ||
    album?.images?.[0]?.url ||
    null;

  return {
    id: `sp-${item.id}`,
    provider: 'spotify',
    title: item.name,
    version: null,
    artists: (item.artists || []).map((a) => a.name || '').filter(Boolean),
    albumTitle: album?.name || '',
    albumType,
    releaseYear,
    durationMs: item.duration_ms || 0,
    coverUrl,
    isrc: item.external_ids?.isrc || null,
    explicit: Boolean(item.explicit),
    previewUrl: item.preview_url || null,
    platformLinks: {
      spotifyId: item.id,
      spotifyUrl: item.external_urls?.spotify || `https://open.spotify.com/track/${item.id}`,
    },
  };
}

export function mapPathfinderTrackItem(rawWrapper: unknown): CandidateTrack | null {
  if (!rawWrapper || typeof rawWrapper !== 'object') return null;
  const rec = rawWrapper as {
    item?: { data?: Record<string, unknown> };
    data?: Record<string, unknown>;
  };
  const data = (rec.item?.data || rec.data || rec) as {
    __typename?: string;
    uri?: string;
    id?: string;
    name?: string;
    duration?: { totalMilliseconds?: number };
    duration_ms?: number;
    contentRating?: { label?: string };
    artists?: {
      items?: Array<{ profile?: { name?: string }; name?: string }>;
    };
    albumOfTrack?: {
      name?: string;
      type?: string;
      date?: { year?: number };
      coverArt?: { sources?: Array<{ url?: string; width?: number }> };
    };
  };

  if (data.__typename && data.__typename !== 'Track') return null;
  const idMatch = typeof data.uri === 'string' ? data.uri.match(/spotify:track:([A-Za-z0-9]+)/) : null;
  const trackId = idMatch?.[1] || (typeof data.id === 'string' ? data.id : null);
  const title = typeof data.name === 'string' ? data.name.trim() : '';
  if (!trackId || !title) return null;

  const artists = (data.artists?.items || [])
    .map((a) => a.profile?.name || a.name || '')
    .filter(Boolean);

  const sources = data.albumOfTrack?.coverArt?.sources || [];
  const coverUrl =
    sources.find((s) => (s.width || 0) >= 300 && (s.width || 0) <= 640)?.url ||
    sources[0]?.url ||
    null;

  const rawAlbumType = (data.albumOfTrack?.type || '').toLowerCase();
  const albumType =
    rawAlbumType === 'compilation'
      ? 'compilation'
      : rawAlbumType === 'single'
        ? 'single'
        : rawAlbumType === 'album'
          ? 'album'
          : 'unknown';

  const year =
    typeof data.albumOfTrack?.date?.year === 'number' && data.albumOfTrack.date.year > 1900
      ? data.albumOfTrack.date.year
      : null;

  return {
    id: `sp-${trackId}`,
    provider: 'spotify',
    title,
    version: null,
    artists,
    albumTitle: data.albumOfTrack?.name || '',
    albumType,
    releaseYear: year,
    durationMs: data.duration?.totalMilliseconds || data.duration_ms || 0,
    coverUrl,
    isrc: null,
    explicit: data.contentRating?.label === 'EXPLICIT',
    previewUrl: null,
    platformLinks: {
      spotifyId: trackId,
      spotifyUrl: `https://open.spotify.com/track/${trackId}`,
    },
  };
}

function getCachedSearch(key: string): CandidateTrack[] | null {
  const entry = searchCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > SEARCH_CACHE_TTL_MS) {
    searchCache.delete(key);
    return null;
  }
  return entry.items;
}

function setCachedSearch(key: string, items: CandidateTrack[]) {
  if (items.length === 0) return;
  if (searchCache.size >= MAX_SEARCH_CACHE) {
    const oldest = searchCache.keys().next().value;
    if (oldest) searchCache.delete(oldest);
  }
  searchCache.set(key, { items, cachedAt: Date.now() });
}

export async function getSpotifyWebClientToken(
  fetchImpl: typeof fetch = fetch
): Promise<string | null> {
  if (cachedAnonymousClientToken && cachedAnonymousClientToken.expiresAt > Date.now()) {
    return cachedAnonymousClientToken.value;
  }

  if (inFlightClientToken) {
    return inFlightClientToken;
  }

  inFlightClientToken = (async () => {
    try {
      const res = await fetchSpotifyTimeout(
        'https://clienttoken.spotify.com/v1/clienttoken',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'User-Agent': DEFAULT_CHROME_UA,
          },
          body: JSON.stringify({
            client_data: {
              client_version: '1.2.52.442.g356e1793',
              client_id: 'd8a5ed958d274c2e8ee717e6a4b0971d',
              js_sdk_data: {
                device_brand: 'unknown',
                device_model: 'unknown',
                os: 'windows',
                os_version: 'NT 10.0',
                device_id: 'trackmirror-web',
                device_type: 'computer',
              },
            },
          }),
        },
        fetchImpl,
        4500
      );
      if (!res.ok) return null;
      const json = (await res.json().catch(() => null)) as {
        granted_token?: { token?: string; expires_after_seconds?: number };
      } | null;
      const token = json?.granted_token?.token;
      if (!token) return null;
      const ttlSec = Math.min(3600, Math.max(300, json?.granted_token?.expires_after_seconds || 1800));
      cachedAnonymousClientToken = {
        value: token,
        expiresAt: Date.now() + ttlSec * 1000,
      };
      return token;
    } catch {
      return null;
    } finally {
      inFlightClientToken = null;
    }
  })();

  return inFlightClientToken;
}

export async function getSpotifySearchTracksHash(
  forceRefresh = false,
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  if (!forceRefresh && cachedHash.expiresAt > Date.now()) {
    return cachedHash.value;
  }
  if (!forceRefresh && inFlightHashRefresh) {
    return inFlightHashRefresh;
  }

  inFlightHashRefresh = (async () => {
    try {
      const htmlRes = await fetchSpotifyTimeout(
        'https://open.spotify.com/',
        { headers: { 'User-Agent': DEFAULT_CHROME_UA } },
        fetchImpl,
        5000
      );
      if (!htmlRes.ok) return cachedHash.value;
      const html = await htmlRes.text();
      const mainJsUrl = html.match(
        /src="(https:\/\/open\.spotifycdn\.com\/cdn\/build\/web-player\/web-player[^"]+\.js)"/
      )?.[1];
      if (!mainJsUrl) return cachedHash.value;

      const mainJs = await (await fetchSpotifyTimeout(mainJsUrl, {}, fetchImpl, 5000)).text();
      const directMatch = mainJs.match(
        /["']searchTracks["']\s*,\s*["']query["']\s*,\s*["']([a-f0-9]{64})["']/
      );
      if (directMatch?.[1]) {
        cachedHash = { value: directMatch[1], expiresAt: Date.now() + 6 * 60 * 60 * 1000 };
        return cachedHash.value;
      }

      const searchChunkPair = mainJs.match(/(\d+)\s*:\s*["']xpui-routes-search["']/);
      if (searchChunkPair?.[1]) {
        const chunkId = searchChunkPair[1];
        const hashMatch = mainJs.match(new RegExp(`\\b${chunkId}\\s*:\\s*["']([a-f0-9]{8,16})["']`));
        if (hashMatch?.[1]) {
          const chunkUrl = `https://open.spotifycdn.com/cdn/build/web-player/xpui-routes-search.${hashMatch[1]}.js`;
          const chunkJs = await (await fetchSpotifyTimeout(chunkUrl, {}, fetchImpl, 5000)).text();
          const opMatch = chunkJs.match(
            /["']searchTracks["']\s*,\s*["']query["']\s*,\s*["']([a-f0-9]{64})["']/
          );
          if (opMatch?.[1]) {
            cachedHash = { value: opMatch[1], expiresAt: Date.now() + 6 * 60 * 60 * 1000 };
            return cachedHash.value;
          }
        }
      }
    } catch {
      // Keep existing hash fallback
    } finally {
      inFlightHashRefresh = null;
    }
    cachedHash = { value: cachedHash.value, expiresAt: Date.now() + 30 * 60 * 1000 };
    return cachedHash.value;
  })();

  return inFlightHashRefresh;
}

async function querySpotifyPathfinder(
  query: string,
  token: string,
  clientToken: string | null | undefined,
  fetchImpl: typeof fetch
): Promise<{
  ok: boolean;
  items: CandidateTrack[];
  status: number;
  retryAfterMs?: number;
}> {
  const effectiveClientToken = clientToken || (await getSpotifyWebClientToken(fetchImpl));
  let hash = await getSpotifySearchTracksHash(false, fetchImpl);

  const runOnce = async (opHash: string) => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'app-platform': 'WebPlayer',
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Origin: 'https://open.spotify.com',
      Referer: 'https://open.spotify.com/',
      'User-Agent': DEFAULT_CHROME_UA,
    };
    if (effectiveClientToken) {
      headers['client-token'] = effectiveClientToken;
    }

    return fetchSpotifyTimeout(
      'https://api-partner.spotify.com/pathfinder/v1/query',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          variables: {
            searchTerm: query,
            offset: 0,
            limit: 15,
            numberOfTopResults: 5,
            includeAudiobooks: false,
            includePreReleases: false,
            includeAlbumPreReleases: false,
            includeAuthors: false,
            includeEpisodeContentRatingsV2: false,
          },
          operationName: 'searchTracks',
          extensions: {
            persistedQuery: {
              version: 1,
              sha256Hash: opHash,
            },
          },
        }),
      },
      fetchImpl,
      5500
    );
  };

  let res = await runOnce(hash);
  let json = (await res.json().catch(() => null)) as {
    data?: { searchV2?: { tracksV2?: { items?: unknown[] } } };
    errors?: Array<{ message?: string }>;
  } | null;

  const isStaleHash =
    res.status === 400 ||
    Boolean(json?.errors?.some((e) => /PersistedQueryNotFound/i.test(e?.message || '')));

  if (isStaleHash) {
    hash = await getSpotifySearchTracksHash(true, fetchImpl);
    res = await runOnce(hash);
    json = (await res.json().catch(() => null)) as typeof json;
  }

  if (res.status === 429) {
    return {
      ok: false,
      items: [],
      status: 429,
      retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after'), 4000),
    };
  }

  if (!res.ok) {
    return { ok: false, items: [], status: res.status };
  }

  const rawItems = json?.data?.searchV2?.tracksV2?.items || [];
  const mapped = rawItems
    .map(mapPathfinderTrackItem)
    .filter((item): item is CandidateTrack => Boolean(item));
  return { ok: true, items: mapped, status: 200 };
}

async function querySpotifyRestSearch(
  query: string,
  token: string,
  clientToken: string | null | undefined,
  fetchImpl: typeof fetch
): Promise<{
  ok: boolean;
  items: CandidateTrack[];
  status: number;
  retryAfterMs?: number;
}> {
  const url = `https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=track&limit=10`;
  const res = await fetchSpotifyWithFallback(url, { method: 'GET' }, token, clientToken, fetchImpl, {
    timeoutMs: 5000,
  });
  if (res.status === 429) {
    const retryMs = parseRetryAfterMs(res.headers.get('retry-after'), 8000);
    webApiCooldownUntil = Date.now() + Math.min(45_000, Math.max(5000, retryMs));
    return { ok: false, items: [], status: 429, retryAfterMs: retryMs };
  }
  if (!res.ok) {
    return { ok: false, items: [], status: res.status };
  }
  const data = (await res.json().catch(() => null)) as {
    tracks?: { items?: SpotifyRawTrack[] };
  } | null;
  const rawItems = data?.tracks?.items || [];
  return {
    ok: true,
    items: rawItems.map((item) => mapSpotifyRestTrack(item)),
    status: 200,
  };
}

export async function searchSpotifyCatalog(
  query: string,
  token: string,
  opts: {
    clientToken?: string | null;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<SpotifySearchResult> {
  const cleanQuery = query.trim();
  if (!cleanQuery) return { items: [] };

  const cacheKey = cleanQuery.toLowerCase();
  const cached = getCachedSearch(cacheKey);
  if (cached) return { items: cached };

  const fetchImpl = opts.fetchImpl || fetch;
  const dedupeKey = fetchImpl === fetch ? `${cacheKey}:${token.slice(-10)}` : null;
  if (dedupeKey && inFlightSearchQueries.has(dedupeKey)) {
    return inFlightSearchQueries.get(dedupeKey)!;
  }

  const runSearch = async (): Promise<SpotifySearchResult> => {
    const isIsrcQuery = /^isrc:/i.test(cleanQuery);

    // For non-ISRC queries with Web Player tokens, prefer Pathfinder first (bypasses strict Developer API /v1/search 429 limits).
    if (!isIsrcQuery) {
      try {
        const pf = await querySpotifyPathfinder(cleanQuery, token, opts.clientToken, fetchImpl);
        if (pf.ok) {
          if (pf.items.length > 0) setCachedSearch(cacheKey, pf.items);
          return { items: pf.items };
        }
        if (pf.status === 401) {
          return { items: [], authExpired: true };
        }
        if (!isSpotifyWebApiInCooldown()) {
          const rest = await querySpotifyRestSearch(cleanQuery, token, opts.clientToken, fetchImpl);
          if (rest.ok) {
            if (rest.items.length > 0) setCachedSearch(cacheKey, rest.items);
            return { items: rest.items };
          }
          if (rest.status === 401) return { items: [], authExpired: true };
          if (rest.status === 429 || pf.status === 429) {
            return {
              items: [],
              rateLimited: true,
              retryAfterMs: Math.min(8000, rest.retryAfterMs || pf.retryAfterMs || 4000),
            };
          }
        } else if (pf.status === 429) {
          return {
            items: [],
            rateLimited: true,
            retryAfterMs: Math.min(8000, pf.retryAfterMs || 4000),
          };
        }
        return { items: [] };
      } catch {
        // Fall through to REST attempt if not in cooldown
      }
    }

    // ISRC queries (or fallback when Pathfinder errored)
    if (isSpotifyWebApiInCooldown()) {
      // Do not throw rateLimited on optional Tier 1 ISRC when REST API is already cooling down;
      // let subsequent text tiers run via Pathfinder.
      return { items: [] };
    }

    try {
      const rest = await querySpotifyRestSearch(cleanQuery, token, opts.clientToken, fetchImpl);
      if (rest.ok) {
        if (rest.items.length > 0) setCachedSearch(cacheKey, rest.items);
        return { items: rest.items };
      }
      if (rest.status === 401) {
        return { items: [], authExpired: true };
      }
      if (rest.status === 429) {
        // If ISRC REST search hit 429, cooldown is now set; do not abort the whole batch
        // before Pathfinder text tiers get a chance to match the track.
        if (isIsrcQuery) {
          return { items: [] };
        }
        return {
          items: [],
          rateLimited: true,
          retryAfterMs: Math.min(8000, rest.retryAfterMs || 4500),
        };
      }
      return { items: [] };
    } catch {
      return { items: [] };
    }
  };

  if (!dedupeKey) {
    return runSearch();
  }

  const promise = runSearch().finally(() => {
    inFlightSearchQueries.delete(dedupeKey);
  });
  inFlightSearchQueries.set(dedupeKey, promise);
  return promise;
}

export async function fetchSpotifyEmbedTrack(
  spotifyId: string,
  fetchImpl: typeof fetch = fetch
): Promise<CandidateTrack | null> {
  try {
    const res = await fetchImpl(
      `https://open.spotify.com/embed/track/${encodeURIComponent(spotifyId)}`,
      {
        headers: { 'User-Agent': DEFAULT_CHROME_UA },
        cache: 'no-store',
      }
    );
    if (!res.ok) return null;
    const html = await res.text();
    const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!match?.[1]) return null;
    const parsed = JSON.parse(match[1]) as {
      props?: {
        pageProps?: {
          state?: {
            data?: {
              entity?: {
                id?: string;
                name?: string;
                title?: string;
                duration?: number;
                isExplicit?: boolean;
                releaseDate?: { isoString?: string };
                audioPreview?: { url?: string };
                artists?: Array<{ name?: string }>;
                visualIdentity?: { image?: Array<{ url?: string; maxWidth?: number }> };
              };
            };
          };
        };
      };
    };
    const entity = parsed?.props?.pageProps?.state?.data?.entity;
    const title = entity?.name || entity?.title;
    if (!title) return null;
    const releaseIso = entity?.releaseDate?.isoString || '';
    const releaseYear = /^\d{4}/.test(releaseIso)
      ? Number.parseInt(releaseIso.slice(0, 4), 10)
      : null;
    const imgs = entity?.visualIdentity?.image || [];
    const coverUrl =
      imgs.find((i) => (i.maxWidth || 0) >= 300)?.url || imgs[0]?.url || null;

    return {
      id: `sp-${spotifyId}`,
      provider: 'spotify',
      title,
      version: null,
      artists: (entity?.artists || []).map((a) => a.name || '').filter(Boolean),
      albumTitle: '',
      albumType: 'unknown',
      releaseYear,
      durationMs: entity?.duration || 0,
      coverUrl,
      isrc: null,
      explicit: Boolean(entity?.isExplicit),
      previewUrl: entity?.audioPreview?.url || null,
      platformLinks: {
        spotifyId,
        spotifyUrl: `https://open.spotify.com/track/${spotifyId}`,
      },
    };
  } catch {
    return null;
  }
}
