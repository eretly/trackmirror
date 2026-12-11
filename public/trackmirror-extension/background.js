const SESSION_KEY = 'tm_captured_sessions_v2';

function isTrackMirrorUrl(url) {
  if (!url) return false;
  return (
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(url) ||
    /^https:\/\/[^/]+\.run\.app\//i.test(url)
  );
}

async function getSessions() {
  const res = await chrome.storage.local.get(SESSION_KEY);
  return res[SESSION_KEY] || {};
}

async function saveCaptured(service, patch) {
  const existing = await getSessions();
  const prev = existing[service] || {};
  const tokenChanged = patch.token && patch.token !== prev.token;
  const clientChanged = patch.clientToken && patch.clientToken !== prev.clientToken;
  existing[service] = {
    ...prev,
    ...patch,
    updatedAt: Date.now(),
    delivered: tokenChanged ? false : Boolean(prev.delivered),
    deliveredOrigins: tokenChanged ? [] : prev.deliveredOrigins || [],
    error: null,
  };
  await chrome.storage.local.set({ [SESSION_KEY]: existing });
  if (tokenChanged || (clientChanged && prev.error)) {
    await broadcastToTrackMirrorTabs(existing);
  }
  return existing;
}

async function markDeliveryStatus(origin, deliveryMap) {
  const existing = await getSessions();
  let changed = false;
  for (const [svc, info] of Object.entries(deliveryMap || {})) {
    if (!existing[svc]) continue;
    changed = true;
    const origins = new Set(existing[svc].deliveredOrigins || []);
    if (info && info.ok) {
      origins.add(origin);
      existing[svc] = {
        ...existing[svc],
        delivered: true,
        deliveredAt: Date.now(),
        deliveredOrigins: Array.from(origins),
        displayName: info.displayName || existing[svc].displayName || null,
        error: null,
      };
    } else if (info && info.error) {
      existing[svc] = {
        ...existing[svc],
        delivered: false,
        error: info.error,
      };
    }
  }
  if (changed) {
    await chrome.storage.local.set({ [SESSION_KEY]: existing });
  }
  return existing;
}

