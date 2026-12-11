import { NextRequest, NextResponse } from 'next/server';
import {
  callDeezerGatewayWithFetch,
  executeDeezerRemoveFavorite,
  extractBearerToken,
  extractDeezerArl,
  extractDeezerFavoriteIdsFromResponse,
  fetchSpotifyWithFallback,
  mergeSetCookiesToHeader,
  parseRetryAfterMs,
} from '@/lib/transfer-helpers';
import { TargetService } from '@/lib/types';

async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const service = body?.service as TargetService | undefined;
    const step = body?.step as 'list' | 'remove' | undefined;
    const rawToken = typeof body?.token === 'string' ? body.token.trim() : '';
    const clientToken = typeof body?.clientToken === 'string' ? body.clientToken.trim() : null;
    const userId = typeof body?.userId === 'string' ? body.userId.trim() : '';
    const countryCode = typeof body?.countryCode === 'string' ? body.countryCode.trim() : 'US';
    const trackIds: string[] = Array.isArray(body?.trackIds)
      ? body.trackIds.map(String).slice(0, 40)
      : [];

    if (!service || !rawToken || !step) {
      return NextResponse.json({ error: 'Некорректные параметры очистки лайков.' }, { status: 400 });
    }

    if (service === 'deezer') {
      const arl = extractDeezerArl(rawToken);
      if (!arl) {
        return NextResponse.json({ authError: 'Не распознан cookie arl Deezer.' });
      }
      const initCall = await callDeezerGatewayWithFetch('deezer.getUserData', '', `arl=${arl}`);
      const dzUser = initCall.json?.results?.USER;
      const dzUserId = Number(dzUser?.USER_ID || 0);
      const apiToken = String(initCall.json?.results?.checkForm || '');
      const sessionId = initCall.json?.results?.SESSION_ID
        ? String(initCall.json.results.SESSION_ID)
        : null;
      const lovedTracksId = dzUser?.LOVEDTRACKS_ID ? String(dzUser.LOVEDTRACKS_ID) : null;
      const cookieHeader = mergeSetCookiesToHeader(initCall.setCookies, arl, sessionId);

      if (!dzUserId || !apiToken) {
        return NextResponse.json({
          authError: 'Сессия Deezer (arl) истекла. Войдите в deezer.com и обновите сессию.',
        });
      }

      if (step === 'list') {
        const allIds = new Set<string>();

        const favIdsRes = await callDeezerGatewayWithFetch(
          'song.getFavoriteIds',
          apiToken,
          cookieHeader,
          { start: 0, nb: 10000 }
        );
        for (const id of extractDeezerFavoriteIdsFromResponse(favIdsRes.json)) {
          allIds.add(id);
        }

        if (allIds.size === 0) {
          const favListRes = await callDeezerGatewayWithFetch(
            'favorite_song.getList',
            apiToken,
            cookieHeader,
            { user_id: String(dzUserId), start: 0, nb: 3000 }
          );
          for (const id of extractDeezerFavoriteIdsFromResponse(favListRes.json)) {
            allIds.add(id);
          }
        }

        if (lovedTracksId) {
          let start = 0;
          const page = 1000;
          while (start < 10000) {
            const res = await callDeezerGatewayWithFetch(
              'playlist.getSongs',
              apiToken,
              cookieHeader,
              {
                playlist_id: lovedTracksId,
                nb: page,
                start,
              }
            );
            const batchIds = extractDeezerFavoriteIdsFromResponse(res.json);
            if (batchIds.length === 0) break;
            for (const id of batchIds) allIds.add(id);
            const rawLen = Array.isArray(res.json?.results?.data) ? res.json.results.data.length : 0;
            if (rawLen < page) break;
            start += page;
          }
        }
        return NextResponse.json({ trackIds: Array.from(allIds) });
      }

      // step === 'remove'
      if (trackIds.length === 0) {
        return NextResponse.json({ removed: 0, failedIds: [] });
      }

      const batchOutcome = await executeDeezerRemoveFavorite(
        trackIds,
        lovedTracksId,
        apiToken,
        cookieHeader
      );
      if (batchOutcome.rateLimited) {
        return NextResponse.json({
          removed: 0,
          failedIds: trackIds,
          rateLimited: true,
          retryAfterMs: 15000,
        });
      }
      if (batchOutcome.authError) {
        return NextResponse.json({
          removed: 0,
          failedIds: trackIds,
          authError: batchOutcome.errorMsg,
        });
      }
      if (batchOutcome.ok) {
        // Also best-effort clean lovedTracksId playlist if it still mirrors old entries
        if (lovedTracksId) {
          await callDeezerGatewayWithFetch('playlist.removeSongs', apiToken, cookieHeader, {
            playlist_id: lovedTracksId,
            songs: trackIds.map((id) => [String(id), 0]),
          }).catch(() => null);
        }
        return NextResponse.json({ removed: trackIds.length, failedIds: [] });
      }

      // Per-track fallback if bulk batch failed
      let removed = 0;
      const failedIds: string[] = [];
      for (const id of trackIds) {
        const singleOutcome = await executeDeezerRemoveFavorite(
          [id],
          lovedTracksId,
          apiToken,
          cookieHeader
        );
        if (singleOutcome.rateLimited) {
          return NextResponse.json({
            removed,
            failedIds,
            rateLimited: true,
            retryAfterMs: 15000,
          });
        }
        if (singleOutcome.ok) {
          removed++;
        } else {
          failedIds.push(id);
        }
        await sleep(110);
      }

      return NextResponse.json({ removed, failedIds });
    }

    if (service === 'spotify') {
      const token = extractBearerToken(rawToken) || rawToken;

      if (step === 'list') {
        const allIds: string[] = [];
        let nextUrl: string | null = 'https://api.spotify.com/v1/me/tracks?limit=50';
        while (nextUrl && allIds.length < 10000) {
          const res: Response = await fetchSpotifyWithFallback(
            nextUrl,
            { method: 'GET' },
            token,
            clientToken
          );
          if (res.status === 401 || res.status === 403) {
            return NextResponse.json({
              authError: `Сессия Spotify отклонена (${res.status}). Обновите вкладку open.spotify.com.`,
            });
          }
          if (res.status === 429) {
            return NextResponse.json({
              trackIds: allIds,
              rateLimited: true,
              retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after'), 4000),
            });
          }
          if (!res.ok) break;
          const json: { items?: Array<{ track?: { id?: string } }>; next?: string | null } =
            await res.json();
          for (const it of json.items || []) {
            if (it?.track?.id) allIds.push(String(it.track.id));
          }
          nextUrl = json.next || null;
        }
        return NextResponse.json({ trackIds: Array.from(new Set(allIds)) });
      }

      if (trackIds.length === 0) {
        return NextResponse.json({ removed: 0, failedIds: [] });
      }
      const uris = trackIds.map((id) => `spotify:track:${id}`).join(',');
      let delRes = await fetchSpotifyWithFallback(
        `https://api.spotify.com/v1/me/library?uris=${encodeURIComponent(uris)}`,
        { method: 'DELETE' },
        token,
        clientToken
      );
      if (delRes.status === 400 || delRes.status === 404) {
        delRes = await fetchSpotifyWithFallback(
          `https://api.spotify.com/v1/me/tracks?ids=${encodeURIComponent(trackIds.join(','))}`,
          { method: 'DELETE' },
          token,
          clientToken
        );
      }
      if (delRes.status === 401 || delRes.status === 403) {
        return NextResponse.json({
          authError: `Сессия Spotify отклонена (${delRes.status}). Обновите вкладку open.spotify.com.`,
        });
      }
      if (delRes.status === 429) {
        return NextResponse.json({
          removed: 0,
          failedIds: trackIds,
          rateLimited: true,
          retryAfterMs: parseRetryAfterMs(delRes.headers.get('retry-after'), 4500),
        });
      }
      return NextResponse.json({
        removed: delRes.ok ? trackIds.length : 0,
        failedIds: delRes.ok ? [] : trackIds,
      });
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

      if (step === 'list') {
        const favRes = await fetch(
          `https://api.tidal.com/v1/users/${encodeURIComponent(userId)}/favorites/ids?countryCode=${encodeURIComponent(countryCode)}`,
          { headers: baseHeaders, cache: 'no-store' }
        );
        if (favRes.status === 401 || favRes.status === 403) {
          return NextResponse.json({
            authError: 'Сессия Tidal истекла. Переподключите сессию.',
          });
        }
        const favJson = favRes.ok ? await favRes.json() : {};
        return NextResponse.json({ trackIds: (favJson?.TRACK || []).map(String) });
      }

      let removed = 0;
      const failedIds: string[] = [];
      for (const id of trackIds) {
        const delRes = await fetch(
          `https://api.tidal.com/v1/users/${encodeURIComponent(userId)}/favorites/tracks/${encodeURIComponent(id)}?countryCode=${encodeURIComponent(countryCode)}`,
          { method: 'DELETE', headers: baseHeaders, cache: 'no-store' }
        );
        if (delRes.status === 401 || delRes.status === 403) {
          return NextResponse.json({
            removed,
            failedIds,
            authError: 'Сессия Tidal истекла. Переподключите сессию.',
          });
        }
        if (delRes.status === 429) {
          return NextResponse.json({
            removed,
            failedIds,
            rateLimited: true,
            retryAfterMs: parseRetryAfterMs(delRes.headers.get('retry-after'), 4000),
          });
        }
        if (delRes.ok) removed++;
        else failedIds.push(id);
        await sleep(120);
      }
      return NextResponse.json({ removed, failedIds });
    }

    return NextResponse.json({ error: 'Очистка лайков не поддерживается для этого сервиса.' }, { status: 400 });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Ошибка очистки лайков';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
