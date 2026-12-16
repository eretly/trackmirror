import { NextRequest, NextResponse } from 'next/server';
import { parseYandexTokenInput } from '@/lib/token-parser';
import { chunkArray, mapWithConcurrency } from '@/lib/transfer-helpers';
import { YandexTrack } from '@/lib/types';

const YANDEX_API_BASE = 'https://api.music.yandex.net';
const YANDEX_CLIENT_HEADER = 'YandexMusicAndroid/24023621';

async function fetchYandexWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs = 8000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal, cache: 'no-store' });
  } finally {
    clearTimeout(timer);
  }
}

interface YandexRawArtist {
  name?: string;
}

interface YandexRawAlbum {
  id?: number | string;
  title?: string;
  version?: string;
  year?: number;
  releaseDate?: string;
  coverUri?: string;
  genre?: string;
  trackPosition?: { volume?: number; index?: number };
}

interface YandexRawTrack {
  id?: number | string;
  realId?: string;
  title?: string;
  version?: string;
  artists?: YandexRawArtist[];
  albums?: YandexRawAlbum[];
  durationMs?: number;
  coverUri?: string;
  ogImage?: string;
  available?: boolean;
  availableForPremiumUsers?: boolean;
  disclaimers?: string[];
  contentWarning?: string;
  isrc?: string;
}

interface YandexLikeItem {
  id?: number | string;
  albumId?: number | string;
  timestamp?: string;
}

