function pushSessionsToPage(payload) {
  if (!payload || Object.keys(payload).length === 0) return;
  window.postMessage(
    { type: 'TRACKMIRROR_SESSION_BRIDGE', payload },
    window.location.origin
  );
}

// Auto-request captured sessions whenever any TrackMirror page opens or reloads
chrome.runtime.sendMessage({ type: 'TRACKMIRROR_PAGE_READY' }, (response) => {
  if (chrome.runtime.lastError) return;
  if (response?.payload) {
    pushSessionsToPage(response.payload);
  }
});

// Receive live broadcasts from background worker
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'TRACKMIRROR_PUSH_SESSIONS') {
    pushSessionsToPage(message.payload);
    sendResponse({ ok: true });
  }
});

// Listen for requests/ACKs from TrackMirror React app
window.addEventListener('message', (event) => {
  if (event.origin !== window.location.origin) return;

  if (event.data?.type === 'TRACKMIRROR_REQUEST_SESSIONS') {
    chrome.runtime.sendMessage({ type: 'TRACKMIRROR_POPUP_SYNC' }, (response) => {
      if (chrome.runtime.lastError) return;
      if (response?.sessions) {
        const s = response.sessions;
        pushSessionsToPage({
          ...(s.spotify?.token
            ? {
                spotify: {
                  token: s.spotify.token,
                  clientToken: s.spotify.clientToken || null,
                  displayName: s.spotify.displayName || null,
                  trustedExtension: true,
                },
              }
            : {}),
          ...(s.tidal?.token
            ? { tidal: { token: s.tidal.token, clientToken: s.tidal.clientToken || null } }
            : {}),
          ...(s.deezer?.token ? { deezer: { token: s.deezer.token } } : {}),
          ...(s.yandex?.token ? { yandex: { token: s.yandex.token } } : {}),
        });
      }
    });
  }

  if (event.data?.type === 'TRACKMIRROR_BRIDGE_ACK') {
    chrome.runtime.sendMessage(
      {
        type: 'TRACKMIRROR_BRIDGE_ACK',
        origin: window.location.origin,
        results: event.data.results || {},
      },
      () => {
        void chrome.runtime.lastError;
      }
    );
  }
});
