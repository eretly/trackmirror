import { NextRequest, NextResponse } from 'next/server';
import {
  extractBearerToken,
  extractDeezerArl,
  fetchSpotifyWithFallback,
  isPlausibleSpotifyWebToken,
  parseRetryAfterMs,
} from '@/lib/transfer-helpers';
import { TargetService } from '@/lib/types';

interface CachedSpotifySession {
  userId: string;
  countryCode: string;
  displayName: string;
  expiresAt: number;
}

const spotifySessionCache = new Map<string, CachedSpotifySession>();

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const service = body?.service as TargetService | undefined;
    const rawToken = typeof body?.token === 'string' ? body.token : '';
    const clientToken = typeof body?.clientToken === 'string' ? body.clientToken.trim() : null;
    const trustedExtension = Boolean(body?.trustedExtension);
    const hintDisplayName =
      typeof body?.displayName === 'string' && body.displayName.trim()
        ? body.displayName.trim()
        : null;

    if (!service || !rawToken.trim()) {
      return NextResponse.json(
        { error: 'Не передан корректный токен веб-сессии целевого сервиса.' },
        { status: 400 }
      );
    }

    if (service === 'spotify') {
      const token = extractBearerToken(rawToken);
      if (!token || token.length < 16) {
        return NextResponse.json(
          { error: 'Не передан корректный Bearer-токен Spotify.' },
          { status: 400 }
        );
      }

      const cached = spotifySessionCache.get(token);
      if (cached && cached.expiresAt > Date.now()) {
        return NextResponse.json({
          service: 'spotify',
          userId: cached.userId,
          countryCode: cached.countryCode,
          displayName: hintDisplayName || cached.displayName,
        });
      }

      let meRes = await fetchSpotifyWithFallback(
        'https://api.spotify.com/v1/me',
        { method: 'GET' },
        token,
        clientToken
      );

      if (meRes.status === 429 && !(trustedExtension && isPlausibleSpotifyWebToken(token))) {
        const retryWait = parseRetryAfterMs(meRes.headers.get('retry-after'), 1200);
        if (retryWait <= 2500) {
          await new Promise((r) => setTimeout(r, retryWait));
          meRes = await fetchSpotifyWithFallback(
            'https://api.spotify.com/v1/me',
            { method: 'GET' },
            token,
            clientToken
          );
        }
      }

      if (meRes.ok) {
        const me = await meRes.json();
        const resultPayload: CachedSpotifySession = {
          userId: String(me.id || 'spotify-web'),
          countryCode: String(me.country || 'US'),
          displayName: String(me.display_name || me.id || hintDisplayName || 'Spotify Пользователь'),
          expiresAt: Date.now() + 10 * 60 * 1000,
        };
        spotifySessionCache.set(token, resultPayload);
        return NextResponse.json({
          service: 'spotify',
          userId: resultPayload.userId,
          countryCode: resultPayload.countryCode,
          displayName: resultPayload.displayName,
        });
      }

      // Some Spotify web-player tokens lack /v1/me scope or reject /v1/me with 400/403;
      // verify against authenticated library endpoints directly.
      if (meRes.status === 403 || meRes.status === 400) {
        const tracksProbe = await fetchSpotifyWithFallback(
          'https://api.spotify.com/v1/me/tracks?limit=1',
          { method: 'GET' },
          token,
          clientToken
        );
        if (tracksProbe.ok) {
          const resultPayload: CachedSpotifySession = {
            userId: 'spotify-web',
            countryCode: 'US',
            displayName: hintDisplayName || 'Spotify Web',
            expiresAt: Date.now() + 10 * 60 * 1000,
          };
          spotifySessionCache.set(token, resultPayload);
          return NextResponse.json({
            service: 'spotify',
            userId: resultPayload.userId,
            countryCode: resultPayload.countryCode,
            displayName: resultPayload.displayName,
          });
        }

        const libraryProbe = await fetchSpotifyWithFallback(
          'https://api.spotify.com/v1/me/library/contains?uris=spotify%3Atrack%3A4cOdK2wGLETKBW3PvgPWqT',
          { method: 'GET' },
          token,
          clientToken
        );
        if (libraryProbe.ok) {
          const resultPayload: CachedSpotifySession = {
            userId: 'spotify-web',
            countryCode: 'US',
            displayName: hintDisplayName || 'Spotify Web',
            expiresAt: Date.now() + 10 * 60 * 1000,
          };
          spotifySessionCache.set(token, resultPayload);
          return NextResponse.json({
            service: 'spotify',
            userId: resultPayload.userId,
            countryCode: resultPayload.countryCode,
            displayName: resultPayload.displayName,
          });
        }
      }

      // If Spotify /v1/me returned 429 rate-limit (NOT 401/403 invalid token) for a token captured
      // directly from an authenticated open.spotify.com tab, allow connecting and defer to transfer backoff.
      if (meRes.status === 429 && trustedExtension && isPlausibleSpotifyWebToken(token)) {
        const resultPayload: CachedSpotifySession = {
          userId: 'spotify-web',
          countryCode: 'US',
          displayName: hintDisplayName || 'Spotify Web',
          expiresAt: Date.now() + 3 * 60 * 1000,
        };
        spotifySessionCache.set(token, resultPayload);
        return NextResponse.json({
          service: 'spotify',
          userId: resultPayload.userId,
          countryCode: resultPayload.countryCode,
          displayName: resultPayload.displayName,
          rateLimitedValidation: true,
        });
      }

      if (meRes.status === 401 || meRes.status === 403 || meRes.status === 400) {
        return NextResponse.json(
          {
            error: `Сессия Spotify отклонена (${meRes.status}). Обновите вкладку open.spotify.com (F5) и нажмите «Считать и передать» ещё раз.`,
          },
          { status: 401 }
        );
      }

      if (meRes.status === 429) {
        return NextResponse.json(
          { error: 'Spotify временно ограничил проверки (429). Подождите 10-15 сек и попробуйте снова.' },
          { status: 429 }
        );
      }

      return NextResponse.json(
        { error: `Ошибка Spotify API (${meRes.status}).` },
        { status: 502 }
      );
    }

    if (service === 'tidal') {
      const token = extractBearerToken(rawToken);
      if (!token || token.length < 16) {
        return NextResponse.json(
          { error: 'Не передан корректный Bearer-токен Tidal.' },
          { status: 400 }
        );
      }

      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      };
      if (clientToken) {
        headers['x-tidal-token'] = clientToken;
      }

      const sessRes = await fetch('https://api.tidal.com/v1/sessions', {
        headers,
        cache: 'no-store',
      });

      if (sessRes.status === 401 || sessRes.status === 403) {
        return NextResponse.json(
          { error: 'Сессия Tidal истекла или отклонена. Обновите сессию в браузере.' },
          { status: 401 }
        );
      }

      if (!sessRes.ok) {
        return NextResponse.json(
          { error: `Ошибка Tidal API (${sessRes.status}).` },
          { status: 502 }
        );
      }

      const sess = await sessRes.json();
      return NextResponse.json({
        service: 'tidal',
        userId: String(sess.userId),
        countryCode: sess.countryCode || 'US',
        displayName: `Tidal #${sess.userId}`,
      });
    }

    if (service === 'deezer') {
      const arl = extractDeezerArl(rawToken);
      if (!arl) {
        return NextResponse.json(
          {
            error:
              'Не распознан cookie arl Deezer. Войдите в deezer.com и подключите через расширение или вставьте значение cookie arl.',
          },
          { status: 400 }
        );
      }

      const gwRes = await fetch(
        'https://www.deezer.com/ajax/gw-light.php?method=deezer.getUserData&input=3&api_version=1.0&api_token=',
        {
          method: 'POST',
          headers: {
            Cookie: `arl=${arl}`,
            Origin: 'https://www.deezer.com',
            Referer: 'https://www.deezer.com/',
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
          },
          body: JSON.stringify({}),
          cache: 'no-store',
        }
      );

      if (!gwRes.ok) {
        return NextResponse.json(
          { error: `Ошибка Deezer (${gwRes.status}). Попробуйте позже.` },
          { status: 502 }
        );
      }

      const gwJson = await gwRes.json();
      const user = gwJson?.results?.USER;
      const userId = Number(user?.USER_ID || 0);
      if (!user || !Number.isFinite(userId) || userId <= 0) {
        return NextResponse.json(
          {
            error:
              'Cookie arl Deezer недействителен или сессия истекла. Войдите в deezer.com заново.',
          },
          { status: 401 }
        );
      }

      return NextResponse.json({
        service: 'deezer',
        userId: String(userId),
        countryCode: gwJson?.results?.COUNTRY || 'RU',
        displayName: user.BLOG_NAME || user.USER_NAME || `Deezer #${userId}`,
        clientToken: gwJson?.results?.checkForm || null,
      });
    }

    return NextResponse.json(
      { error: `Прямая проверка веб-сессии поддерживается для Spotify, Tidal и Deezer.` },
      { status: 400 }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Ошибка проверки сессии';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