async function extractFromOpenServiceTabs() {
  const tabs = await chrome.tabs.query({});

  // 1. Actively read Spotify web player access token from open open.spotify.com tabs
  // Never overwrite a fresh webRequest-captured token (<25m) unless it failed with 401/rejected and page has a newer token
  const currentSessions = await getSessions();
  const existingSp = currentSessions.spotify;
  const isFreshWebRequest =
    existingSp?.source === 'webRequest' &&
    existingSp?.updatedAt &&
    Date.now() - existingSp.updatedAt < 25 * 60 * 1000;
  const needsSpRefresh =
    !existingSp?.token ||
    !existingSp.updatedAt ||
    Date.now() - existingSp.updatedAt > 25 * 60 * 1000 ||
    (!isFreshWebRequest && Boolean(existingSp.error));

  if (needsSpRefresh) {
    const spotifyTabs = tabs.filter(
      (t) => t.id && /^https:\/\/open\.spotify\.com\//i.test(t.url || '')
    );
    for (const tab of spotifyTabs) {
      try {
        const [{ result }] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: async () => {
            const now = Date.now();
            const profileBtn = document.querySelector('[data-testid="user-widget-link"]');
            const displayName =
              profileBtn?.getAttribute('aria-label') ||
              profileBtn?.getAttribute('title') ||
              null;

            try {
              const sessionEl = document.getElementById('session');
              if (sessionEl?.textContent) {
                const parsed = JSON.parse(sessionEl.textContent);
                if (
                  parsed?.accessToken &&
                  !parsed?.isAnonymous &&
                  (!parsed?.accessTokenExpirationTimestampMs ||
                    Number(parsed.accessTokenExpirationTimestampMs) > now + 30000)
                ) {
                  return {
                    token: parsed.accessToken,
                    clientId: parsed.clientId || null,
                    displayName,
                  };
                }
              }
            } catch {}

            for (const endpoint of ['/api/token']) {
              try {
                const res = await fetch(endpoint, { credentials: 'include' });
                if (res.ok) {
                  const json = await res.json();
                  if (
                    json?.accessToken &&
                    !json?.isAnonymous &&
                    (!json?.accessTokenExpirationTimestampMs ||
                      Number(json.accessTokenExpirationTimestampMs) > now + 30000)
                  ) {
                    return { token: json.accessToken, displayName };
                  }
                }
              } catch {}
            }
            return displayName ? { displayName } : null;
          },
        });
        if (result?.token && result.token.length > 20 && result.token !== existingSp?.token) {
          await saveCaptured('spotify', {
            token: result.token,
            source: 'script',
            ...(result.displayName ? { displayName: result.displayName } : {}),
          });
          break;
        } else if (result?.displayName && existingSp?.token && !existingSp.displayName) {
          await saveCaptured('spotify', { displayName: result.displayName });
        }
      } catch {
        // ignore closed or restricted tab
      }
    }
  }

  // 2. Actively scan Tidal IndexedDB / localStorage from open tidal.com / listen.tidal.com tabs
  const tidalTabs = tabs.filter(
    (t) => t.id && /^https:\/\/(listen\.)?tidal\.com\//i.test(t.url || '')
  );
  for (const tab of tidalTabs) {
    try {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'MAIN',
        func: async () => {
          let token = null;
          let clientToken = null;

          const inspectObj = (obj) => {
            if (!obj || typeof obj !== 'object') return;
            for (const [k, v] of Object.entries(obj)) {
              if (
                typeof v === 'string' &&
                v.length > 40 &&
                /token|access/i.test(k) &&
                !token
              ) {
                if (v.startsWith('eyJ')) token = v;
              } else if (
                typeof v === 'string' &&
                v.length > 8 &&
                v.length < 40 &&
                /client/i.test(k) &&
                !clientToken
              ) {
                clientToken = v;
              } else if (v && typeof v === 'object') {
                inspectObj(v);
              }
            }
          };

          try {
            for (let i = 0; i < localStorage.length; i++) {
              const k = localStorage.key(i);
              const val = k ? localStorage.getItem(k) : null;
              if (!val) continue;
              try {
                inspectObj(JSON.parse(val));
              } catch {
                if (val.startsWith('eyJ') && val.length > 40 && !token) token = val;
              }
            }
          } catch {}

          if (!token && indexedDB?.databases) {
            try {
              const dbs = await indexedDB.databases();
              for (const dbInfo of dbs) {
                if (!dbInfo.name) continue;
                await new Promise((resolve) => {
                  const req = indexedDB.open(dbInfo.name);
                  req.onerror = () => resolve();
                  req.onsuccess = () => {
                    const db = req.result;
                    const stores = Array.from(db.objectStoreNames || []);
                    if (stores.length === 0) {
                      db.close();
                      resolve();
                      return;
                    }
                    let pending = stores.length;
                    for (const st of stores) {
                      try {
                        const tx = db.transaction(st, 'readonly');
                        const getAll = tx.objectStore(st).getAll();
                        getAll.onsuccess = () => {
                          (getAll.result || []).forEach(inspectObj);
                          if (--pending === 0) {
                            db.close();
                            resolve();
                          }
                        };
                        getAll.onerror = () => {
                          if (--pending === 0) {
                            db.close();
                            resolve();
                          }
                        };
                      } catch {
                        if (--pending === 0) {
                          db.close();
                          resolve();
                        }
                      }
                    }
                  };
                });
              }
            } catch {}
          }

          return token ? { token, clientToken } : null;
        },
      });
      if (result?.token && result.token.length > 20) {
        await saveCaptured('tidal', {
          token: result.token,
          ...(result.clientToken ? { clientToken: result.clientToken } : {}),
        });
        break;
      }
    } catch {
      // ignore
    }
  }

  // 3. Actively read Deezer arl cookie directly from Chrome cookie jar (works whenever logged into deezer.com)
  try {
    const deezerCookies = await chrome.cookies.getAll({ domain: 'deezer.com', name: 'arl' });
    const arlCookie = deezerCookies.find((c) => typeof c?.value === 'string' && c.value.length >= 32);
    if (arlCookie?.value) {
      await saveCaptured('deezer', { token: arlCookie.value });
    }
  } catch {
    // ignore cookie API errors
  }

  // 4. Auto-capture Yandex OAuth access_token if user just completed login in an open tab
  try {
    const yandexTabs = tabs.filter(
      (t) =>
        t.url &&
        /^https:\/\/(music\.yandex\.ru|oauth\.yandex\.ru)\//i.test(t.url) &&
        t.url.includes('access_token=')
    );
    for (const yTab of yandexTabs) {
      const match = yTab.url.match(/[#&?]access_token=([^&]+)/i);
      if (match?.[1]) {
        const token = decodeURIComponent(match[1]).trim();
        if (token.length > 16) {
          await saveCaptured('yandex', { token });
          break;
        }
      }
    }
  } catch {
    // ignore tab URL inspection errors
  }

  return getSessions();
}

function buildSessionPayload(sessions) {
  return {
    ...(sessions.spotify?.token
      ? {
          spotify: {
            token: sessions.spotify.token,
            clientToken: sessions.spotify.clientToken || null,
            displayName: sessions.spotify.displayName || null,
            trustedExtension: true,
          },
        }
      : {}),
    ...(sessions.tidal?.token
      ? {
          tidal: {
            token: sessions.tidal.token,
            clientToken: sessions.tidal.clientToken || null,
          },
        }
      : {}),
    ...(sessions.deezer?.token ? { deezer: { token: sessions.deezer.token } } : {}),
    ...(sessions.yandex?.token ? { yandex: { token: sessions.yandex.token } } : {}),
  };
}

async function broadcastToTrackMirrorTabs(sessionsOverride) {
  const sessions = sessionsOverride || (await getSessions());
  const payload = buildSessionPayload(sessions);

  if (Object.keys(payload).length === 0) return { sentTabs: 0 };

  const tabs = await chrome.tabs.query({});
  const tmTabs = tabs.filter((t) => t.id && isTrackMirrorUrl(t.url));
  let sentTabs = 0;

  for (const tab of tmTabs) {
    try {
      await chrome.tabs.sendMessage(tab.id, {
        type: 'TRACKMIRROR_PUSH_SESSIONS',
        payload,
      });
      sentTabs++;
    } catch {
      // Fallback: inject directly if content script wasn't attached before extension reload
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (p) => {
            window.postMessage(
              { type: 'TRACKMIRROR_SESSION_BRIDGE', payload: p },
              window.location.origin
            );
          },
          args: [payload],
        });
        sentTabs++;
      } catch {
        // ignore tab
      }
    }
  }
  return { sentTabs };
}

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    const headers = details.requestHeaders || [];
    let authHeader = null;
    let tidalClientToken = null;
    let spotifyClientToken = null;

    for (const h of headers) {
      const name = h.name.toLowerCase();
      if (name === 'authorization' && h.value) {
        authHeader = h.value;
      }
      if (name === 'x-tidal-token' && h.value) {
        tidalClientToken = h.value;
      }
      if (name === 'client-token' && h.value) {
        spotifyClientToken = h.value;
      }
    }

    if (!authHeader) return;

    if (details.url.includes('spotify.com') && /^Bearer\s+/i.test(authHeader)) {
      const token = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (token.length > 20) {
        void saveCaptured('spotify', {
          token,
          source: 'webRequest',
          ...(spotifyClientToken ? { clientToken: spotifyClientToken } : {}),
        });
      }
    } else if (details.url.includes('tidal.com') && /^Bearer\s+/i.test(authHeader)) {
      const token = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (token.length > 20) {
        void saveCaptured('tidal', {
          token,
          ...(tidalClientToken ? { clientToken: tidalClientToken } : {}),
        });
      }
    } else if (details.url.includes('yandex.net') && /^OAuth\s+/i.test(authHeader)) {
      const token = authHeader.replace(/^OAuth\s+/i, '').trim();
      if (token.length > 16) {
        void saveCaptured('yandex', { token });
      }
    }
  },
  {
    urls: [
      'https://api.spotify.com/*',
      'https://api-partner.spotify.com/*',
      'https://spclient.wg.spotify.com/*',
      'https://api.tidal.com/*',
      'https://openapi.tidal.com/*',
      'https://listen.tidal.com/*',
      'https://api.music.yandex.net/*',
    ],
  },
  ['requestHeaders']
);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'TRACKMIRROR_PAGE_READY') {
    void extractFromOpenServiceTabs()
      .then((sessions) => {
        const payload = buildSessionPayload(sessions);
        sendResponse({ payload, sessions });
      })
      .catch(async () => {
        const sessions = await getSessions();
        sendResponse({ payload: buildSessionPayload(sessions), sessions });
      });
    return true;
  }

  if (message?.type === 'TRACKMIRROR_BRIDGE_ACK') {
    void markDeliveryStatus(message.origin || 'unknown', message.results || {}).then((sessions) => {
      sendResponse({ ok: true, sessions });
    });
    return true;
  }

  if (message?.type === 'TRACKMIRROR_POPUP_SYNC') {
    void (async () => {
      const sessions = await extractFromOpenServiceTabs();
      const { sentTabs } = await broadcastToTrackMirrorTabs(sessions);
      sendResponse({ sessions, sentTabs });
    })();
    return true;
  }

  if (message?.type === 'TRACKMIRROR_POPUP_STATUS') {
    void getSessions().then((sessions) => {
      sendResponse({ sessions });
    });
    return true;
  }

  if (message?.type === 'TRACKMIRROR_REBROADCAST_PENDING') {
    void (async () => {
      const sessions = await getSessions();
      const { sentTabs } = await broadcastToTrackMirrorTabs(sessions);
      sendResponse({ sessions, sentTabs });
    })();
    return true;
  }

  return false;
});

