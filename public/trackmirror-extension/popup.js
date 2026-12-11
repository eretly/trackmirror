const EXTENSION_SERVICES = ['spotify', 'tidal', 'deezer', 'yandex'];
const SESSION_KEY = 'tm_captured_sessions_v2';

function renderSessions(sessions) {
  for (const svc of EXTENSION_SERVICES) {
    const el = document.getElementById(`st-${svc}`);
    if (!el) continue;
    const item = sessions?.[svc];
    if (!item?.token) {
      el.textContent = 'Не поймано';
      el.className = 'wait';
    } else if (item.error) {
      const codeMatch = String(item.error).match(/\((\d{3})\)/);
      el.textContent = codeMatch ? `Ошибка (${codeMatch[1]})` : 'Ошибка токена';
      el.className = 'err';
      el.title = item.error;
    } else if (item.delivered) {
      el.textContent = item.displayName ? `Передано (${item.displayName}) ✓` : 'Передано ✓';
      el.className = 'ok';
    } else {
      el.textContent = 'Поймано · Не передано';
      el.className = 'pending';
    }
  }
  const statusEl = document.getElementById('status');
  const firstErr = EXTENSION_SERVICES.map((k) => sessions?.[k]?.error).find(Boolean);
  if (firstErr && statusEl) {
    statusEl.textContent = firstErr;
  }
}

function updateSummaryFromSessions(sessions) {
  const statusEl = document.getElementById('status');
  if (!statusEl) return;
  const firstErr = EXTENSION_SERVICES.map((k) => sessions?.[k]?.error).find(Boolean);
  const deliveredCount = EXTENSION_SERVICES.filter((k) => sessions?.[k]?.delivered).length;
  const capturedPendingCount = EXTENSION_SERVICES.filter(
    (k) => sessions?.[k]?.token && !sessions?.[k]?.delivered && !sessions?.[k]?.error
  ).length;

  if (firstErr) {
    statusEl.textContent = firstErr;
  } else if (deliveredCount > 0 && capturedPendingCount === 0) {
    statusEl.textContent = `Подтверждено в TrackMirror (${deliveredCount} сесс. активны на всех вкладках).`;
  } else if (deliveredCount > 0) {
    statusEl.textContent = `Подтверждено в TrackMirror (${deliveredCount}), ещё ${capturedPendingCount} в процессе…`;
  }
}

// Subscribe to live chrome.storage updates so ACK transitions show immediately
if (chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes[SESSION_KEY]) return;
    const nextSessions = changes[SESSION_KEY].newValue || {};
    renderSessions(nextSessions);
    updateSummaryFromSessions(nextSessions);
  });
}

function refreshStatus(allowRebroadcast = true) {
  const statusEl = document.getElementById('status');
  chrome.runtime.sendMessage({ type: 'TRACKMIRROR_POPUP_STATUS' }, (res) => {
    if (chrome.runtime.lastError) {
      if (statusEl) statusEl.textContent = 'Перезагрузите расширение в chrome://extensions.';
      return;
    }
    const sessions = res?.sessions || {};
    renderSessions(sessions);

    // If any session is captured locally but still marked undelivered, push it to open TrackMirror tabs
    const hasPendingDelivery = EXTENSION_SERVICES.some(
      (k) => sessions[k]?.token && !sessions[k]?.delivered && !sessions[k]?.error
    );
    if (allowRebroadcast && hasPendingDelivery) {
      chrome.runtime.sendMessage({ type: 'TRACKMIRROR_REBROADCAST_PENDING' }, () => {
        void chrome.runtime.lastError;
      });
    }
  });
}

document.getElementById('send-btn')?.addEventListener('click', () => {
  const btn = document.getElementById('send-btn');
  const statusEl = document.getElementById('status');
  if (btn) btn.disabled = true;
  if (statusEl) statusEl.textContent = 'Сканирую открытые вкладки Spotify / Tidal…';

  chrome.runtime.sendMessage({ type: 'TRACKMIRROR_POPUP_SYNC' }, (res) => {
    if (btn) btn.disabled = false;
    if (chrome.runtime.lastError) {
      if (statusEl) statusEl.textContent = 'Ошибка связи с расширением. Нажмите обновить в chrome://extensions.';
      return;
    }
    const sessions = res?.sessions || {};
    const sentTabs = res?.sentTabs || 0;
    renderSessions(sessions);

    const capturedCount = EXTENSION_SERVICES.filter((k) => sessions[k]?.token).length;
    if (capturedCount === 0) {
      if (statusEl) {
        statusEl.textContent =
          'Сессии не найдены. Войдите в open.spotify.com, listen.tidal.com или deezer.com и нажмите ещё раз.';
      }
      return;
    }
    if (sentTabs === 0) {
      if (statusEl) {
        statusEl.textContent =
          'Сессии пойманы, но вкладка TrackMirror не найдена. Откройте TrackMirror — они подхватятся автоматически.';
      }
      return;
    }

    if (statusEl) {
      statusEl.textContent = `Отправлено в TrackMirror (${sentTabs} вкл.). Проверяем подтверждение…`;
    }

    const checkAck = (isFinal) => {
      chrome.runtime.sendMessage({ type: 'TRACKMIRROR_POPUP_STATUS' }, (ackRes) => {
        if (chrome.runtime.lastError) return;
        const latest = ackRes?.sessions || {};
        renderSessions(latest);
        const firstErr = EXTENSION_SERVICES.map((k) => latest[k]?.error).find(Boolean);
        const deliveredCount = EXTENSION_SERVICES.filter((k) => latest[k]?.delivered).length;
        const pendingCount = EXTENSION_SERVICES.filter(
          (k) => latest[k]?.token && !latest[k]?.delivered && !latest[k]?.error
        ).length;

        if (statusEl) {
          if (firstErr) {
            statusEl.textContent = firstErr;
          } else if (deliveredCount > 0 && pendingCount === 0) {
            statusEl.textContent = `Подтверждено в TrackMirror (${deliveredCount} сесс. активны на всех вкладках).`;
          } else if (isFinal) {
            statusEl.textContent =
              deliveredCount > 0
                ? `Подтверждено: ${deliveredCount} из ${capturedCount} (обновите вкладку TrackMirror для остальных).`
                : 'Отправлено, но TrackMirror ещё не подтвердил (обновите вкладку TrackMirror).';
          }
        }
      });
    };

    setTimeout(() => checkAck(false), 600);
    setTimeout(() => checkAck(false), 1600);
    setTimeout(() => checkAck(true), 3200);
  });
});

refreshStatus(true);