function normalizeCoverUrl(uri?: string | null): string | null {
  if (!uri) return null;
  const cleaned = uri.replace(/^https?:\/\//, '').replace('%%', '400x400');
  return `https://${cleaned}`;
}

function buildUnavailableReason(raw: YandexRawTrack): string | null {
  if (raw.available === true) return null;
  if (!raw.title) return 'Удалён из каталога Яндекса';
  if (raw.disclaimers && raw.disclaimers.length > 0) {
    return `Ограничение правообладателя (${raw.disclaimers.join(', ')})`;
  }
  return 'Недоступен для прослушивания в РФ / ЯМ';
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const tokenInput = typeof body?.tokenInput === 'string' ? body.tokenInput : '';
    const parsed = parseYandexTokenInput(tokenInput);

    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }

    const token = parsed.data.token;
    const headers: Record<string, string> = {
      Authorization: `OAuth ${token}`,
      'X-Yandex-Music-Client': YANDEX_CLIENT_HEADER,
      Accept: 'application/json',
    };

    // 1. Account status -> UID
    const statusRes = await fetchYandexWithTimeout(`${YANDEX_API_BASE}/account/status`, {
      headers,
    });

    if (statusRes.status === 401 || statusRes.status === 403) {
      return NextResponse.json(
        {
          error:
            'Токен Яндекс Музыки отклонён или истёк. Получите свежую ссылку авторизации и вставьте её снова.',
        },
        { status: 401 }
      );
    }

    if (!statusRes.ok) {
      return NextResponse.json(
        { error: `Ошибка API Яндекс Музыки (${statusRes.status}). Попробуйте повторить запрос.` },
        { status: 502 }
      );
    }

    const statusJson = await statusRes.json();
    const accountObj = statusJson?.result?.account;
    const uid = accountObj?.uid;
    if (!uid) {
      return NextResponse.json(
        { error: 'Не удалось определить ID аккаунта Яндекс Музыки из ответа /account/status.' },
        { status: 502 }
      );
    }

    // 2. Fetch liked tracks list
    const likesRes = await fetchYandexWithTimeout(
      `${YANDEX_API_BASE}/users/${encodeURIComponent(String(uid))}/likes/tracks`,
      { headers },
      10000
    );

    if (!likesRes.ok) {
      return NextResponse.json(
        { error: `Не удалось получить список лайков (код ${likesRes.status}).` },
        { status: 502 }
      );
    }

    const likesJson = await likesRes.json();
    const likedItems: YandexLikeItem[] = likesJson?.result?.library?.tracks || [];

    if (likedItems.length === 0) {
      return NextResponse.json({
        account: {
          uid: String(uid),
          login: accountObj?.login || 'user',
          displayName: accountObj?.displayName || accountObj?.fullName || accountObj?.login || 'Яндекс Пользователь',
        },
        tracks: [],
      });
    }

    // 3. Parallel batch fetch full track metadata in chunks of 250 (up to 5 concurrent requests)
    const trackMap = new Map<string, YandexRawTrack>();
    const chunks = chunkArray(likedItems, 250);

    const chunkResults = await mapWithConcurrency(chunks, 5, async (chunk) => {
      const trackIds = chunk
        .map((item) => (item.albumId ? `${item.id}:${item.albumId}` : String(item.id)))
        .filter(Boolean);

      if (trackIds.length === 0) return [] as YandexRawTrack[];

      const form = new URLSearchParams();
      form.set('track-ids', trackIds.join(','));
      form.set('with-positions', 'true');

      try {
        const tracksRes = await fetchYandexWithTimeout(`${YANDEX_API_BASE}/tracks`, {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form.toString(),
        });
        if (!tracksRes.ok) return [] as YandexRawTrack[];
        const tracksJson = await tracksRes.json();
        return (tracksJson?.result || []) as YandexRawTrack[];
      } catch {
        return [] as YandexRawTrack[];
      }
    });

    for (const rawTracks of chunkResults) {
      for (const t of rawTracks) {
        if (t.id !== undefined) {
          trackMap.set(String(t.id), t);
        }
        if (t.realId) {
          trackMap.set(String(t.realId), t);
        }
      }
    }

    // 4. Assemble ordered 1-to-1 track inventory
    const tracks: YandexTrack[] = likedItems.map((item, idx) => {
      const idStr = String(item.id ?? '');
      const raw = trackMap.get(idStr);
      const primaryAlbum =
        (item.albumId && raw?.albums?.find((a) => String(a.id) === String(item.albumId))) ||
        raw?.albums?.[0] ||
        null;

      return {
        index: idx + 1,
        id: idStr,
        albumId: item.albumId ? String(item.albumId) : primaryAlbum?.id ? String(primaryAlbum.id) : null,
        title: raw?.title || `Трек #${idStr} (удалён из базы ЯМ)`,
        version: raw?.version || null,
        artists:
          raw?.artists && raw.artists.length > 0
            ? raw.artists.map((a) => a.name || '').filter(Boolean)
            : ['Неизвестный исполнитель'],
        albumTitle: primaryAlbum?.title || null,
        albumVersion: primaryAlbum?.version || null,
        releaseYear: primaryAlbum?.year || null,
        releaseDate: primaryAlbum?.releaseDate || null,
        durationMs: raw?.durationMs ?? null,
        coverUrl: normalizeCoverUrl(primaryAlbum?.coverUri || raw?.coverUri || raw?.ogImage),
        available: Boolean(raw?.available),
        unavailableReason: raw ? buildUnavailableReason(raw) : 'Полностью удалён из каталога ЯМ',
        contentWarning:
          raw?.contentWarning === 'explicit'
            ? 'explicit'
            : raw?.contentWarning === 'clean'
              ? 'clean'
              : null,
        genre: primaryAlbum?.genre || null,
        isrc: raw?.isrc || null,
        trackPosition:
          primaryAlbum?.trackPosition?.index !== undefined
            ? {
                volume: primaryAlbum.trackPosition.volume || 1,
                index: primaryAlbum.trackPosition.index,
              }
            : null,
        likedAt: item.timestamp || null,
      };
    });

    return NextResponse.json({
      account: {
        uid: String(uid),
        login: accountObj?.login || 'user',
        displayName:
          accountObj?.displayName || accountObj?.fullName || accountObj?.login || 'Яндекс Пользователь',
      },
      tracks,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Неизвестная ошибка сервера';
    return NextResponse.json(
      { error: `Не удалось подключиться к API Яндекс Музыки: ${message}` },
      { status: 500 }
    );
  }
}
