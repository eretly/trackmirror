import { NextRequest, NextResponse } from 'next/server';
import { searchSpotifyCatalog } from '@/lib/spotify-search';
import {
  callDeezerGatewayWithFetch,
  executeDeezerAddFavorite,
  executeDeezerRemoveFavorite,
  extractBearerToken,
  extractDeezerArl,
  extractDeezerFavoriteIdsFromResponse,
  fetchSpotifyWithFallback,
  getOrInitDeezerSession,
  getSpotifyTokenHint,
  invalidateDeezerSessionCache,
  invalidateSpotifyTokenHint,
  mapWithConcurrency,
  parseRetryAfterMs,
} from '@/lib/transfer-helpers';
import { TargetService } from '@/lib/types';

interface TransferItemInput {
  trackId: string; // source Yandex ID
  targetId: string | null;
  artist: string;
  title: string;
  version: string | null;
  isrc: string | null;
  durationSec: number | null;
}

interface TransferItemResult {
  trackId: string;
  targetId?: string;
  status: 'transferred' | 'reliked' | 'skipped' | 'error';
  error?: string;
}

async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 6500
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal, cache: 'no-store' });
  } finally {
    clearTimeout(timer);
  }
}

async function findFallbackDeezerTrackIds(item: TransferItemInput): Promise<string[]> {
  const candidates: string[] = [];
  const pushUnique = (id: string) => {
    if (id && id !== item.targetId && !candidates.includes(id)) {
      candidates.push(id);
    }
  };

  if (item.isrc) {
    try {
      const isrcRes = await fetchWithTimeout(
        `https://api.deezer.com/track/isrc:${encodeURIComponent(item.isrc)}`,
        {},
        4000
      );
      if (isrcRes.ok) {
        const isrcJson = await isrcRes.json().catch(() => null);
        if (isrcJson?.id) pushUnique(String(isrcJson.id));
      }
    } catch {
      // ignore timeout
    }
  }

  const q = `${item.artist} ${item.title}${item.version ? ` ${item.version}` : ''}`.trim();
  if (q) {
    try {
      const sRes = await fetchWithTimeout(
        `https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=10`,
        {},
        4500
      );
      if (sRes.ok) {
        const sJson = await sRes.json().catch(() => null);
        const rows = (sJson?.data || []) as Array<{
          id?: number | string;
          duration?: number;
          readable?: boolean;
        }>;
        const sorted = [...rows].sort(
          (a, b) => Number(b.readable !== false) - Number(a.readable !== false)
        );
        for (const c of sorted) {
          if (!c?.id) continue;
          const durOk = !item.durationSec || Math.abs((c.duration || 0) - item.durationSec) <= 4;
          if (durOk) pushUnique(String(c.id));
        }
      }
    } catch {
      // ignore timeout
    }
  }

  return candidates.slice(0, 3);
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const service = body?.service as TargetService | undefined;
    const rawToken = typeof body?.token === 'string' ? body.token.trim() : '';
    const clientToken = typeof body?.clientToken === 'string' ? body.clientToken.trim() : null;
    const userId = typeof body?.userId === 'string' ? body.userId.trim() : '';
    const countryCode = typeof body?.countryCode === 'string' ? body.countryCode.trim() : 'US';
    const relikeExisting = Boolean(body?.relikeExisting);
    const strictOrder = Boolean(body?.strictOrder);
    const knownFavoriteIds: string[] | null = Array.isArray(body?.knownFavoriteIds)
      ? body.knownFavoriteIds.map(String)
      : null;
    const rawItems: TransferItemInput[] = Array.isArray(body?.items) ? body.items : [];
    const maxItems = service === 'deezer' ? 20 : 25;
    const items = rawItems.slice(0, maxItems);

    if (!service || !rawToken || items.length === 0) {
      return NextResponse.json({ error: 'Некорректные параметры переноса.' }, { status: 400 });
    }

    if (service === 'spotify') {
      const token = extractBearerToken(rawToken) || rawToken;
      const hint = getSpotifyTokenHint(token);

      const callSpotifyMedia = async (
        method: 'GET' | 'PUT' | 'DELETE',
        libraryUrl: string,
        tracksUrl: string
      ): Promise<Response> => {
        const fetchOpts = {
          preferClientToken: hint.preferClientToken,
          timeoutMs: 6500,
          onClientTokenNeeded: () => {
            hint.preferClientToken = true;
            hint.updatedAt = Date.now();
          },
        };
        const firstMode = hint.endpointMode === 'tracks' ? 'tracks' : 'library';
        const firstUrl = firstMode === 'tracks' ? tracksUrl : libraryUrl;
        const secondUrl = firstMode === 'tracks' ? libraryUrl : tracksUrl;

        let res = await fetchSpotifyWithFallback(firstUrl, { method }, token, clientToken, fetch, fetchOpts);
        if (res.status === 400 || res.status === 404) {
          res = await fetchSpotifyWithFallback(secondUrl, { method }, token, clientToken, fetch, fetchOpts);
          if (res.ok) {
            hint.endpointMode = firstMode === 'tracks' ? 'library' : 'tracks';
            hint.updatedAt = Date.now();
          }
        } else if (res.ok && !hint.endpointMode) {
          hint.endpointMode = firstMode;
          hint.updatedAt = Date.now();
        }
        return res;
      };

      // Resolve any missing targetIds concurrently using Pathfinder-first catalog search
      let resolveAuthError = false;
      let resolveRateLimitMs = 0;

      const resolvedIds = await mapWithConcurrency(
        items,
        4,
        async (item): Promise<{ item: TransferItemInput; spotifyId: string | null }> => {
          if (item.targetId) return { item, spotifyId: item.targetId };
          if (resolveAuthError || resolveRateLimitMs > 0) return { item, spotifyId: null };

          const textQuery = `${item.artist} ${item.title}${item.version ? ` ${item.version}` : ''}`.trim();
          const queries = [textQuery, ...(item.isrc ? [`isrc:${item.isrc}`] : [])].filter(Boolean);

          for (const q of queries) {
            const searchRes = await searchSpotifyCatalog(q, token, { clientToken });
            if (searchRes.authExpired) {
              resolveAuthError = true;
              return { item, spotifyId: null };
            }
            if (searchRes.rateLimited) {
              resolveRateLimitMs = Math.max(resolveRateLimitMs, searchRes.retryAfterMs || 4000);
              return { item, spotifyId: null };
            }
            const match = searchRes.items.find((c) => {
              const isrcOk = item.isrc && c.isrc === item.isrc;
              const durOk =
                !item.durationSec ||
                Math.abs(Math.round((c.durationMs || 0) / 1000) - item.durationSec) <= 3;
              return isrcOk || durOk;
            });
            if (match?.platformLinks.spotifyId) {
              return { item, spotifyId: match.platformLinks.spotifyId };
            }
          }
          return { item, spotifyId: null };
        }
      );

      if (resolveAuthError) {
        invalidateSpotifyTokenHint(token);
        return NextResponse.json({
          results: [],
          authError:
            'Сессия Spotify истекла (401). Обновите вкладку open.spotify.com и переподключите сессию.',
        });
      }
      if (resolveRateLimitMs > 0) {
        return NextResponse.json({
          results: [],
          rateLimited: true,
          retryAfterMs: resolveRateLimitMs,
        });
      }

      const validIds = Array.from(
        new Set(resolvedIds.map((r) => r.spotifyId).filter((id): id is string => Boolean(id)))
      );

      const alreadyLikedSet = new Set<string>();
      if (validIds.length > 0) {
        const uris = validIds.map((id) => `spotify:track:${id}`).join(',');
        const containsRes = await callSpotifyMedia(
          'GET',
          `https://api.spotify.com/v1/me/library/contains?uris=${encodeURIComponent(uris)}`,
          `https://api.spotify.com/v1/me/tracks/contains?ids=${encodeURIComponent(validIds.join(','))}`
        );
        if (containsRes.status === 401) {
          invalidateSpotifyTokenHint(token);
          return NextResponse.json({
            results: [],
            authError:
              'Сессия Spotify истекла (401). Обновите вкладку open.spotify.com и переподключите сессию.',
          });
        }
        if (containsRes.status === 429) {
          return NextResponse.json({
            results: [],
            rateLimited: true,
            retryAfterMs: parseRetryAfterMs(containsRes.headers.get('retry-after'), 4000),
          });
        }
        if (containsRes.ok) {
          const flags: boolean[] = await containsRes.json();
          validIds.forEach((id, idx) => {
            if (flags[idx]) alreadyLikedSet.add(id);
          });
        }
      }

      // Fast bulk mode when strictOrder is off: batch DELETE + batch PUT in 1-2 HTTP requests total
      if (!strictOrder) {
        const fastResults: TransferItemResult[] = [];
        const relikeEntries: Array<{ item: TransferItemInput; spotifyId: string; alreadyLiked: boolean }> = [];
        const addEntries: Array<{ item: TransferItemInput; spotifyId: string; alreadyLiked: boolean }> = [];

        for (const { item, spotifyId } of resolvedIds) {
          if (!spotifyId) {
            fastResults.push({ trackId: item.trackId, status: 'error', error: 'Трек не найден в Spotify' });
            continue;
          }
          const alreadyLiked = alreadyLikedSet.has(spotifyId);
          if (alreadyLiked && !relikeExisting) {
            fastResults.push({ trackId: item.trackId, targetId: spotifyId, status: 'skipped' });
            continue;
          }
          if (alreadyLiked && relikeExisting) {
            relikeEntries.push({ item, spotifyId, alreadyLiked: true });
          }
          addEntries.push({ item, spotifyId, alreadyLiked });
        }

        if (relikeEntries.length > 0) {
          const delIds = Array.from(new Set(relikeEntries.map((e) => e.spotifyId)));
          const delUris = delIds.map((id) => `spotify:track:${id}`).join(',');
          const delRes = await callSpotifyMedia(
            'DELETE',
            `https://api.spotify.com/v1/me/library?uris=${encodeURIComponent(delUris)}`,
            `https://api.spotify.com/v1/me/tracks?ids=${encodeURIComponent(delIds.join(','))}`
          );
          if (delRes.status === 401 || delRes.status === 403) {
            invalidateSpotifyTokenHint(token);
            return NextResponse.json({
              results: fastResults,
              authError:
                delRes.status === 401
                  ? 'Сессия Spotify истекла (401). Обновите вкладку open.spotify.com и передайте свежий токен.'
                  : 'Spotify отклонил изменение медиатеки (403). Обновите страницу open.spotify.com (F5) и переподключите сессию.',
            });
          }
          if (delRes.status === 429) {
            return NextResponse.json({
              results: fastResults,
              rateLimited: true,
              retryAfterMs: parseRetryAfterMs(delRes.headers.get('retry-after'), 4000),
            });
          }
        }

        if (addEntries.length > 0) {
          const addIds = addEntries.map((e) => e.spotifyId);
          const addUris = addIds.map((id) => `spotify:track:${id}`).join(',');
          const bulkPutRes = await callSpotifyMedia(
            'PUT',
            `https://api.spotify.com/v1/me/library?uris=${encodeURIComponent(addUris)}`,
            `https://api.spotify.com/v1/me/tracks?ids=${encodeURIComponent(addIds.join(','))}`
          );

          if (bulkPutRes.status === 401 || bulkPutRes.status === 403) {
            invalidateSpotifyTokenHint(token);
            return NextResponse.json({
              results: fastResults,
              authError:
                bulkPutRes.status === 401
                  ? 'Сессия Spotify истекла (401). Обновите вкладку open.spotify.com и передайте свежий токен.'
                  : 'Spotify отклонил изменение медиатеки (403). Обновите страницу open.spotify.com (F5) и переподключите сессию.',
            });
          }
          if (bulkPutRes.status === 429) {
            return NextResponse.json({
              results: fastResults,
              rateLimited: true,
              retryAfterMs: parseRetryAfterMs(bulkPutRes.headers.get('retry-after'), 4500),
            });
          }

          if (bulkPutRes.ok) {
            for (const entry of addEntries) {
              fastResults.push({
                trackId: entry.item.trackId,
                targetId: entry.spotifyId,
                status: entry.alreadyLiked ? 'reliked' : 'transferred',
              });
            }
          } else {
            // Fallback per-track in parallel if 1 bad ID caused bulk PUT to fail
            let singleAuthStatus = 0;
            let singleRateLimitMs = 0;
            const singleOutcomes = await mapWithConcurrency(addEntries, 4, async (entry) => {
              if (singleAuthStatus || singleRateLimitMs > 0) return null;
              const uri = `spotify:track:${entry.spotifyId}`;
              const putRes = await callSpotifyMedia(
                'PUT',
                `https://api.spotify.com/v1/me/library?uris=${encodeURIComponent(uri)}`,
                `https://api.spotify.com/v1/me/tracks?ids=${encodeURIComponent(entry.spotifyId)}`
              );
              if (putRes.status === 401 || putRes.status === 403) {
                singleAuthStatus = putRes.status;
                return null;
              }
              if (putRes.status === 429) {
                singleRateLimitMs = Math.max(
                  singleRateLimitMs,
                  parseRetryAfterMs(putRes.headers.get('retry-after'), 4500)
                );
                return null;
              }
              if (putRes.ok) {
                return {
                  trackId: entry.item.trackId,
                  targetId: entry.spotifyId,
                  status: entry.alreadyLiked ? ('reliked' as const) : ('transferred' as const),
                };
              }
              return {
                trackId: entry.item.trackId,
                targetId: entry.spotifyId,
                status: 'error' as const,
                error: `Spotify вернул код ${putRes.status}`,
              };
            });

            for (const o of singleOutcomes) {
              if (o) fastResults.push(o);
            }
            if (singleAuthStatus) {
              invalidateSpotifyTokenHint(token);
              return NextResponse.json({
                results: fastResults,
                authError:
                  singleAuthStatus === 401
                    ? 'Сессия Spotify истекла (401). Обновите вкладку open.spotify.com и передайте свежий токен.'
                    : 'Spotify отклонил изменение медиатеки (403). Обновите страницу open.spotify.com (F5) и переподключите сессию.',
              });
            }
            if (singleRateLimitMs > 0) {
              return NextResponse.json({
                results: fastResults,
                rateLimited: true,
                retryAfterMs: singleRateLimitMs,
              });
            }
          }
        }

        return NextResponse.json({ results: fastResults });
      }

      // Strict order path: exact sequential timestamps without artificial sleeps (1 HTTP call per track)
      const results: TransferItemResult[] = [];
      for (const { item, spotifyId } of resolvedIds) {
        if (!spotifyId) {
          const errMsg = 'Трек не найден в Spotify';
          results.push({ trackId: item.trackId, status: 'error', error: errMsg });
          return NextResponse.json({
            results,
            stoppedOnError: { trackId: item.trackId, error: errMsg },
          });
        }

        const alreadyLiked = alreadyLikedSet.has(spotifyId);
        if (alreadyLiked && !relikeExisting) {
          results.push({ trackId: item.trackId, targetId: spotifyId, status: 'skipped' });
          continue;
        }

        const trackUri = `spotify:track:${spotifyId}`;

        if (alreadyLiked && relikeExisting) {
          const delRes = await callSpotifyMedia(
            'DELETE',
            `https://api.spotify.com/v1/me/library?uris=${encodeURIComponent(trackUri)}`,
            `https://api.spotify.com/v1/me/tracks?ids=${encodeURIComponent(spotifyId)}`
          );
          if (delRes.status === 401 || delRes.status === 403) {
            invalidateSpotifyTokenHint(token);
            return NextResponse.json({
              results,
              authError:
                delRes.status === 401
                  ? 'Сессия Spotify истекла (401). Обновите вкладку open.spotify.com и передайте свежий токен.'
                  : 'Spotify отклонил изменение медиатеки (403). Обновите страницу open.spotify.com (F5) и переподключите сессию.',
            });
          }
          if (delRes.status === 429) {
            return NextResponse.json({
              results,
              rateLimited: true,
              retryAfterMs: parseRetryAfterMs(delRes.headers.get('retry-after'), 4000),
            });
          }
        }

        const putRes = await callSpotifyMedia(
          'PUT',
          `https://api.spotify.com/v1/me/library?uris=${encodeURIComponent(trackUri)}`,
          `https://api.spotify.com/v1/me/tracks?ids=${encodeURIComponent(spotifyId)}`
        );

        if (putRes.status === 401) {
          invalidateSpotifyTokenHint(token);
          return NextResponse.json({
            results,
            authError:
              'Сессия Spotify истекла (401). Обновите вкладку open.spotify.com и передайте свежий токен.',
          });
        }
        if (putRes.status === 403) {
          invalidateSpotifyTokenHint(token);
          return NextResponse.json({
            results,
            authError:
              'Spotify отклонил изменение медиатеки (403). Обновите страницу open.spotify.com (F5) и переподключите сессию.',
          });
        }
        if (putRes.status === 429) {
          return NextResponse.json({
            results,
            rateLimited: true,
            retryAfterMs: parseRetryAfterMs(putRes.headers.get('retry-after'), 4500),
          });
        }

        if (putRes.ok) {
          results.push({
            trackId: item.trackId,
            targetId: spotifyId,
            status: alreadyLiked ? 'reliked' : 'transferred',
          });
        } else {
          const errMsg = `Spotify вернул код ${putRes.status}`;
          results.push({
            trackId: item.trackId,
            targetId: spotifyId,
            status: 'error',
            error: errMsg,
          });
          return NextResponse.json({
            results,
            stoppedOnError: { trackId: item.trackId, error: errMsg },
          });
        }
      }

      return NextResponse.json({ results });
    }

    if (service === 'tidal') {
      const token = extractBearerToken(rawToken) || rawToken;
      if (!userId) {
        return NextResponse.json({ error: 'Отсутствует userId Tidal.' }, { status: 400 });
      }
      const baseHeaders: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      };
      if (clientToken) baseHeaders['x-tidal-token'] = clientToken;

      let loadedFavorites: string[] | undefined;
      const existingSet = new Set<string>(knownFavoriteIds || []);

      if (!knownFavoriteIds) {
        const favRes = await fetchWithTimeout(
          `https://api.tidal.com/v1/users/${encodeURIComponent(userId)}/favorites/ids?countryCode=${encodeURIComponent(countryCode)}`,
          { headers: baseHeaders }
        );
        if (favRes.status === 401 || favRes.status === 403) {
          return NextResponse.json({
            results: [],
            authError:
              'Сессия Tidal истекла (401/403). Обновите вкладку listen.tidal.com и переподключите сессию.',
          });
        }
        const favJson = favRes.ok ? await favRes.json() : {};
        loadedFavorites = (favJson?.TRACK || []).map(String);
        for (const fid of loadedFavorites || []) existingSet.add(fid);
      }

      let tidalResolveAuthError = false;
      let tidalResolveRateLimitMs = 0;
      const resolvedTidal = await mapWithConcurrency(
        items,
        3,
        async (item): Promise<{ item: TransferItemInput; tidalId: string | null }> => {
          if (item.targetId) return { item, tidalId: item.targetId };
          if (tidalResolveAuthError || tidalResolveRateLimitMs > 0) return { item, tidalId: null };

          const q = `${item.artist} ${item.title}${item.version ? ` ${item.version}` : ''}`.trim();
          const sRes = await fetchWithTimeout(
            `https://api.tidal.com/v1/search/tracks?query=${encodeURIComponent(q)}&limit=8&countryCode=${encodeURIComponent(countryCode)}`,
            { headers: baseHeaders }
          );
          if (sRes.status === 401 || sRes.status === 403) {
            tidalResolveAuthError = true;
            return { item, tidalId: null };
          }
          if (sRes.status === 429) {
            tidalResolveRateLimitMs = Math.max(
              tidalResolveRateLimitMs,
              parseRetryAfterMs(sRes.headers.get('retry-after'), 4000)
            );
            return { item, tidalId: null };
          }
          if (sRes.ok) {
            const sJson = await sRes.json();
            const match = (sJson?.items || []).find((c: { duration?: number; isrc?: string }) => {
              const isrcOk = item.isrc && c.isrc === item.isrc;
              const durOk =
                !item.durationSec || Math.abs((c.duration || 0) - item.durationSec) <= 3;
              return isrcOk || durOk;
            });
            if (match?.id) return { item, tidalId: String(match.id) };
          }
          return { item, tidalId: null };
        }
      );

      if (tidalResolveAuthError) {
        return NextResponse.json({
          results: [],
          knownFavoriteIds: loadedFavorites,
          authError:
            'Сессия Tidal истекла (401/403). Обновите вкладку listen.tidal.com и переподключите сессию.',
        });
      }
      if (tidalResolveRateLimitMs > 0) {
        return NextResponse.json({
          results: [],
          knownFavoriteIds: loadedFavorites,
          rateLimited: true,
          retryAfterMs: tidalResolveRateLimitMs,
        });
      }

      if (!strictOrder) {
        const fastResults: TransferItemResult[] = [];
        const relikeEntries: Array<{ item: TransferItemInput; tidalId: string; alreadyLiked: boolean }> = [];
        const addEntries: Array<{ item: TransferItemInput; tidalId: string; alreadyLiked: boolean }> = [];

        for (const { item, tidalId } of resolvedTidal) {
          if (!tidalId) {
            fastResults.push({ trackId: item.trackId, status: 'error', error: 'Трек не найден в Tidal' });
            continue;
          }
          const alreadyLiked = existingSet.has(tidalId);
          if (alreadyLiked && !relikeExisting) {
            fastResults.push({ trackId: item.trackId, targetId: tidalId, status: 'skipped' });
            continue;
          }
          if (alreadyLiked && relikeExisting) {
            relikeEntries.push({ item, tidalId, alreadyLiked: true });
          }
          addEntries.push({ item, tidalId, alreadyLiked });
        }

        if (relikeEntries.length > 0) {
          let delAuth = false;
          let delRateLimit = 0;
          await mapWithConcurrency(relikeEntries, 4, async (entry) => {
            if (delAuth || delRateLimit > 0) return;
            const delRes = await fetchWithTimeout(
              `https://api.tidal.com/v1/users/${encodeURIComponent(userId)}/favorites/tracks/${encodeURIComponent(entry.tidalId)}?countryCode=${encodeURIComponent(countryCode)}`,
              { method: 'DELETE', headers: baseHeaders }
            );
            if (delRes.status === 401 || delRes.status === 403) delAuth = true;
            else if (delRes.status === 429) {
              delRateLimit = Math.max(
                delRateLimit,
                parseRetryAfterMs(delRes.headers.get('retry-after'), 4000)
              );
            }
          });
          if (delAuth) {
            return NextResponse.json({
              results: fastResults,
              knownFavoriteIds: loadedFavorites,
              authError:
                'Сессия Tidal истекла или отклонена. Переподключите сессию из вкладки Tidal.',
            });
          }
          if (delRateLimit > 0) {
            return NextResponse.json({
              results: fastResults,
              knownFavoriteIds: loadedFavorites,
              rateLimited: true,
              retryAfterMs: delRateLimit,
            });
          }
        }

        if (addEntries.length > 0) {
          const allAddIds = addEntries.map((e) => e.tidalId).join(',');
          const bulkAddRes = await fetchWithTimeout(
            `https://api.tidal.com/v1/users/${encodeURIComponent(userId)}/favorites/tracks?countryCode=${encodeURIComponent(countryCode)}`,
            {
              method: 'POST',
              headers: {
                ...baseHeaders,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
              body: `trackIds=${encodeURIComponent(allAddIds)}`,
            }
          );

          if (bulkAddRes.status === 401 || bulkAddRes.status === 403) {
            return NextResponse.json({
              results: fastResults,
              knownFavoriteIds: loadedFavorites,
              authError:
                'Сессия Tidal истекла или отклонена. Переподключите сессию из вкладки Tidal.',
            });
          }
          if (bulkAddRes.status === 429) {
            return NextResponse.json({
              results: fastResults,
              knownFavoriteIds: loadedFavorites,
              rateLimited: true,
              retryAfterMs: parseRetryAfterMs(bulkAddRes.headers.get('retry-after'), 4500),
            });
          }

          if (bulkAddRes.ok) {
            for (const e of addEntries) {
              existingSet.add(e.tidalId);
              fastResults.push({
                trackId: e.item.trackId,
                targetId: e.tidalId,
                status: e.alreadyLiked ? 'reliked' : 'transferred',
              });
            }
          } else {
            let addAuth = false;
            let addRateLimit = 0;
            const singleOutcomes = await mapWithConcurrency(addEntries, 3, async (e) => {
              if (addAuth || addRateLimit > 0) return null;
              const addRes = await fetchWithTimeout(
                `https://api.tidal.com/v1/users/${encodeURIComponent(userId)}/favorites/tracks?countryCode=${encodeURIComponent(countryCode)}`,
                {
                  method: 'POST',
                  headers: {
                    ...baseHeaders,
                    'Content-Type': 'application/x-www-form-urlencoded',
                  },
                  body: `trackIds=${encodeURIComponent(e.tidalId)}`,
                }
              );
              if (addRes.status === 401 || addRes.status === 403) {
                addAuth = true;
                return null;
              }
              if (addRes.status === 429) {
                addRateLimit = Math.max(
                  addRateLimit,
                  parseRetryAfterMs(addRes.headers.get('retry-after'), 4500)
                );
                return null;
              }
              if (addRes.ok) {
                existingSet.add(e.tidalId);
                return {
                  trackId: e.item.trackId,
                  targetId: e.tidalId,
                  status: e.alreadyLiked ? ('reliked' as const) : ('transferred' as const),
                };
              }
              return {
                trackId: e.item.trackId,
                targetId: e.tidalId,
                status: 'error' as const,
                error: `Tidal вернул код ${addRes.status}`,
              };
            });
            for (const o of singleOutcomes) {
              if (o) fastResults.push(o);
            }
            if (addAuth) {
              return NextResponse.json({
                results: fastResults,
                knownFavoriteIds: loadedFavorites,
                authError:
                  'Сессия Tidal истекла или отклонена. Переподключите сессию из вкладки Tidal.',
              });
            }
            if (addRateLimit > 0) {
              return NextResponse.json({
                results: fastResults,
                knownFavoriteIds: loadedFavorites,
                rateLimited: true,
                retryAfterMs: addRateLimit,
              });
            }
          }
        }

        return NextResponse.json({ results: fastResults, knownFavoriteIds: loadedFavorites });
      }

      const results: TransferItemResult[] = [];
      for (const { item, tidalId } of resolvedTidal) {
        if (!tidalId) {
          const errMsg = 'Трек не найден в Tidal';
          results.push({ trackId: item.trackId, status: 'error', error: errMsg });
          return NextResponse.json({
            results,
            knownFavoriteIds: loadedFavorites,
            stoppedOnError: { trackId: item.trackId, error: errMsg },
          });
        }

        const alreadyLiked = existingSet.has(tidalId);
        if (alreadyLiked && !relikeExisting) {
          results.push({ trackId: item.trackId, targetId: tidalId, status: 'skipped' });
          continue;
        }

        if (alreadyLiked && relikeExisting) {
          const delRes = await fetchWithTimeout(
            `https://api.tidal.com/v1/users/${encodeURIComponent(userId)}/favorites/tracks/${encodeURIComponent(tidalId)}?countryCode=${encodeURIComponent(countryCode)}`,
            { method: 'DELETE', headers: baseHeaders }
          );
          if (delRes.status === 429) {
            return NextResponse.json({
              results,
              knownFavoriteIds: loadedFavorites,
              rateLimited: true,
              retryAfterMs: parseRetryAfterMs(delRes.headers.get('retry-after'), 4000),
            });
          }
          await sleep(35);
        }

        const addRes = await fetchWithTimeout(
          `https://api.tidal.com/v1/users/${encodeURIComponent(userId)}/favorites/tracks?countryCode=${encodeURIComponent(countryCode)}`,
          {
            method: 'POST',
            headers: {
              ...baseHeaders,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: `trackIds=${encodeURIComponent(tidalId)}`,
          }
        );

        if (addRes.status === 401 || addRes.status === 403) {
          return NextResponse.json({
            results,
            knownFavoriteIds: loadedFavorites,
            authError:
              'Сессия Tidal истекла или отклонена. Переподключите сессию из вкладки Tidal.',
          });
        }
        if (addRes.status === 429) {
          return NextResponse.json({
            results,
            knownFavoriteIds: loadedFavorites,
            rateLimited: true,
            retryAfterMs: parseRetryAfterMs(addRes.headers.get('retry-after'), 4500),
          });
        }

        if (addRes.ok) {
          existingSet.add(tidalId);
          results.push({
            trackId: item.trackId,
            targetId: tidalId,
            status: alreadyLiked ? 'reliked' : 'transferred',
          });
        } else {
          const errMsg = `Tidal вернул код ${addRes.status}`;
          results.push({
            trackId: item.trackId,
            targetId: tidalId,
            status: 'error',
            error: errMsg,
          });
          return NextResponse.json({
            results,
            knownFavoriteIds: loadedFavorites,
            stoppedOnError: { trackId: item.trackId, error: errMsg },
          });
        }

        await sleep(45);
      }

      return NextResponse.json({ results, knownFavoriteIds: loadedFavorites });
    }

    if (service === 'deezer') {
      const arl = extractDeezerArl(rawToken);
      if (!arl) {
        return NextResponse.json({
          results: [],
          authError: 'Не распознан cookie arl Deezer. Переподключите сессию Deezer.',
        });
      }

      const initialSess = await getOrInitDeezerSession(arl);
      if (!initialSess.ok) {
        if ('error' in initialSess) {
          return NextResponse.json({ error: initialSess.error }, { status: initialSess.status });
        }
        return NextResponse.json({ results: [], authError: initialSess.authError });
      }
      let sess = initialSess.session;

      let loadedFavorites: string[] | undefined;
      const existingSet = new Set<string>(knownFavoriteIds || []);

      if (!knownFavoriteIds) {
        let favIds: string[] = [];

        const favIdsRes = await callDeezerGatewayWithFetch(
          'song.getFavoriteIds',
          sess.apiToken,
          sess.cookieHeader,
          { start: 0, nb: 10000 }
        );
        favIds = extractDeezerFavoriteIdsFromResponse(favIdsRes.json);

        if (favIds.length === 0) {
          const favListRes = await callDeezerGatewayWithFetch(
            'favorite_song.getList',
            sess.apiToken,
            sess.cookieHeader,
            { user_id: String(sess.dzUserId), start: 0, nb: 3000 }
          );
          favIds = extractDeezerFavoriteIdsFromResponse(favListRes.json);
        }

        if (favIds.length === 0 && sess.lovedTracksId) {
          const lovedRes = await callDeezerGatewayWithFetch(
            'playlist.getSongs',
            sess.apiToken,
            sess.cookieHeader,
            {
              playlist_id: sess.lovedTracksId,
              nb: 3000,
              start: 0,
            }
          );
          favIds = extractDeezerFavoriteIdsFromResponse(lovedRes.json);
        }

        if (favIds.length === 0) {
          const pubRes = await fetchWithTimeout(
            `https://api.deezer.com/user/${encodeURIComponent(String(sess.dzUserId))}/tracks?limit=1000`
          );
          if (pubRes.ok) {
            const pubJson = await pubRes.json().catch(() => null);
            for (const row of pubJson?.data || []) {
              if (row?.id) favIds.push(String(row.id));
            }
          }
        }
        loadedFavorites = favIds;
        for (const fid of favIds) existingSet.add(fid);
      }

      const resolvedDeezer = await mapWithConcurrency(
        items,
        4,
        async (item): Promise<{ item: TransferItemInput; deezerId: string | null }> => {
          if (item.targetId) return { item, deezerId: item.targetId };
          const fallbackIds = await findFallbackDeezerTrackIds(item);
          return { item, deezerId: fallbackIds[0] || null };
        }
      );

      // Process a single Deezer track (used sequentially under strictOrder or with concurrency 2 under fast mode)
      const processOneDeezerTrack = async (
        item: TransferItemInput,
        initialDeezerId: string,
        alreadyLiked: boolean
      ): Promise<{
        result?: TransferItemResult;
        authError?: string;
        rateLimited?: boolean;
      }> => {
        let deezerId = initialDeezerId;

        if (alreadyLiked && relikeExisting && strictOrder) {
          let rmOutcome = await executeDeezerRemoveFavorite(
            [deezerId],
            sess.lovedTracksId,
            sess.apiToken,
            sess.cookieHeader
          );
          if (rmOutcome.tokenInvalid) {
            const refreshed = await getOrInitDeezerSession(arl, true);
            if (refreshed.ok) {
              sess = refreshed.session;
              rmOutcome = await executeDeezerRemoveFavorite(
                [deezerId],
                sess.lovedTracksId,
                sess.apiToken,
                sess.cookieHeader
              );
            }
          }
          if (rmOutcome.authError) {
            invalidateDeezerSessionCache(arl);
            return { authError: rmOutcome.errorMsg };
          }
          if (rmOutcome.rateLimited) {
            return { rateLimited: true };
          }
          await sleep(80);
        }

        let outcome = await executeDeezerAddFavorite(deezerId, sess.apiToken, sess.cookieHeader);

        if (outcome.authError) {
          invalidateDeezerSessionCache(arl);
          return { authError: outcome.errorMsg };
        }

        if (outcome.tokenInvalid) {
          const refreshed = await getOrInitDeezerSession(arl, true);
          if (refreshed.ok) {
            sess = refreshed.session;
            outcome = await executeDeezerAddFavorite(deezerId, sess.apiToken, sess.cookieHeader);
          }
        }

        if (outcome.rateLimited) {
          return { rateLimited: true };
        }

        let treatedAsAlreadyLiked = false;
        if (outcome.alreadyExists) {
          if (relikeExisting) {
            let rmOutcome2 = await executeDeezerRemoveFavorite(
              [deezerId],
              sess.lovedTracksId,
              sess.apiToken,
              sess.cookieHeader
            );
            if (rmOutcome2.tokenInvalid) {
              const refreshed = await getOrInitDeezerSession(arl, true);
              if (refreshed.ok) {
                sess = refreshed.session;
                rmOutcome2 = await executeDeezerRemoveFavorite(
                  [deezerId],
                  sess.lovedTracksId,
                  sess.apiToken,
                  sess.cookieHeader
                );
              }
            }
            if (rmOutcome2.authError) {
              invalidateDeezerSessionCache(arl);
              return { authError: rmOutcome2.errorMsg };
            }
            if (rmOutcome2.rateLimited) {
              return { rateLimited: true };
            }
            await sleep(80);
            outcome = await executeDeezerAddFavorite(deezerId, sess.apiToken, sess.cookieHeader);
            if (outcome.rateLimited) {
              return { rateLimited: true };
            }
            if (outcome.alreadyExists) {
              treatedAsAlreadyLiked = true;
            }
          } else {
            treatedAsAlreadyLiked = true;
          }
        }

        if (treatedAsAlreadyLiked) {
          existingSet.add(deezerId);
          return {
            result: { trackId: item.trackId, targetId: deezerId, status: 'skipped' },
          };
        }

        if (outcome.authError) {
          invalidateDeezerSessionCache(arl);
          return { authError: outcome.errorMsg };
        }

        if (!outcome.ok && !outcome.rateLimited && !outcome.alreadyExists) {
          await sleep(250);
          outcome = await executeDeezerAddFavorite(deezerId, sess.apiToken, sess.cookieHeader);
          if (outcome.rateLimited) {
            return { rateLimited: true };
          }
        }

        if (!outcome.ok && !outcome.rateLimited && !outcome.alreadyExists) {
          const altIds = await findFallbackDeezerTrackIds({ ...item, targetId: deezerId });
          for (const altId of altIds) {
            if (!altId || altId === deezerId) continue;
            const altOutcome = await executeDeezerAddFavorite(
              altId,
              sess.apiToken,
              sess.cookieHeader
            );
            if (altOutcome.rateLimited) {
              return { rateLimited: true };
            }
            if (altOutcome.ok) {
              deezerId = altId;
              outcome = altOutcome;
              break;
            }
            if (altOutcome.alreadyExists) {
              deezerId = altId;
              outcome = { ...altOutcome, ok: true };
              break;
            }
          }
        }

        if (outcome.ok) {
          existingSet.add(deezerId);
          return {
            result: {
              trackId: item.trackId,
              targetId: deezerId,
              status: alreadyLiked ? 'reliked' : 'transferred',
            },
          };
        }

        return {
          result: {
            trackId: item.trackId,
            targetId: deezerId,
            status: 'error',
            error: outcome.errorMsg || `Deezer отклонил трек ID ${deezerId}`,
          },
        };
      };

      if (!strictOrder) {
        const fastResults: TransferItemResult[] = [];
        const relikeIds: string[] = [];
        const todoEntries: Array<{ item: TransferItemInput; deezerId: string; alreadyLiked: boolean }> = [];

        for (const { item, deezerId } of resolvedDeezer) {
          if (!deezerId) {
            fastResults.push({ trackId: item.trackId, status: 'error', error: 'Трек не найден в Deezer' });
            continue;
          }
          const alreadyLiked = existingSet.has(deezerId);
          if (alreadyLiked && !relikeExisting) {
            fastResults.push({ trackId: item.trackId, targetId: deezerId, status: 'skipped' });
            continue;
          }
          if (alreadyLiked && relikeExisting) {
            relikeIds.push(deezerId);
          }
          todoEntries.push({ item, deezerId, alreadyLiked });
        }

        if (relikeIds.length > 0) {
          let rmBatch = await executeDeezerRemoveFavorite(
            relikeIds,
            sess.lovedTracksId,
            sess.apiToken,
            sess.cookieHeader
          );
          if (rmBatch.tokenInvalid) {
            const refreshed = await getOrInitDeezerSession(arl, true);
            if (refreshed.ok) {
              sess = refreshed.session;
              rmBatch = await executeDeezerRemoveFavorite(
                relikeIds,
                sess.lovedTracksId,
                sess.apiToken,
                sess.cookieHeader
              );
            }
          }
          if (rmBatch.authError) {
            invalidateDeezerSessionCache(arl);
            return NextResponse.json({
              results: fastResults,
              knownFavoriteIds: loadedFavorites,
              authError: rmBatch.errorMsg,
            });
          }
          if (rmBatch.rateLimited) {
            return NextResponse.json({
              results: fastResults,
              knownFavoriteIds: loadedFavorites,
              rateLimited: true,
              retryAfterMs: 15000,
            });
          }
        }

        let workerAuthError: string | undefined;
        let workerRateLimited = false;
        const outcomes = await mapWithConcurrency(todoEntries, 2, async (entry) => {
          if (workerAuthError || workerRateLimited) return null;
          const res = await processOneDeezerTrack(entry.item, entry.deezerId, entry.alreadyLiked);
          if (res.authError) {
            workerAuthError = res.authError;
            return null;
          }
          if (res.rateLimited) {
            workerRateLimited = true;
            return null;
          }
          await sleep(80);
          return res.result || null;
        });

        for (const o of outcomes) {
          if (o) fastResults.push(o);
        }
        if (workerAuthError) {
          return NextResponse.json({
            results: fastResults,
            knownFavoriteIds: loadedFavorites,
            authError: workerAuthError,
          });
        }
        if (workerRateLimited) {
          return NextResponse.json({
            results: fastResults,
            knownFavoriteIds: loadedFavorites,
            rateLimited: true,
            retryAfterMs: 15000,
          });
        }
        return NextResponse.json({ results: fastResults, knownFavoriteIds: loadedFavorites });
      }

      const results: TransferItemResult[] = [];
      for (const { item, deezerId } of resolvedDeezer) {
        if (!deezerId) {
          const errMsg = 'Трек не найден в Deezer';
          results.push({ trackId: item.trackId, status: 'error', error: errMsg });
          return NextResponse.json({
            results,
            knownFavoriteIds: loadedFavorites,
            stoppedOnError: { trackId: item.trackId, error: errMsg },
          });
        }

        const alreadyLiked = existingSet.has(deezerId);
        if (alreadyLiked && !relikeExisting) {
          results.push({ trackId: item.trackId, targetId: deezerId, status: 'skipped' });
          continue;
        }

        const stepRes = await processOneDeezerTrack(item, deezerId, alreadyLiked);
        if (stepRes.authError) {
          return NextResponse.json({
            results,
            knownFavoriteIds: loadedFavorites,
            authError: stepRes.authError,
          });
        }
        if (stepRes.rateLimited) {
          return NextResponse.json({
            results,
            knownFavoriteIds: loadedFavorites,
            rateLimited: true,
            retryAfterMs: 15000,
          });
        }
        if (stepRes.result) {
          results.push(stepRes.result);
          if (stepRes.result.status === 'error') {
            return NextResponse.json({
              results,
              knownFavoriteIds: loadedFavorites,
              stoppedOnError: {
                trackId: item.trackId,
                error: stepRes.result.error || `Deezer отклонил трек ID ${deezerId}`,
              },
            });
          }
          if (stepRes.result.status === 'skipped') {
            continue;
          }
        }

        await sleep(110);
      }

      return NextResponse.json({ results, knownFavoriteIds: loadedFavorites });
    }

    return NextResponse.json(
      { error: 'Прямой перенос в понравившееся поддерживается для Spotify, Tidal и Deezer.' },
      { status: 400 }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Ошибка переноса треков';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
