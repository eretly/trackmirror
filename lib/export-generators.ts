import { TrackMatchRecord } from './types';
import { formatDuration } from './matcher';

export interface TidalWebScriptOptions {
  relikeExisting: boolean;
  preserveOldestFirst: boolean;
  delayMs: number;
  onlyConfirmedExact: boolean;
}

export function generateJsonArchive(records: TrackMatchRecord[]): string {
  const payload = {
    exportedAt: new Date().toISOString(),
    totalTracks: records.length,
    tracks: records.map((r) => ({
      likedIndex: r.source.index,
      yandex: {
        id: r.source.id,
        albumId: r.source.albumId,
        title: r.source.title,
        version: r.source.version,
        artists: r.source.artists,
        albumTitle: r.source.albumTitle,
        albumVersion: r.source.albumVersion,
        releaseYear: r.source.releaseYear,
        durationMs: r.source.durationMs,
        coverUrl: r.source.coverUrl,
        available: r.source.available,
        unavailableReason: r.source.unavailableReason,
        contentWarning: r.source.contentWarning,
        genre: r.source.genre,
        isrc: r.source.isrc,
      },
      match: r.bestMatch
        ? {
            status: r.breakdown.status,
            score: r.breakdown.totalScore,
            coverVisualScore: r.breakdown.coverVisualScore,
            provider: r.bestMatch.provider,
            title: r.bestMatch.title,
            version: r.bestMatch.version,
            artists: r.bestMatch.artists,
            albumTitle: r.bestMatch.albumTitle,
            releaseYear: r.bestMatch.releaseYear,
            durationMs: r.bestMatch.durationMs,
            coverUrl: r.bestMatch.coverUrl,
            isrc: r.bestMatch.isrc,
            links: r.bestMatch.platformLinks,
            warnings: r.breakdown.warnings,
          }
        : null,
    })),
  };
  return JSON.stringify(payload, null, 2);
}

