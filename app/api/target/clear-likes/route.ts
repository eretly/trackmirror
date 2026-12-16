import { NextRequest, NextResponse } from 'next/server';
import {
  callDeezerGatewayWithFetch,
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
      const sessRes = await getOrInitDeezerSession(arl);
      if (!sessRes.ok) {
        if ('error' in sessRes) {
          return NextResponse.json({ error: sessRes.error }, { status: sessRes.status });
        }
        return NextResponse.json({ authError: sessRes.authError });
      }
      let { dzUserId, apiToken, lovedTracksId, cookieHeader } = sessRes.session;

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

      if (trackIds.length === 0) {
        return NextResponse.json({ removed: 0, failedIds: [] });
      }

      let batchOutcome = await executeDeezerRemoveFavorite(
        trackIds,
        lovedTracksId,
        apiToken,
        cookieHeader
      );
      if (batchOutcome.tokenInvalid) {
        const refreshed = await getOrInitDeezerSession(arl, true);
        if (refreshed.ok) {
          ({ dzUserId, apiToken, lovedTracksId, cookieHeader } = refreshed.session);
          batchOutcome = await executeDeezerRemoveFavorite(
            trackIds,
            lovedTracksId,
            apiToken,
            cookieHeader
          );
        }
      }
      if (batchOutcome.rateLimited) {
        return NextResponse.json({
          removed: 0,
          failedIds: trackIds,
          rateLimited: true,
          retryAfterMs: 15000,
        });
      }
      if (batchOutcome.authError) {
        invalidateDeezerSessionCache(arl);
        return NextResponse.json({
          removed: 0,
          failedIds: trackIds,
          authError: batchOutcome.errorMsg,
        });
      }
      if (batchOutcome.ok) {
        if (lovedTracksId) {
          await callDeezerGatewayWithFetch('playlist.removeSongs', apiToken, cookieHeader, {
            playlist_id: lovedTracksId,
            songs: trackIds.map((id) => [String(id), 0]),
          }).catch(() => null);
        }
        return NextResponse.json({ removed: trackIds.length, failedIds: [] });
      }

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
        await sleep(50);
      }

      return NextResponse.json({ removed, failedIds });
    }

    if (service === 'spotify') {
      const token = extractBearerToken(rawToken) || rawToken;
      const hint = getSpotifyTokenHint(token);
      const fetchOpts = {
        preferClientToken: hint.preferClientToken,
        timeoutMs: 6500,
        onClientTokenNeeded: () => {
          hint.preferClientToken = true;
          hint.updatedAt = Date.now();
        },
      };

      if (step === 'list') {
        const allIds: string[] = [];
        let nextUrl: string | null = 'https://api.spotify.com/v1/me/tracks?limit=50';
        while (nextUrl && allIds.length < 10000) {
          const res: Response = await fetchSpotifyWithFallback(
            nextUrl,
            { method: 'GET' },
            token,
            clientToken,
            fetch,
            fetchOpts
          );
          if (res.status === 401 || res.status === 403) {
            invalidateSpotifyTokenHint(token);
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
      const libraryDelUrl = `https://api.spotify.com/v1/me/library?uris=${encodeURIComponent(uris)}`;
      const tracksDelUrl = `https://api.spotify.com/v1/me/tracks?ids=${encodeURIComponent(trackIds.join(','))}`;

      const firstMode = hint.endpointMode === 'tracks' ? 'tracks' : 'library';
      let delRes = await fetchSpotifyWithFallback(
        firstMode === 'tracks' ? tracksDelUrl : libraryDelUrl,
        { method: 'DELETE' },
        token,
        clientToken,
        fetch,
        fetchOpts
      );
      if (delRes.status === 400 || delRes.status === 404) {
        delRes = await fetchSpotifyWithFallback(
          firstMode === 'tracks' ? libraryDelUrl : tracksDelUrl,
          { method: 'DELETE' },
          token,
          clientToken,
          fetch,
          fetchOpts
        );
        if (delRes.ok) {
          hint.endpointMode = firstMode === 'tracks' ? 'library' : 'tracks';
          hint.updatedAt = Date.now();
        }
      } else if (delRes.ok && !hint.endpointMode) {
        hint.endpointMode = firstMode;
        hint.updatedAt = Date.now();
      }
      if (delRes.status === 401 || delRes.status === 403) {
        invalidateSpotifyTokenHint(token);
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
      let authExpired = false;
      let rateLimitMs = 0;

      await mapWithConcurrency(trackIds, 4, async (id) => {
        if (authExpired || rateLimitMs > 0) {
          failedIds.push(id);
          return;
        }
        const delRes = await fetch(
          `https://api.tidal.com/v1/users/${encodeURIComponent(userId)}/favorites/tracks/${encodeURIComponent(id)}?countryCode=${encodeURIComponent(countryCode)}`,
          { method: 'DELETE', headers: baseHeaders, cache: 'no-store' }
        );
        if (delRes.status === 401 || delRes.status === 403) {
          authExpired = true;
          failedIds.push(id);
          return;
        }
        if (delRes.status === 429) {
          rateLimitMs = Math.max(
            rateLimitMs,
            parseRetryAfterMs(delRes.headers.get('retry-after'), 4000)
          );
          failedIds.push(id);
          return;
        }
        if (delRes.ok) removed++;
        else failedIds.push(id);
      });

      if (authExpired) {
        return NextResponse.json({
          removed,
          failedIds,
          authError: 'Сессия Tidal истекла. Переподключите сессию.',
        });
      }
      if (rateLimitMs > 0) {
        return NextResponse.json({
          removed,
          failedIds,
          rateLimited: true,
          retryAfterMs: rateLimitMs,
        });
      }
      return NextResponse.json({ removed, failedIds });
    }

    return NextResponse.json({ error: 'Очистка лайков не поддерживается для этого сервиса.' }, { status: 400 });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Ошибка очистки лайков';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
