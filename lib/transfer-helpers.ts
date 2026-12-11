import { TargetService, TrackMatchRecord, TransferStatus } from './types';

export function extractBearerToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^Bearer\s+/i.test(trimmed)) {
    return trimmed.replace(/^Bearer\s+/i, '').trim() || null;
  }
  if (trimmed.includes('accessToken') || trimmed.includes('access_token')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed?.accessToken === 'string' && parsed.accessToken.trim()) {
        return parsed.accessToken.trim();
      }
      if (typeof parsed?.access_token === 'string' && parsed.access_token.trim()) {
        return parsed.access_token.trim();
      }
    } catch {
      // fall through
    }
  }
  return trimmed;
}

export function extractDeezerArl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const val = parsed?.arl || parsed?.token;
      if (typeof val === 'string' && val.trim().length >= 32) {
        return val.trim();
      }
    } catch {
      // fall through
    }
  }

  // Handle "Cookie: ... arl=xxxx; ..." or "arl=xxxx"
  const arlParamMatch = trimmed.match(/(?:^|[;\s])arl=([a-zA-Z0-9_-]{32,512})/i);
  if (arlParamMatch?.[1]) {
    return arlParamMatch[1].trim();
  }

  // Bare token (Deezer arl is typically 192 lowercase hex chars, accept 64..512 alphanumeric/_/-)
  const bare = trimmed.replace(/^['"]|['"]$/g, '').trim();
  if (/^[a-zA-Z0-9_-]{64,512}$/.test(bare)) {
    return bare;
  }

  return null;
}

export function extractTrackIdFromUrl(
  url: string | null | undefined,
  service: 'spotify' | 'tidal' | 'deezer'
): string | null {
  if (!url) return null;
  if (service === 'spotify') {
    const m = url.match(/open\.spotify\.com\/track\/([a-zA-Z0-9]+)/i);
    return m?.[1] || null;
  }
  if (service === 'tidal') {
    const m = url.match(/tidal\.com\/(?:browse\/)?track\/(\d+)/i);
    return m?.[1] || null;
  }
  if (service === 'deezer') {
    const m = url.match(/deezer\.com\/(?:[a-z]{2}\/)?track\/(\d+)/i);
    return m?.[1] || null;
  }
  return null;
}

export function getTransferTargetId(
  record: Pick<TrackMatchRecord, 'bestMatch'>,
  service: TargetService
): string | null {
  const links = record.bestMatch?.platformLinks;
  if (!links) return null;

  if (service === 'spotify') {
    return links.spotifyId || extractTrackIdFromUrl(links.spotifyUrl, 'spotify');
  }
  if (service === 'tidal') {
    return links.tidalId || extractTrackIdFromUrl(links.tidalUrl, 'tidal');
  }
  if (service === 'deezer') {
    return links.deezerId || extractTrackIdFromUrl(links.deezerUrl, 'deezer');
  }
  return null;
}

export function filterEligibleTransferRecords(
  records: TrackMatchRecord[],
  opts: {
    onlyConfirmedExact: boolean;
    preserveOldestFirst: boolean;
    mode?: 'remaining' | 'errors' | 'all';
  }
): TrackMatchRecord[] {
  const base = records.filter((r) => {
    if (opts.onlyConfirmedExact) {
      return r.breakdown.status === 'exact';
    }
    return r.breakdown.status === 'exact' || r.breakdown.status === 'review';
  });

  const ordered = opts.preserveOldestFirst ? [...base].reverse() : base;
  const mode = opts.mode || 'all';

  if (mode === 'remaining') {
    return ordered.filter(
      (r) =>
        r.transferStatus !== 'transferred' &&
        r.transferStatus !== 'reliked' &&
        r.transferStatus !== 'skipped'
    );
  }

  if (mode === 'errors') {
    return ordered.filter((r) => r.transferStatus === 'error');
  }

  return ordered;
}

export function parseRetryAfterMs(headerVal: string | null, fallbackMs = 3500): number {
  if (!headerVal) return fallbackMs;
  const num = Number(headerVal);
  if (Number.isFinite(num) && num > 0) {
    return Math.min(20000, Math.max(1500, Math.round(num * 1000)));
  }
  return fallbackMs;
}

export function hasDeezerGatewayError(errorField: unknown): boolean {
  if (!errorField) return false;
  if (Array.isArray(errorField)) return errorField.length > 0;
  if (typeof errorField === 'object') return Object.keys(errorField).length > 0;
  return Boolean(errorField);
}

export function isDeezerGatewaySuccess(json: unknown): boolean {
  if (!json || typeof json !== 'object') return false;
  const obj = json as { error?: unknown; results?: unknown };
  if (hasDeezerGatewayError(obj.error)) return false;
  if (obj.results === false || obj.results === null || obj.results === undefined) {
    return false;
  }
  return true;
}

export function isDeezerDataExistsError(json: unknown): boolean {
  if (!json || typeof json !== 'object') return false;
  const obj = json as { error?: unknown };
  if (!hasDeezerGatewayError(obj.error)) return false;
  const serialized = JSON.stringify(obj.error).toUpperCase();
  return serialized.includes('DATA_EXISTS') || serialized.includes('ALREADY');
}

export function isDeezerAuthError(json: unknown): boolean {
  if (!json || typeof json !== 'object') return false;
  const obj = json as { error?: unknown };
  if (!hasDeezerGatewayError(obj.error)) return false;
  const serialized = JSON.stringify(obj.error).toUpperCase();
  return (
    serialized.includes('NEED_USER_AUTH_REQUIRED') ||
    serialized.includes('NOT_LOGGED') ||
    serialized.includes('USER_NOT_LOGGED')
  );
}

export function isDeezerCsrfError(json: unknown): boolean {
  if (!json || typeof json !== 'object') return false;
  const obj = json as { error?: unknown };
  if (!hasDeezerGatewayError(obj.error)) return false;
  const serialized = JSON.stringify(obj.error).toUpperCase();
  return (
    serialized.includes('VALID_TOKEN_REQUIRED') ||
    serialized.includes('CSRF') ||
    serialized.includes('INVALID_TOKEN')
  );
}

export function isDeezerQuotaError(json: unknown): boolean {
  if (!json || typeof json !== 'object') return false;
  const obj = json as { error?: unknown };
  if (!hasDeezerGatewayError(obj.error)) return false;
  const serialized = JSON.stringify(obj.error).toUpperCase();
  return (
    serialized.includes('QUOTA_ERROR') ||
    serialized.includes('QUOTA EXCEEDED') ||
    serialized.includes('RATE_LIMIT') ||
    serialized.includes('TOO_MANY_REQUESTS')
  );
}

export function extractDeezerFavoriteIdsFromResponse(json: unknown): string[] {
  if (!json || typeof json !== 'object') return [];
  const obj = json as { results?: unknown };
  const results = obj.results as { data?: unknown } | unknown[] | null | undefined;
  const rows = Array.isArray(results)
    ? results
    : results && typeof results === 'object' && Array.isArray(results.data)
      ? results.data
      : [];

  const ids: string[] = [];
  for (const row of rows) {
    if (typeof row === 'string' || typeof row === 'number') {
      const val = String(row).trim();
      if (val) ids.push(val);
    } else if (row && typeof row === 'object') {
      const rec = row as { SNG_ID?: unknown; sng_id?: unknown; id?: unknown; ID?: unknown };
      const rawId = rec.SNG_ID ?? rec.sng_id ?? rec.id ?? rec.ID;
      if (rawId !== undefined && rawId !== null) {
        const val = String(rawId).trim();
        if (val) ids.push(val);
      }
    }
  }
  return Array.from(new Set(ids));
}

export function mergeSetCookiesToHeader(
  setCookies: string[],
  arl: string,
  sessionId?: string | null
): string {
  const jar = new Map<string, string>();
  for (const rawCookie of setCookies) {
    const firstPart = rawCookie.split(';')[0]?.trim();
    if (!firstPart) continue;
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = firstPart.slice(0, eqIdx).trim();
    const val = firstPart.slice(eqIdx + 1).trim();
    if (name && val) {
      jar.set(name, val);
    }
  }
  if (sessionId && !jar.has('sid')) {
    jar.set('sid', sessionId);
  }
  jar.set('arl', arl);
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

const DEEZER_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function readResponseSetCookies(res: Response): string[] {
  const hdrs = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof hdrs.getSetCookie === 'function') {
    return hdrs.getSetCookie();
  }
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

export async function callDeezerGatewayWithFetch(
  method: string,
  apiToken: string,
  cookieHeader: string,
  payload: Record<string, unknown> = {},
  fetchImpl: typeof fetch = fetch
) {
  const res = await fetchImpl(
    `https://www.deezer.com/ajax/gw-light.php?method=${encodeURIComponent(method)}&input=3&api_version=1.0&api_token=${encodeURIComponent(apiToken)}`,
    {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        Origin: 'https://www.deezer.com',
        Referer: 'https://www.deezer.com/',
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': DEEZER_BROWSER_UA,
      },
      body: JSON.stringify(payload),
      cache: 'no-store',
    }
  );
  const setCookies = readResponseSetCookies(res);
  const json = await res.json().catch(() => null);
  return { res, setCookies, json };
}

export async function executeDeezerAddFavorite(
  deezerId: string,
  apiToken: string,
  cookieHeader: string,
  fetchImpl: typeof fetch = fetch
): Promise<{
  ok: boolean;
  alreadyExists: boolean;
  rateLimited: boolean;
  tokenInvalid: boolean;
  authError: boolean;
  errorMsg?: string;
}> {
  const attempts: Array<{ method: string; body: Record<string, unknown> }> = [
    { method: 'song.addFavorites', body: { IDS: [String(deezerId)] } },
    ...(/^\d+$/.test(String(deezerId))
      ? [{ method: 'song.addFavorites', body: { IDS: [Number(deezerId)] } }]
      : []),
    { method: 'favorite_song.add', body: { SNG_ID: String(deezerId) } },
  ];

  let lastJson: { error?: unknown; results?: unknown } | null = null;
  for (const attempt of attempts) {
    const call = await callDeezerGatewayWithFetch(
      attempt.method,
      apiToken,
      cookieHeader,
      attempt.body,
      fetchImpl
    );
    lastJson = call.json;

    if (call.res.status === 429 || isDeezerQuotaError(call.json)) {
      return {
        ok: false,
        alreadyExists: false,
        rateLimited: true,
        tokenInvalid: false,
        authError: false,
        errorMsg: hasDeezerGatewayError(call.json?.error)
          ? JSON.stringify(call.json?.error).slice(0, 140)
          : 'Лимит запросов Deezer (429)',
      };
    }

    if (isDeezerDataExistsError(call.json)) {
      return {
        ok: false,
        alreadyExists: true,
        rateLimited: false,
        tokenInvalid: false,
        authError: false,
      };
    }

    if (call.res.ok && isDeezerGatewaySuccess(call.json)) {
      return {
        ok: true,
        alreadyExists: false,
        rateLimited: false,
        tokenInvalid: false,
        authError: false,
      };
    }

    if (isDeezerAuthError(call.json)) {
      return {
        ok: false,
        alreadyExists: false,
        rateLimited: false,
        tokenInvalid: false,
        authError: true,
        errorMsg:
          'Сессия Deezer истекла (NEED_USER_AUTH_REQUIRED). Войдите в deezer.com и обновите сессию.',
      };
    }

    if (isDeezerCsrfError(call.json)) {
      return {
        ok: false,
        alreadyExists: false,
        rateLimited: false,
        tokenInvalid: true,
        authError: false,
        errorMsg: JSON.stringify(call.json?.error || 'VALID_TOKEN_REQUIRED'),
      };
    }
  }

  const finalErr = hasDeezerGatewayError(lastJson?.error)
    ? JSON.stringify(lastJson?.error).slice(0, 140)
    : `Deezer отклонил трек ID ${deezerId} (results=${String(lastJson?.results)})`;
  return {
    ok: false,
    alreadyExists: false,
    rateLimited: false,
    tokenInvalid: false,
    authError: false,
    errorMsg: finalErr,
  };
}

export async function executeDeezerRemoveFavorite(
  deezerIds: string[],
  lovedTracksId: string | null,
  apiToken: string,
  cookieHeader: string,
  fetchImpl: typeof fetch = fetch
): Promise<{
  ok: boolean;
  rateLimited: boolean;
  tokenInvalid: boolean;
  authError: boolean;
  errorMsg?: string;
}> {
  const cleanIds = deezerIds.map((id) => String(id).trim()).filter(Boolean);
  if (cleanIds.length === 0) {
    return { ok: true, rateLimited: false, tokenInvalid: false, authError: false };
  }

  const attempts: Array<{ method: string; body: Record<string, unknown> }> = [
    { method: 'song.removeFavorites', body: { IDS: cleanIds } },
    ...(cleanIds.every((id) => /^\d+$/.test(id))
      ? [{ method: 'song.removeFavorites', body: { IDS: cleanIds.map(Number) } }]
      : []),
    ...(cleanIds.length === 1
      ? [{ method: 'favorite_song.remove', body: { SNG_ID: cleanIds[0] } }]
      : []),
    ...(cleanIds.length === 1 && lovedTracksId
      ? [
          {
            method: 'playlist.removeSongs',
            body: { playlist_id: lovedTracksId, songs: [[cleanIds[0], 0]] },
          },
        ]
      : []),
  ];

  let lastJson: { error?: unknown; results?: unknown } | null = null;
  for (const attempt of attempts) {
    const call = await callDeezerGatewayWithFetch(
      attempt.method,
      apiToken,
      cookieHeader,
      attempt.body,
      fetchImpl
    );
    lastJson = call.json;

    if (call.res.status === 429 || isDeezerQuotaError(call.json)) {
      return { ok: false, rateLimited: true, tokenInvalid: false, authError: false };
    }
    if (isDeezerAuthError(call.json)) {
      return {
        ok: false,
        rateLimited: false,
        tokenInvalid: false,
        authError: true,
        errorMsg: 'Сессия Deezer истекла (NEED_USER_AUTH_REQUIRED).',
      };
    }
    if (isDeezerCsrfError(call.json)) {
      return {
        ok: false,
        rateLimited: false,
        tokenInvalid: true,
        authError: false,
        errorMsg: JSON.stringify(call.json?.error || 'VALID_TOKEN_REQUIRED'),
      };
    }
    if (call.res.ok && isDeezerGatewaySuccess(call.json)) {
      return { ok: true, rateLimited: false, tokenInvalid: false, authError: false };
    }
  }

  return {
    ok: false,
    rateLimited: false,
    tokenInvalid: false,
    authError: false,
    errorMsg: hasDeezerGatewayError(lastJson?.error)
      ? JSON.stringify(lastJson?.error).slice(0, 140)
      : `Deezer не удалил лайк (results=${String(lastJson?.results)})`,
  };
}

export function shouldAcceptSpotifyScriptSession(
  parsed: {
    accessToken?: string;
    isAnonymous?: boolean;
    accessTokenExpirationTimestampMs?: number;
  } | null,
  nowMs = Date.now()
): boolean {
  if (!parsed || typeof parsed.accessToken !== 'string' || parsed.accessToken.length <= 20) {
    return false;
  }
  if (parsed.isAnonymous) return false;
  if (
    typeof parsed.accessTokenExpirationTimestampMs === 'number' &&
    parsed.accessTokenExpirationTimestampMs <= nowMs + 30_000
  ) {
    return false;
  }
  return true;
}

export function isPlausibleSpotifyWebToken(token: string): boolean {
  const cleaned = token.trim();
  if (cleaned.length < 40 || cleaned.length > 2048) return false;
  if (/\s/.test(cleaned)) return false;
  return /^[A-Za-z0-9._~+/-]+=*$/.test(cleaned);
}

export async function fetchSpotifyWithFallback(
  url: string,
  init: RequestInit,
  token: string,
  clientToken?: string | null,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const baseHeaders: Record<string, string> = {
    ...(init.headers as Record<string, string> | undefined),
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  };
  delete baseHeaders['client-token'];

  const firstRes = await fetchImpl(url, {
    ...init,
    headers: baseHeaders,
    cache: 'no-store',
  });

  if (
    clientToken &&
    (firstRes.status === 400 || firstRes.status === 401 || firstRes.status === 403)
  ) {
    const withClientHeaders: Record<string, string> = {
      ...baseHeaders,
      'client-token': clientToken,
      'app-platform': 'WebPlayer',
      Origin: 'https://open.spotify.com',
      Referer: 'https://open.spotify.com/',
    };
    const secondRes = await fetchImpl(url, {
      ...init,
      headers: withClientHeaders,
      cache: 'no-store',
    });
    if (secondRes.ok || (firstRes.status === 400 && secondRes.status !== 400)) {
      return secondRes;
    }
  }

  return firstRes;
}

export function buildRetryAndContinueQueue(
  remainingRecords: TrackMatchRecord[],
  stoppedTrackId?: string | null
): TrackMatchRecord[] {
  if (!stoppedTrackId) return remainingRecords;
  const idx = remainingRecords.findIndex((r) => r.source.id === stoppedTrackId);
  if (idx <= 0) return remainingRecords;
  const stopped = remainingRecords[idx];
  return [stopped, ...remainingRecords.slice(0, idx), ...remainingRecords.slice(idx + 1)];
}

export function computeTransferRateLimitDelayMs(opts: {
  service: TargetService;
  retryAfterMs?: number | null;
  attempt: number;
}): number {
  const safeAttempt = Math.max(1, opts.attempt);
  if (opts.service === 'deezer') {
    const baseMs = Math.max(15000, Math.min(opts.retryAfterMs || 15000, 25000));
    return Math.min(30000, baseMs + (safeAttempt - 1) * 3000);
  }
  const baseMs = Math.max(6000, Math.min((opts.retryAfterMs || 4000) + 2000, 20000));
  return Math.min(25000, Math.round(baseMs * Math.pow(1.3, safeAttempt - 1)));
}

export function computeTransferHttpRetryDelayMs(opts: {
  service: TargetService;
  status: number;
  retryAfterHeader: string | null;
  attempt: number;
}): number {
  const headerSec = Number(opts.retryAfterHeader);
  const parsedHeaderMs = Number.isFinite(headerSec) && headerSec > 0 ? headerSec * 1000 : null;
  if (opts.service === 'deezer' && opts.status === 429) {
    return computeTransferRateLimitDelayMs({
      service: 'deezer',
      retryAfterMs: parsedHeaderMs ?? 15000,
      attempt: opts.attempt,
    });
  }
  const retrySec = Number(opts.retryAfterHeader) || (opts.status === 429 ? 4 : 2);
  return Math.min(20000, Math.max(3500, retrySec * 1000 + 2000));
}

export interface TransferBatchItemResult {
  trackId: string;
  status: TransferStatus;
  error?: string;
}

export interface TransferRunStatsSnapshot {
  done: number;
  total: number;
  transferred: number;
  reliked: number;
  skipped: number;
  errors: number;
}

export function reconcileTransferBatch(opts: {
  runStatuses: Map<string, TransferStatus>;
  itemResults: TransferBatchItemResult[];
  autoRetryErrorIds: Set<string>;
  total: number;
}): {
  completedIds: Set<string>;
  batchUpdates: Array<{ trackId: string; status: TransferStatus }>;
  newErrors: Record<string, string>;
  stats: TransferRunStatsSnapshot;
} {
  const completedIds = new Set<string>();
  const batchUpdates: Array<{ trackId: string; status: TransferStatus }> = [];
  const newErrors: Record<string, string> = {};

  for (const ir of opts.itemResults) {
    if (opts.autoRetryErrorIds.has(ir.trackId)) continue;
    completedIds.add(ir.trackId);
    opts.runStatuses.set(ir.trackId, ir.status);
    batchUpdates.push({ trackId: ir.trackId, status: ir.status });
    if (ir.status === 'error' && ir.error) {
      newErrors[ir.trackId] = ir.error;
    }
  }

  let transferred = 0;
  let reliked = 0;
  let skipped = 0;
  let errors = 0;
  for (const status of opts.runStatuses.values()) {
    if (status === 'transferred') transferred++;
    else if (status === 'reliked') reliked++;
    else if (status === 'skipped') skipped++;
    else if (status === 'error') errors++;
  }

  return {
    completedIds,
    batchUpdates,
    newErrors,
    stats: {
      done: transferred + reliked + skipped,
      total: opts.total,
      transferred,
      reliked,
      skipped,
      errors,
    },
  };
}
