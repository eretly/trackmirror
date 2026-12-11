import { NextRequest, NextResponse } from 'next/server';
import {
  callDeezerGatewayWithFetch,
  executeDeezerAddFavorite,
  executeDeezerRemoveFavorite,
  extractBearerToken,
  extractDeezerArl,
  extractDeezerFavoriteIdsFromResponse,
  fetchSpotifyWithFallback,
  mergeSetCookiesToHeader,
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

async function findFallbackDeezerTrackIds(item: TransferItemInput): Promise<string[]> {
  const candidates: string[] = [];
  const pushUnique = (id: string) => {
    if (id && id !== item.targetId && !candidates.includes(id)) {
      candidates.push(id);
    }
  };

  if (item.isrc) {
    const isrcRes = await fetch(
      `https://api.deezer.com/track/isrc:${encodeURIComponent(item.isrc)}`,
      { cache: 'no-store' }
    );
    if (isrcRes.ok) {
      const isrcJson = await isrcRes.json().catch(() => null);
      if (isrcJson?.id) pushUnique(String(isrcJson.id));
    }
  }

  const q = `${item.artist} ${item.title}${item.version ? ` ${item.version}` : ''}`.trim();
  if (q) {
    const sRes = await fetch(
      `https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=10`,
      { cache: 'no-store' }
    );
    if (sRes.ok) {
      const sJson = await sRes.json().catch(() => null);
      const rows = (sJson?.data || []) as Array<{
        id?: number | string;
        duration?: number;
        readable?: boolean;
      }>;
      const sorted = [...rows].sort((a, b) => Number(b.readable !== false) - Number(a.readable !== false));
      for (const c of sorted) {
        if (!c?.id) continue;
        const durOk = !item.durationSec || Math.abs((c.duration || 0) - item.durationSec) <= 4;
        if (durOk) pushUnique(String(c.id));
      }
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
    const items: TransferItemInput[] = Array.isArray(body?.items) ? body.items.slice(0, 10) : [];

    if (!service || !rawToken || items.length === 0) {
      return NextResponse.json({ error: 'Некорректные параметры переноса.' }, { status: 400 });
    }

    if (service === 'spotify') {
      const token = extractBearerToken(rawToken) || rawToken;

      const resolvedIds: Array<{ item: TransferItemInput; spotifyId: string | null }> = [];
      for (const item of items) {
        let spId = item.targetId;
        if (!spId) {
          const queries = [
            ...(item.isrc ? [`isrc:${item.isrc}`] : []),
            `${item.artist} ${item.title}${item.version ? ` ${item.version}` : ''}`.trim(),
          ];

          for (const q of queries) {
            const sRes = await fetchSpotifyWithFallback(
              `https://api.spotify.com/v1/search?q=${encodeURIComponent(q)}&type=track&limit=6`,
              { method: 'GET' },
              token,
              clientToken
            );
            if (sRes.status === 401) {
              return NextResponse.json({
                results: [],
                authError:
                  'Сессия Spotify истекла (401). Обновите вкладку open.spotify.com и переподключите сессию.',
              });
            }
            if (sRes.status === 429) {
              return NextResponse.json({
                results: [],
                rateLimited: true,
                retryAfterMs: parseRetryAfterMs(sRes.headers.get('retry-after'), 4000),
              });
            }
            if (sRes.ok) {
              const sJson = await sRes.json();
              const cands = sJson?.tracks?.items || [];
              const match = cands.find(
                (c: { duration_ms?: number; external_ids?: { isrc?: string } }) => {
                  const isrcOk = item.isrc && c.external_ids?.isrc === item.isrc;
                  const durOk =
                    !item.durationSec ||
                    Math.abs(Math.round((c.duration_ms || 0) / 1000) - item.durationSec) <= 3;
                  return isrcOk || durOk;
                }
              );
              if (match?.id) {
                spId = String(match.id);
                break;
              }
            }
          }
        }
        resolvedIds.push({ item, spotifyId: spId });
      }

      const validIds = resolvedIds
        .map((r) => r.spotifyId)
        .filter((id): id is string => Boolean(id));

      const alreadyLikedSet = new Set<string>();
      if (validIds.length > 0) {
        const uris = validIds.map((id) => `spotify:track:${id}`).join(',');
        let containsRes = await fetchSpotifyWithFallback(
          `https://api.spotify.com/v1/me/library/contains?uris=${encodeURIComponent(uris)}`,
          { method: 'GET' },
          token,
          clientToken
        );
        if (containsRes.status === 400 || containsRes.status === 404) {
          containsRes = await fetchSpotifyWithFallback(
            `https://api.spotify.com/v1/me/tracks/contains?ids=${encodeURIComponent(validIds.join(','))}`,
            { method: 'GET' },
            token,
            clientToken
          );
        }
        if (containsRes.ok) {
          const flags: boolean[] = await containsRes.json();
          validIds.forEach((id, idx) => {
            if (flags[idx]) alreadyLikedSet.add(id);
          });
        }
      }

      const results: TransferItemResult[] = [];
      for (const { item, spotifyId } of resolvedIds) {
        if (!spotifyId) {
          const errMsg = 'Трек не найден в Spotify';
          results.push({ trackId: item.trackId, status: 'error', error: errMsg });
          if (strictOrder) {
            return NextResponse.json({
              results,
              stoppedOnError: { trackId: item.trackId, error: errMsg },
            });
          }
          continue;
        }

        const alreadyLiked = alreadyLikedSet.has(spotifyId);
        if (alreadyLiked && !relikeExisting) {
          results.push({ trackId: item.trackId, targetId: spotifyId, status: 'skipped' });
          continue;
        }

        const trackUri = `spotify:track:${spotifyId}`;

        if (alreadyLiked && relikeExisting) {
          let delRes = await fetchSpotifyWithFallback(
            `https://api.spotify.com/v1/me/library?uris=${encodeURIComponent(trackUri)}`,
            { method: 'DELETE' },
            token,
            clientToken
          );
          if (delRes.status === 400 || delRes.status === 404) {
            delRes = await fetchSpotifyWithFallback(
              `https://api.spotify.com/v1/me/tracks?ids=${encodeURIComponent(spotifyId)}`,
              { method: 'DELETE' },
              token,
              clientToken
            );
          }
          if (delRes.status === 429) {
            return NextResponse.json({
              results,
              rateLimited: true,
              retryAfterMs: parseRetryAfterMs(delRes.headers.get('retry-after'), 4000),
            });
          }
          await sleep(160);
        }

        let putRes = await fetchSpotifyWithFallback(
          `https://api.spotify.com/v1/me/library?uris=${encodeURIComponent(trackUri)}`,
          { method: 'PUT' },
          token,
          clientToken
        );
        if (putRes.status === 400 || putRes.status === 404) {
          putRes = await fetchSpotifyWithFallback(
            `https://api.spotify.com/v1/me/tracks?ids=${encodeURIComponent(spotifyId)}`,
            { method: 'PUT' },
            token,
            clientToken
          );
        }

        if (putRes.status === 401) {
          return NextResponse.json({
            results,
            authError:
              'Сессия Spotify истекла (401). Обновите вкладку open.spotify.com и передайте свежий токен.',
          });
        }
        if (putRes.status === 403) {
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
          if (strictOrder) {
            return NextResponse.json({
              results,
              stoppedOnError: { trackId: item.trackId, error: errMsg },
            });
          }
        }
        await sleep(180);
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
        const favRes = await fetch(
          `https://api.tidal.com/v1/users/${encodeURIComponent(userId)}/favorites/ids?countryCode=${encodeURIComponent(countryCode)}`,
          { headers: baseHeaders, cache: 'no-store' }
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

      const results: TransferItemResult[] = [];
      for (const item of items) {
        let tidalId = item.targetId;
        if (!tidalId) {
          const q = `${item.artist} ${item.title}${item.version ? ` ${item.version}` : ''}`.trim();
          const sRes = await fetch(
            `https://api.tidal.com/v1/search/tracks?query=${encodeURIComponent(q)}&limit=8&countryCode=${encodeURIComponent(countryCode)}`,
            { headers: baseHeaders, cache: 'no-store' }
          );
          if (sRes.status === 401 || sRes.status === 403) {
            return NextResponse.json({
              results,
              knownFavoriteIds: loadedFavorites,
              authError:
                'Сессия Tidal истекла (401/403). Обновите вкладку listen.tidal.com и переподключите сессию.',
            });
          }
          if (sRes.status === 429) {
            return NextResponse.json({
              results,
              knownFavoriteIds: loadedFavorites,
              rateLimited: true,
              retryAfterMs: parseRetryAfterMs(sRes.headers.get('retry-after'), 4000),
            });
          }
          if (sRes.ok) {
            const sJson = await sRes.json();
            const match = (sJson?.items || []).find(
              (c: { duration?: number; isrc?: string }) => {
                const isrcOk = item.isrc && c.isrc === item.isrc;
                const durOk =
                  !item.durationSec || Math.abs((c.duration || 0) - item.durationSec) <= 3;
                return isrcOk || durOk;
              }
            );
            if (match?.id) tidalId = String(match.id);
          }
        }

        if (!tidalId) {
          const errMsg = 'Трек не найден в Tidal';
          results.push({ trackId: item.trackId, status: 'error', error: errMsg });
          if (strictOrder) {
            return NextResponse.json({
              results,
              knownFavoriteIds: loadedFavorites,
              stoppedOnError: { trackId: item.trackId, error: errMsg },
            });
          }
          continue;
        }

        const alreadyLiked = existingSet.has(tidalId);
        if (alreadyLiked && !relikeExisting) {
          results.push({ trackId: item.trackId, targetId: tidalId, status: 'skipped' });
          continue;
        }

        if (alreadyLiked && relikeExisting) {
          const delRes = await fetch(
            `https://api.tidal.com/v1/users/${encodeURIComponent(userId)}/favorites/tracks/${encodeURIComponent(tidalId)}?countryCode=${encodeURIComponent(countryCode)}`,
            { method: 'DELETE', headers: baseHeaders, cache: 'no-store' }
          );
          if (delRes.status === 429) {
            return NextResponse.json({
              results,
              knownFavoriteIds: loadedFavorites,
              rateLimited: true,
              retryAfterMs: parseRetryAfterMs(delRes.headers.get('retry-after'), 4000),
            });
          }
          await sleep(160);
        }

        const addRes = await fetch(
          `https://api.tidal.com/v1/users/${encodeURIComponent(userId)}/favorites/tracks?countryCode=${encodeURIComponent(countryCode)}`,
          {
            method: 'POST',
            headers: {
              ...baseHeaders,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: `trackIds=${encodeURIComponent(tidalId)}`,
            cache: 'no-store',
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
          if (strictOrder) {
            return NextResponse.json({
              results,
              knownFavoriteIds: loadedFavorites,
              stoppedOnError: { trackId: item.trackId, error: errMsg },
            });
          }
        }

        await sleep(200);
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

      type DeezerInitResult =
        | { ok: true; dzUserId: number; apiToken: string; lovedTracksId: string | null; cookieHeader: string }
        | { ok: false; error: string; status: 502 }
        | { ok: false; authError: string };

      const initSession = async (): Promise<DeezerInitResult> => {
        const initCall = await callDeezerGatewayWithFetch('deezer.getUserData', '', `arl=${arl}`);
        if (!initCall.res.ok) {
          return {
            ok: false,
            error: `Deezer временно недоступен (${initCall.res.status}).`,
            status: 502,
          };
        }
        const dzUser = initCall.json?.results?.USER;
        const dzUserId = Number(dzUser?.USER_ID || 0);
        const apiToken = String(initCall.json?.results?.checkForm || '');
        const sessionId = initCall.json?.results?.SESSION_ID
          ? String(initCall.json.results.SESSION_ID)
          : null;
        const lovedTracksId = dzUser?.LOVEDTRACKS_ID ? String(dzUser.LOVEDTRACKS_ID) : null;
        const cookieHeader = mergeSetCookiesToHeader(initCall.setCookies, arl, sessionId);
        if (!dzUserId || !apiToken) {
          return {
            ok: false,
            authError:
              'Сессия Deezer (arl) недействительна или истекла. Войдите в deezer.com и обновите сессию.',
          };
        }
        return { ok: true, dzUserId, apiToken, lovedTracksId, cookieHeader };
      };

      const initialSess = await initSession();
      if (!initialSess.ok) {
        if ('error' in initialSess) {
          return NextResponse.json({ error: initialSess.error }, { status: initialSess.status });
        }
        return NextResponse.json({ results: [], authError: initialSess.authError });
      }
      let sess = initialSess;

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
          const pubRes = await fetch(
            `https://api.deezer.com/user/${encodeURIComponent(String(sess.dzUserId))}/tracks?limit=1000`,
            { cache: 'no-store' }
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

      const results: TransferItemResult[] = [];
      for (const item of items) {
        const fallbackIds = !item.targetId ? await findFallbackDeezerTrackIds(item) : [];
        let deezerId = item.targetId || fallbackIds[0] || null;

        if (!deezerId) {
          const errMsg = 'Трек не найден в Deezer';
          results.push({ trackId: item.trackId, status: 'error', error: errMsg });
          if (strictOrder) {
            return NextResponse.json({
              results,
              knownFavoriteIds: loadedFavorites,
              stoppedOnError: { trackId: item.trackId, error: errMsg },
            });
          }
          continue;
        }

        const alreadyLiked = existingSet.has(deezerId);
        if (alreadyLiked && !relikeExisting) {
          results.push({ trackId: item.trackId, targetId: deezerId, status: 'skipped' });
          continue;
        }

        if (alreadyLiked && relikeExisting) {
          let rmOutcome = await executeDeezerRemoveFavorite(
            [deezerId],
            sess.lovedTracksId,
            sess.apiToken,
            sess.cookieHeader
          );
          if (rmOutcome.tokenInvalid) {
            const refreshed = await initSession();
            if ('dzUserId' in refreshed) {
              sess = refreshed;
              rmOutcome = await executeDeezerRemoveFavorite(
                [deezerId],
                sess.lovedTracksId,
                sess.apiToken,
                sess.cookieHeader
              );
            }
          }
          if (rmOutcome.authError) {
            return NextResponse.json({
              results,
              knownFavoriteIds: loadedFavorites,
              authError: rmOutcome.errorMsg,
            });
          }
          if (rmOutcome.rateLimited) {
            return NextResponse.json({
              results,
              knownFavoriteIds: loadedFavorites,
              rateLimited: true,
              retryAfterMs: 15000,
            });
          }
          await sleep(220);
        }

        let outcome = await executeDeezerAddFavorite(deezerId, sess.apiToken, sess.cookieHeader);

        if (outcome.authError) {
          return NextResponse.json({
            results,
            knownFavoriteIds: loadedFavorites,
            authError: outcome.errorMsg,
          });
        }

        if (outcome.tokenInvalid) {
          const refreshed = await initSession();
          if ('dzUserId' in refreshed) {
            sess = refreshed;
            outcome = await executeDeezerAddFavorite(deezerId, sess.apiToken, sess.cookieHeader);
          }
        }

        if (outcome.rateLimited) {
          return NextResponse.json({
            results,
            knownFavoriteIds: loadedFavorites,
            rateLimited: true,
            retryAfterMs: 15000,
          });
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
              const refreshed = await initSession();
              if ('dzUserId' in refreshed) {
                sess = refreshed;
                rmOutcome2 = await executeDeezerRemoveFavorite(
                  [deezerId],
                  sess.lovedTracksId,
                  sess.apiToken,
                  sess.cookieHeader
                );
              }
            }
            if (rmOutcome2.authError) {
              return NextResponse.json({
                results,
                knownFavoriteIds: loadedFavorites,
                authError: rmOutcome2.errorMsg,
              });
            }
            if (rmOutcome2.rateLimited) {
              return NextResponse.json({
                results,
                knownFavoriteIds: loadedFavorites,
                rateLimited: true,
                retryAfterMs: 15000,
              });
            }
            await sleep(220);
            outcome = await executeDeezerAddFavorite(deezerId, sess.apiToken, sess.cookieHeader);
            if (outcome.rateLimited) {
              return NextResponse.json({
                results,
                knownFavoriteIds: loadedFavorites,
                rateLimited: true,
                retryAfterMs: 15000,
              });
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
          results.push({ trackId: item.trackId, targetId: deezerId, status: 'skipped' });
          await sleep(180);
          continue;
        }

        if (outcome.authError) {
          return NextResponse.json({
            results,
            knownFavoriteIds: loadedFavorites,
            authError: outcome.errorMsg,
          });
        }

        // Quick retry once on transient Deezer failure, then try alternate playable release IDs
        if (!outcome.ok && !outcome.rateLimited && !outcome.alreadyExists) {
          await sleep(500);
          outcome = await executeDeezerAddFavorite(deezerId, sess.apiToken, sess.cookieHeader);
          if (outcome.rateLimited) {
            return NextResponse.json({
              results,
              knownFavoriteIds: loadedFavorites,
              rateLimited: true,
              retryAfterMs: 15000,
            });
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
              return NextResponse.json({
                results,
                knownFavoriteIds: loadedFavorites,
                rateLimited: true,
                retryAfterMs: 15000,
              });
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
          results.push({
            trackId: item.trackId,
            targetId: deezerId,
            status: alreadyLiked ? 'reliked' : 'transferred',
          });
        } else {
          const errMsg = outcome.errorMsg || `Deezer отклонил трек ID ${deezerId}`;
          results.push({
            trackId: item.trackId,
            targetId: deezerId,
            status: 'error',
            error: errMsg,
          });
          if (strictOrder) {
            return NextResponse.json({
              results,
              knownFavoriteIds: loadedFavorites,
              stoppedOnError: { trackId: item.trackId, error: errMsg },
            });
          }
        }

        await sleep(320);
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