function escapeCsv(value: string | number | boolean | null | undefined): string {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function generateCsvExport(records: TrackMatchRecord[]): string {
  const headers = [
    'Index',
    'YandexID',
    'AvailableInYandex',
    'Artists',
    'Title',
    'Version',
    'Album',
    'Year',
    'Duration',
    'MatchStatus',
    'MatchScore',
    'CoverMatchPct',
    'MatchedTitle',
    'MatchedAlbum',
    'ISRC',
    'TidalURL',
    'AppleMusicURL',
    'SpotifyURL',
    'CoverURL',
  ];

  const rows = records.map((r) => [
    r.source.index,
    r.source.id,
    r.source.available ? 'Yes' : 'No',
    r.source.artists.join(', '),
    r.source.title,
    r.source.version || '',
    r.source.albumTitle || '',
    r.source.releaseYear || '',
    formatDuration(r.source.durationMs),
    r.breakdown.status,
    r.breakdown.totalScore,
    r.breakdown.coverVisualScore ?? '',
    r.bestMatch?.title || '',
    r.bestMatch?.albumTitle || '',
    r.bestMatch?.isrc || r.source.isrc || '',
    r.bestMatch?.platformLinks.tidalUrl || '',
    r.bestMatch?.platformLinks.appleMusicUrl || '',
    r.bestMatch?.platformLinks.spotifyUrl || '',
    r.source.coverUrl || '',
  ]);

  return (
    '\uFEFF' +
    [headers.map(escapeCsv).join(','), ...rows.map((row) => row.map(escapeCsv).join(','))].join(
      '\r\n'
    )
  );
}

export function generateM3u8Export(records: TrackMatchRecord[]): string {
  const lines = ['#EXTM3U', '#PLAYLIST:Yandex Music 1-to-1 Mirror'];
  for (const r of records) {
    const sec = r.source.durationMs ? Math.round(r.source.durationMs / 1000) : -1;
    const versionSuffix = r.source.version ? ` (${r.source.version})` : '';
    const artistStr = r.source.artists.join(', ');
    lines.push(`#EXTINF:${sec},${artistStr} - ${r.source.title}${versionSuffix}`);
    if (r.source.albumTitle) {
      lines.push(`#EXTALB:${r.source.albumTitle}`);
    }
    const isrc = r.bestMatch?.isrc || r.source.isrc;
    if (isrc) {
      lines.push(`#EXTISRC:${isrc}`);
    }
    lines.push(
      r.bestMatch?.platformLinks.tidalUrl ||
        r.bestMatch?.platformLinks.appleMusicUrl ||
        `https://music.yandex.ru/album/${r.source.albumId || 0}/track/${r.source.id}`
    );
  }
  return lines.join('\n');
}

export function generateCleanTextList(records: TrackMatchRecord[]): string {
  return records
    .map((r) => {
      const version = r.source.version ? ` (${r.source.version})` : '';
      const album = r.source.albumTitle ? ` [${r.source.albumTitle}]` : '';
      return `${r.source.artists.join(', ')} - ${r.source.title}${version}${album}`;
    })
    .join('\n');
}

export function generateTidalWebScript(
  records: TrackMatchRecord[],
  options: TidalWebScriptOptions
): string {
  const filtered = records.filter((r) => {
    if (options.onlyConfirmedExact) {
      return r.breakdown.status === 'exact' || r.manualOverride;
    }
    return r.breakdown.status !== 'missing';
  });

  // To preserve exact Yandex liked order when adding sequentially on Tidal (newest added sits on top),
  // preserveOldestFirst reverses the list so the oldest track is liked first and #1 ends up at the top.
  const ordered = options.preserveOldestFirst ? [...filtered].reverse() : [...filtered];

  const queueItems = ordered.map((r) => ({
    index: r.source.index,
    tidalId: r.bestMatch?.platformLinks.tidalId || null,
    isrc: r.bestMatch?.isrc || r.source.isrc || null,
    artist: r.source.artists[0] || '',
    title: r.source.title,
    version: r.source.version || null,
    album: r.source.albumTitle || '',
    durationSec: r.source.durationMs ? Math.round(r.source.durationMs / 1000) : null,
  }));

  const serializedQueue = JSON.stringify(queueItems, null, 2);

  return `/* TrackMirror — Tidal Web Login 1-to-1 Transfer Runner
 * Откройте https://tidal.com (или https://listen.tidal.com) и войдите в аккаунт,
 * откройте DevTools (F12 -> Console), вставьте этот скрипт и нажмите Enter.
 * API-ключи разработчика НЕ требуются — используется текущая веб-сессия.
 */
(async () => {
  const QUEUE = ${serializedQueue};
  const RELIKE_EXISTING = ${JSON.stringify(options.relikeExisting)};
  const DELAY_MS = ${Math.max(250, options.delayMs)};

  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

  function findTokenInValue(val, depth = 0) {
    if (!val || depth > 5) return null;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (/^eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}$/.test(trimmed)) {
        return trimmed;
      }
      if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && trimmed.length > 20) {
        try {
          return findTokenInValue(JSON.parse(trimmed), depth + 1);
        } catch {}
      }
      return null;
    }
    if (typeof val === 'object') {
      const direct = val.accessToken || val.access_token || val.oAuthAccessToken;
      if (typeof direct === 'string' && direct.length > 20) return direct;
      for (const k of Object.keys(val)) {
        if (/refresh/i.test(k)) continue;
        const found = findTokenInValue(val[k], depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  function scanWebStorage(storage) {
    try {
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (!key) continue;
        const raw = storage.getItem(key);
        const found = findTokenInValue(raw);
        if (found) return found;
      }
    } catch {}
    return null;
  }

  async function scanIndexedDB() {
    if (!window.indexedDB || typeof indexedDB.databases !== 'function') return null;
    try {
      const dbs = await indexedDB.databases();
      for (const dbInfo of dbs) {
        if (!dbInfo.name) continue;
        const token = await new Promise((resolve) => {
          const req = indexedDB.open(dbInfo.name);
          req.onerror = () => resolve(null);
          req.onsuccess = () => {
            const db = req.result;
            const storeNames = Array.from(db.objectStoreNames || []);
            if (storeNames.length === 0) {
              db.close();
              resolve(null);
              return;
            }
            let idx = 0;
            function nextStore() {
              if (idx >= storeNames.length) {
                db.close();
                resolve(null);
                return;
              }
              const name = storeNames[idx++];
              try {
                const tx = db.transaction(name, 'readonly');
                const store = tx.objectStore(name);
                const getAllReq = store.getAll();
                getAllReq.onerror = () => nextStore();
                getAllReq.onsuccess = () => {
                  const found = findTokenInValue(getAllReq.result);
                  if (found) {
                    db.close();
                    resolve(found);
                  } else {
                    nextStore();
                  }
                };
              } catch {
                nextStore();
              }
            }
            nextStore();
          };
        });
        if (token) return token;
      }
    } catch {}
    return null;
  }

  function waitForLiveAuthHeader(timeoutMs = 60000) {
    return new Promise((resolve) => {
      const origFetch = window.fetch;
      const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
      let settled = false;
      let capturedClientToken = null;

      function finish(authToken) {
        if (settled) return;
        settled = true;
        window.fetch = origFetch;
        XMLHttpRequest.prototype.setRequestHeader = origSetHeader;
        clearTimeout(timer);
        resolve({ token: authToken, clientToken: capturedClientToken });
      }

      const timer = setTimeout(() => finish(null), timeoutMs);

      window.fetch = async function (...args) {
        try {
          const reqInit = args[1] || {};
          const reqObj = args[0] instanceof Request ? args[0] : null;
          const headers = new Headers(reqInit.headers || (reqObj ? reqObj.headers : undefined));
          const xt = headers.get('x-tidal-token');
          if (xt) capturedClientToken = xt;
          const auth = headers.get('authorization');
          if (auth && /^Bearer\\s+/i.test(auth)) {
            const t = auth.replace(/^Bearer\\s+/i, '').trim();
            if (t.length > 20) finish(t);
          }
        } catch {}
        return origFetch.apply(this, args);
      };

      XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
        try {
          if (/^x-tidal-token$/i.test(name)) capturedClientToken = String(value);
          if (/^authorization$/i.test(name) && /^Bearer\\s+/i.test(String(value))) {
            const t = String(value).replace(/^Bearer\\s+/i, '').trim();
            if (t.length > 20) finish(t);
          }
        } catch {}
        return origSetHeader.apply(this, arguments);
      };

      console.log('[TrackMirror] Токен не найден в localStorage/IndexedDB. Кликните в Tidal на «Collection» или введите любой запрос в «Search» — скрипт автоматически перехватит сессию и начнёт перенос!');
    });
  }

  let token = scanWebStorage(localStorage) || scanWebStorage(sessionStorage) || (await scanIndexedDB());
  let clientToken = null;

  if (!token) {
    const captured = await waitForLiveAuthHeader();
    token = captured.token;
    clientToken = captured.clientToken;
  }

  if (!token) {
    console.error('[TrackMirror] Не удалось получить сессию Tidal за 60 секунд. Убедитесь, что вы вошли в аккаунт на tidal.com.');
    return;
  }

  const baseHeaders = { Authorization: 'Bearer ' + token };
  if (clientToken) baseHeaders['x-tidal-token'] = clientToken;

  const sessionRes = await fetch('https://api.tidal.com/v1/sessions', {
    headers: baseHeaders
  });
  if (!sessionRes.ok) {
    console.error('[TrackMirror] Ошибка чтения сессии Tidal:', sessionRes.status);
    return;
  }
  const session = await sessionRes.json();
  const userId = session.userId;
  const countryCode = session.countryCode || 'US';

  const favRes = await fetch(\`https://api.tidal.com/v1/users/\${userId}/favorites/ids?countryCode=\${countryCode}\`, {
    headers: baseHeaders
  });
  const favData = await favRes.json();
  const existingIds = new Set((favData.TRACK || []).map(String));

  console.log(\`[TrackMirror] Сессия активна (User \${userId}, \${countryCode}). Старт переноса: \${QUEUE.length} треков | Перелайк: \${RELIKE_EXISTING}\`);

  for (const item of QUEUE) {
    let targetId = item.tidalId ? String(item.tidalId) : null;

    if (!targetId) {
      const q = encodeURIComponent(\`\${item.artist} \${item.title}\${item.version ? ' ' + item.version : ''}\`);
      const sRes = await fetch(\`https://api.tidal.com/v1/search/tracks?query=\${q}&limit=10&countryCode=\${countryCode}\`, {
        headers: baseHeaders
      });
      if (sRes.ok) {
        const sJson = await sRes.json();
        const match = (sJson.items || []).find((cand) => {
          const durOk = !item.durationSec || Math.abs((cand.duration || 0) - item.durationSec) <= 3;
          const isrcOk = item.isrc && cand.isrc === item.isrc;
          return isrcOk || durOk;
        });
        if (match) targetId = String(match.id);
      }
    }

    if (!targetId) {
      console.warn(\`[TrackMirror] #\${item.index} не найден в Tidal: \${item.artist} - \${item.title}\`);
      await sleep(DELAY_MS);
      continue;
    }

    const alreadyLiked = existingIds.has(targetId);
    if (alreadyLiked && !RELIKE_EXISTING) {
      console.log(\`[TrackMirror] #\${item.index} пропущен (уже в лайках): \${item.artist} - \${item.title}\`);
      await sleep(150);
      continue;
    }

    if (alreadyLiked && RELIKE_EXISTING) {
      await fetch(\`https://api.tidal.com/v1/users/\${userId}/favorites/tracks/\${targetId}?countryCode=\${countryCode}\`, {
        method: 'DELETE',
        headers: baseHeaders
      });
      await sleep(220);
    }

    const addRes = await fetch(\`https://api.tidal.com/v1/users/\${userId}/favorites/tracks?countryCode=\${countryCode}\`, {
      method: 'POST',
      headers: {
        ...baseHeaders,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: 'trackIds=' + encodeURIComponent(targetId)
    });

    if (addRes.ok) {
      existingIds.add(targetId);
      console.log(\`[TrackMirror] #\${item.index} \${alreadyLiked ? 'ПЕРЕЛАЙКАН' : 'ДОБАВЛЕН'}: \${item.artist} - \${item.title}\`);
    } else {
      console.warn(\`[TrackMirror] Ошибка добавления #\${item.index} (\${addRes.status})\`);
    }

    await sleep(DELAY_MS);
  }

  console.log('[TrackMirror] Готово! Обновите страницу избранного Tidal для проверки порядка.');
})();`;
}