let autoSyncTimer = null;
function scheduleAutoExtractAndBroadcast() {
  if (autoSyncTimer) clearTimeout(autoSyncTimer);
  autoSyncTimer = setTimeout(() => {
    autoSyncTimer = null;
    void extractFromOpenServiceTabs().then((sessions) => broadcastToTrackMirrorTabs(sessions));
  }, 500);
}

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  const url = changeInfo.url || tab?.url || '';
  if (!url) return;
  if (
    changeInfo.url?.includes('access_token=') ||
    (changeInfo.status === 'complete' &&
      /^https:\/\/(open\.spotify\.com|(listen\.)?tidal\.com|(www\.)?deezer\.com|music\.yandex\.ru|oauth\.yandex\.ru)\//i.test(
        url
      ))
  ) {
    scheduleAutoExtractAndBroadcast();
  }
});

chrome.cookies.onChanged.addListener((changeInfo) => {
  if (
    !changeInfo.removed &&
    changeInfo.cookie?.name === 'arl' &&
    changeInfo.cookie?.domain?.includes('deezer.com') &&
    typeof changeInfo.cookie.value === 'string' &&
    changeInfo.cookie.value.length >= 32
  ) {
    void saveCaptured('deezer', { token: changeInfo.cookie.value }).then((sessions) =>
      broadcastToTrackMirrorTabs(sessions)
    );
  }
});
