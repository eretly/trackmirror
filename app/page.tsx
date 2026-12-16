'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Pause,
  Play,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import TopBar, { ActiveTab } from '@/components/TopBar';
import TokenConnectPanel from '@/components/TokenConnectPanel';
import TargetConnectPanel from '@/components/TargetConnectPanel';
import TrackTable, { filterTrackRecords, TrackFilter } from '@/components/TrackTable';
import TrackInspector from '@/components/TrackInspector';
import TargetTransferPanel, { TransferActivitySnapshot } from '@/components/TargetTransferPanel';
import ExportPanel from '@/components/ExportPanel';
import { buildDemoLibraryRecords } from '@/lib/demo-library';
import { computeCoverSimilarity } from '@/lib/cover-similarity';
import {
  clearServiceMatchCache,
  loadLibrarySnapshot,
  loadServiceMatchCache,
  mergeTracksWithCache,
  saveLibrarySnapshot,
  saveServiceMatchCache,
} from '@/lib/library-cache';
import {
  applyCandidatePreview,
  countForeignCachedRecords,
  groupTracksByAlbum,
  rankCandidates,
  resetForeignCachedRecords,
} from '@/lib/matcher';
import { chunkArray, filterEligibleTransferRecords } from '@/lib/transfer-helpers';
import {
  resolvePrimaryFlowAction,
  serviceRequiresSessionForSearch,
} from '@/lib/workflow-helpers';
import {
  CandidateTrack,
  LibraryStats,
  RankedCandidate,
  TargetService,
  TargetSession,
  TrackMatchRecord,
  TransferStatus,
  YandexTrack,
} from '@/lib/types';

const SERVICE_LABEL: Record<TargetService, string> = {
  spotify: 'Spotify',
  tidal: 'Tidal',
  apple: 'Apple Music',
  deezer: 'Deezer',
};

const TARGET_SESSIONS_STORAGE_KEY = 'trackmirror_target_sessions_v1';

function saveTargetSessionsToStorage(
  sessions: Partial<Record<TargetService, TargetSession>>
) {
  try {
    window.localStorage.setItem(TARGET_SESSIONS_STORAGE_KEY, JSON.stringify(sessions));
  } catch {
    // ignore storage quota/privacy restrictions
  }
}

function pickBestMatchingFilter(list: TrackMatchRecord[]): TrackFilter {
  if (list.some((r) => r.breakdown.status === 'review')) return 'review';
  if (list.some((r) => r.breakdown.status === 'pending')) return 'pending';
  return 'all';
}

function TrackMirrorWorkbench() {
  const searchParams = useSearchParams();
  const autostart = searchParams.get('autostart') === '1';

  const [activeTab, setActiveTab] = useState<ActiveTab>('matching');
  const [targetService, setTargetService] = useState<TargetService>('spotify');
  const [targetSessions, setTargetSessions] = useState<Partial<Record<TargetService, TargetSession>>>(
    {}
  );
  const [bridgeNotice, setBridgeNotice] = useState<string | null>(null);

  const [records, setRecords] = useState<TrackMatchRecord[]>(() =>
    autostart ? buildDemoLibraryRecords() : []
  );
  const [selectedTrackId, setSelectedTrackId] = useState<string | null>(() => {
    if (!autostart) return null;
    const demo = buildDemoLibraryRecords();
    return demo[0]?.source.id || null;
  });
  const [matchingFilter, setMatchingFilter] = useState<TrackFilter>(
    autostart ? 'review' : 'all'
  );
  const [searchQuery, setSearchQuery] = useState('');

  const [isLoadingLibrary, setIsLoadingLibrary] = useState(false);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [connectedAccount, setConnectedAccount] = useState<{
    uid: string;
    login: string;
    displayName: string;
  } | null>(() =>
    autostart
      ? {
          uid: 'demo-1600',
          login: 'demo_listener',
          displayName: 'Демо-профиль ЯМ',
        }
      : null
  );

  const cacheHydratedRef = useRef(autostart);

  const [isMatching, setIsMatching] = useState(false);
  const [matchProgress, setMatchProgress] = useState({ done: 0, total: 0 });
  const [matchStatusBanner, setMatchStatusBanner] = useState<{
    type: 'warning' | 'error' | 'info';
    text: string;
  } | null>(null);
  const abortMatchingRef = useRef(false);
  const [transferActivity, setTransferActivity] = useState<TransferActivitySnapshot | null>(null);
  const primaryTransferTriggerRef = useRef<(() => void) | null>(null);
  const handleRegisterPrimaryTrigger = useCallback((fn: (() => void) | null) => {
    primaryTransferTriggerRef.current = fn;
  }, []);

  // Hydrate target web sessions from localStorage & sync live across all open TrackMirror tabs
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (cancelled) return;
      try {
        const raw =
          window.localStorage.getItem(TARGET_SESSIONS_STORAGE_KEY) ||
          window.sessionStorage.getItem(TARGET_SESSIONS_STORAGE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw) as Partial<Record<TargetService, TargetSession>>;
        if (parsed && typeof parsed === 'object') {
          setTargetSessions(parsed);
          saveTargetSessionsToStorage(parsed);
        }
      } catch {
        // ignore corrupted storage
      }
    });

    function handleStorageSync(event: StorageEvent) {
      if (event.key !== TARGET_SESSIONS_STORAGE_KEY) return;
      try {
        const parsed = event.newValue
          ? (JSON.parse(event.newValue) as Partial<Record<TargetService, TargetSession>>)
          : {};
        if (parsed && typeof parsed === 'object') {
          setTargetSessions(parsed);
        }
      } catch {
        // ignore corrupted storage payload
      }
    }

    window.addEventListener('storage', handleStorageSync);
    return () => {
      cancelled = true;
      window.removeEventListener('storage', handleStorageSync);
    };
  }, []);

  // Hydrate library & cached matches from IndexedDB on initial mount (non-autostart)
  useEffect(() => {
    if (autostart) return;
    let cancelled = false;

    async function hydrateFromCache() {
      let preferredService: TargetService = 'spotify';
      try {
        const savedSvc = window.localStorage.getItem('trackmirror_target_service');
        if (
          savedSvc === 'spotify' ||
          savedSvc === 'tidal' ||
          savedSvc === 'apple' ||
          savedSvc === 'deezer'
        ) {
          preferredService = savedSvc;
        }
      } catch {
        // ignore storage restrictions
      }

      const lib = await loadLibrarySnapshot();
      if (cancelled) return;

      if (lib && lib.tracks.length > 0) {
        const matchCache = await loadServiceMatchCache(lib.account?.uid, preferredService);
        if (cancelled) return;
        const hydratedRecords = matchCache
          ? mergeTracksWithCache(lib.tracks, matchCache.entries)
          : mergeTracksWithCache(lib.tracks, {});

        setTargetService(preferredService);
        setConnectedAccount(lib.account);
        setRecords(hydratedRecords);
        setMatchingFilter(pickBestMatchingFilter(hydratedRecords));
        const firstReview = hydratedRecords.find((r) => r.breakdown.status === 'review');
        setSelectedTrackId(firstReview?.source.id || hydratedRecords[0]?.source.id || null);
      } else {
        setTargetService(preferredService);
      }

      cacheHydratedRef.current = true;
    }

    void hydrateFromCache();
    return () => {
      cancelled = true;
    };
  }, [autostart]);

  // Persist service match cache whenever records change
  useEffect(() => {
    if (!cacheHydratedRef.current || records.length === 0) return;
    const timer = setTimeout(() => {
      void saveServiceMatchCache(connectedAccount?.uid, targetService, records);
    }, 50);
    return () => clearTimeout(timer);
  }, [records, connectedAccount?.uid, targetService]);

  const handleSelectTargetService = useCallback(
    async (nextService: TargetService) => {
      if (nextService === targetService) return;

      if (records.length > 0) {
        await saveServiceMatchCache(connectedAccount?.uid, targetService, records);
      }

      setTargetService(nextService);
      try {
        window.localStorage.setItem('trackmirror_target_service', nextService);
      } catch {
        // ignore
      }

      if (records.length > 0) {
        const nextCache = await loadServiceMatchCache(connectedAccount?.uid, nextService);
        if (nextCache && Object.keys(nextCache.entries).length > 0) {
          const merged = mergeTracksWithCache(
            records.map((r) => r.source),
            nextCache.entries
          );
          setRecords(merged);
        } else if (connectedAccount?.uid === 'demo-1600') {
          setRecords(buildDemoLibraryRecords());
        } else {
          setRecords(
            mergeTracksWithCache(
              records.map((r) => r.source),
              {}
            )
          );
        }
      }
    },
    [targetService, records, connectedAccount?.uid]
  );

  const handleConnectTargetSession = useCallback(
    async (
      service: TargetService,
      tokenInput: string,
      clientToken?: string | null,
      opts?: { displayName?: string | null; trustedExtension?: boolean }
    ): Promise<{ ok: boolean; displayName?: string; error?: string }> => {
      try {
        const res = await fetch('/api/target/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            service,
            token: tokenInput,
            clientToken,
            ...(opts?.displayName ? { displayName: opts.displayName } : {}),
            ...(opts?.trustedExtension ? { trustedExtension: true } : {}),
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          return { ok: false, error: data?.error || 'Не удалось подтвердить сессию.' };
        }
        const cleanedToken = tokenInput.replace(/^Bearer\s+/i, '').trim();
        const displayName = data.displayName || service;
        setTargetSessions((prev) => {
          const next: Partial<Record<TargetService, TargetSession>> = {
            ...prev,
            [service]: {
              service,
              token: cleanedToken,
              clientToken: clientToken || null,
              userId: data.userId || null,
              countryCode: data.countryCode || 'US',
              displayName,
              connectedAt: new Date().toISOString(),
            },
          };
          saveTargetSessionsToStorage(next);
          return next;
        });
        setMatchStatusBanner(null);
        return { ok: true, displayName };
      } catch {
        return { ok: false, error: 'Ошибка соединения при проверке сессии.' };
      }
    },
    []
  );

  const handleFetchYandexLikes = useCallback(
    async (tokenInput: string) => {
      setIsLoadingLibrary(true);
      setLibraryError(null);
      try {
        const res = await fetch('/api/yandex/likes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tokenInput }),
        });
        const data = await res.json();
        if (!res.ok) {
          setLibraryError(data?.error || 'Не удалось загрузить треки из Яндекс Музыки.');
          return;
        }

        const rawTracks: YandexTrack[] = data.tracks || [];
        const account = data.account || null;

        await saveLibrarySnapshot(account, rawTracks);
        const existingCache = await loadServiceMatchCache(account?.uid, targetService);
        const mergedRecords = mergeTracksWithCache(rawTracks, existingCache?.entries || {});

        cacheHydratedRef.current = true;
        setRecords(mergedRecords);
        setConnectedAccount(account);
        setMatchingFilter(pickBestMatchingFilter(mergedRecords));
        setSelectedTrackId(mergedRecords[0]?.source.id || null);
      } catch {
        setLibraryError('Ошибка соединения с сервером при загрузке Яндекс Музыки.');
      } finally {
        setIsLoadingLibrary(false);
      }
    },
    [targetService]
  );

  const recordsCountRef = useRef(records.length);
  useEffect(() => {
    recordsCountRef.current = records.length;
  }, [records.length]);

  const targetSessionsRef = useRef(targetSessions);
  useEffect(() => {
    targetSessionsRef.current = targetSessions;
  }, [targetSessions]);

  const bridgeSyncedRef = useRef(false);
  const forceBridgeSyncRef = useRef(false);
  const validatedBridgeTokensRef = useRef<
    Partial<Record<TargetService, { token: string; ok: boolean; displayName?: string; checkedAt: number }>>
  >({});

  const handleRequestExtensionSync = useCallback(() => {
    forceBridgeSyncRef.current = true;
    window.postMessage({ type: 'TRACKMIRROR_REQUEST_SESSIONS' }, window.location.origin);
  }, []);

  // Listen for session bridge messages from TrackMirror Chrome/Edge Connector extension
  useEffect(() => {
    function handleBridgeMessage(event: MessageEvent) {
      if (event.origin !== window.location.origin) return;
      if (event.data?.type !== 'TRACKMIRROR_SESSION_BRIDGE') return;

      bridgeSyncedRef.current = true;
      const forceSync = forceBridgeSyncRef.current;
      forceBridgeSyncRef.current = false;

      const payload = event.data.payload || {};
      void (async () => {
        const results: {
          spotify?: { ok: boolean; displayName?: string; error?: string };
          tidal?: { ok: boolean; displayName?: string; error?: string };
          deezer?: { ok: boolean; displayName?: string; error?: string };
          yandex?: { ok: boolean };
        } = {};
        const connectedNames: string[] = [];
        const tasks: Array<Promise<void>> = [];

        const immediateResults: typeof results = {};
        const postAck = (partialResults: typeof results) => {
          if (Object.keys(partialResults).length === 0) return;
          window.postMessage(
            { type: 'TRACKMIRROR_BRIDGE_ACK', results: partialResults },
            window.location.origin
          );
        };

        const verifyOrReuse = (
          svc: 'spotify' | 'tidal' | 'deezer',
          token: string,
          clientToken?: string | null,
          opts?: { displayName?: string | null; trustedExtension?: boolean }
        ) => {
          const cached = validatedBridgeTokensRef.current[svc];
          const existing = targetSessionsRef.current[svc];
          const cleaned = token.replace(/^Bearer\s+/i, '').trim();
          const existingConnectedMs = existing?.connectedAt ? Date.parse(existing.connectedAt) : 0;
          const localFresh =
            Boolean(existing?.token === cleaned) &&
            Number.isFinite(existingConnectedMs) &&
            existingConnectedMs > 0 &&
            Date.now() - existingConnectedMs < 20 * 60 * 1000;
          const freshEnough =
            !forceSync &&
            ((cached &&
              cached.ok &&
              cached.token === cleaned &&
              existing?.token === cleaned &&
              Date.now() - cached.checkedAt < 10 * 60 * 1000) ||
              localFresh);

          if (freshEnough) {
            const label = svc === 'spotify' ? 'Spotify' : svc === 'tidal' ? 'Tidal' : 'Deezer';
            const nextDisplayName =
              (opts?.displayName && existing?.displayName === 'Spotify Web'
                ? opts.displayName
                : existing?.displayName) ||
              cached?.displayName ||
              opts?.displayName ||
              undefined;
            if (
              existing &&
              ((clientToken && !existing.clientToken) ||
                (nextDisplayName && nextDisplayName !== existing.displayName))
            ) {
              setTargetSessions((prev) => {
                const cur = prev[svc];
                if (!cur || cur.token !== cleaned) return prev;
                const next: Partial<Record<TargetService, TargetSession>> = {
                  ...prev,
                  [svc]: {
                    ...cur,
                    clientToken: clientToken || cur.clientToken || null,
                    displayName: nextDisplayName || cur.displayName,
                  },
                };
                saveTargetSessionsToStorage(next);
                return next;
              });
            }
            const okRes = { ok: true, displayName: nextDisplayName };
            results[svc] = okRes;
            immediateResults[svc] = okRes;
            connectedNames.push(label);
            return;
          }

          tasks.push(
            handleConnectTargetSession(svc, token, clientToken, opts).then((r) => {
              results[svc] = r;
              validatedBridgeTokensRef.current[svc] = {
                token: cleaned,
                ok: r.ok,
                displayName: r.displayName,
                checkedAt: Date.now(),
              };
              if (r.ok) {
                const label = svc === 'spotify' ? 'Spotify' : svc === 'tidal' ? 'Tidal' : 'Deezer';
                connectedNames.push(label);
              }
              postAck({ [svc]: r });
            })
          );
        };

        if (payload.spotify?.token) {
          verifyOrReuse('spotify', payload.spotify.token, payload.spotify.clientToken || null, {
            displayName: payload.spotify.displayName || null,
            trustedExtension: Boolean(payload.spotify.trustedExtension),
          });
        }
        if (payload.tidal?.token) {
          verifyOrReuse('tidal', payload.tidal.token, payload.tidal.clientToken);
        }
        if (payload.deezer?.token) {
          verifyOrReuse('deezer', payload.deezer.token);
        }
        if (payload.yandex?.token) {
          results.yandex = { ok: true };
          immediateResults.yandex = { ok: true };
          if (recordsCountRef.current === 0) {
            tasks.push(handleFetchYandexLikes(payload.yandex.token));
          }
        }

        postAck(immediateResults);

        await Promise.all(tasks);

        if (connectedNames.length > 0) {
          setBridgeNotice(`Автоподключено: ${connectedNames.join(', ')}`);
        }

        postAck(results);
      })();
    }

    window.addEventListener('message', handleBridgeMessage);
    const pullTimer = window.setTimeout(() => {
      if (!bridgeSyncedRef.current) {
        window.postMessage({ type: 'TRACKMIRROR_REQUEST_SESSIONS' }, window.location.origin);
      }
    }, 450);

    return () => {
      window.clearTimeout(pullTimer);
      window.removeEventListener('message', handleBridgeMessage);
    };
  }, [handleConnectTargetSession, handleFetchYandexLikes]);

  const handleLoadDemo = useCallback(() => {
    const demo = buildDemoLibraryRecords();
    const demoAccount = {
      uid: 'demo-1600',
      login: 'demo_listener',
      displayName: 'Демо-профиль ЯМ',
    };
    cacheHydratedRef.current = true;
    setRecords(demo);
    setMatchingFilter(pickBestMatchingFilter(demo));
    setSelectedTrackId(demo.find((d) => d.breakdown.status === 'review')?.source.id || demo[0]?.source.id || null);
    setConnectedAccount(demoAccount);
    setLibraryError(null);
    void saveLibrarySnapshot(
      demoAccount,
      demo.map((d) => d.source)
    );
  }, []);

  const stats: LibraryStats & { cachedCount: number; autoMissingCount: number } = useMemo(() => {
    let available = 0;
    let unavailable = 0;
    let exact = 0;
    let review = 0;
    let missing = 0;
    let pending = 0;
    let cachedCount = 0;
    let autoMissingCount = 0;

    for (const r of records) {
      if (r.source.available) available++;
      else unavailable++;

      if (r.breakdown.status === 'exact') exact++;
      else if (r.breakdown.status === 'review') review++;
      else if (r.breakdown.status === 'missing') {
        missing++;
        if (r.userDecision !== 'rejected' && !r.manualOverride) {
          autoMissingCount++;
        }
      } else {
        pending++;
      }

      if (r.breakdown.status !== 'pending' || r.manualOverride) {
        cachedCount++;
      }
    }

    return {
      total: records.length,
      available,
      unavailable,
      exact,
      review,
      missing,
      pending,
      cachedCount,
      autoMissingCount,
    };
  }, [records]);

  const currentFilteredRecords = useMemo(
    () => filterTrackRecords(records, matchingFilter, searchQuery),
    [records, matchingFilter, searchQuery]
  );

  const selectedRecord = useMemo(
    () => records.find((r) => r.source.id === selectedTrackId) || null,
    [records, selectedTrackId]
  );

  const selectedQueueIndex = useMemo(() => {
    if (!selectedTrackId) return -1;
    return currentFilteredRecords.findIndex((r) => r.source.id === selectedTrackId);
  }, [currentFilteredRecords, selectedTrackId]);

  const queueCounterText =
    selectedQueueIndex >= 0
      ? `${selectedQueueIndex + 1} из ${currentFilteredRecords.length}`
      : null;

  function handleNavigateQueue(dir: -1 | 1) {
    if (currentFilteredRecords.length === 0) return;
    if (selectedQueueIndex < 0) {
      setSelectedTrackId(currentFilteredRecords[0].source.id);
      return;
    }
    const nextIdx = Math.max(
      0,
      Math.min(currentFilteredRecords.length - 1, selectedQueueIndex + dir)
    );
    setSelectedTrackId(currentFilteredRecords[nextIdx].source.id);
  }

  function findNextAfterResolution(resolvedId: string): string | null {
    const idx = currentFilteredRecords.findIndex((r) => r.source.id === resolvedId);
    if (idx === -1) return currentFilteredRecords[0]?.source.id || null;
    if (idx + 1 < currentFilteredRecords.length) {
      return currentFilteredRecords[idx + 1].source.id;
    }
    if (idx - 1 >= 0) {
      return currentFilteredRecords[idx - 1].source.id;
    }
    return null;
  }

  async function waitWithAbortCountdown(waitMs: number, reasonPrefix: string): Promise<boolean> {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (abortMatchingRef.current) return false;
      const remainSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      setMatchStatusBanner({
        type: 'warning',
        text: `${reasonPrefix}: повтор через ${remainSec}с…`,
      });
      await new Promise((r) => setTimeout(r, Math.min(500, Math.max(100, deadline - Date.now()))));
    }
    return !abortMatchingRef.current;
  }

  async function runBatchMatching(
    mode: 'pending' | 'missing' | 'all',
    overrideRecords?: TrackMatchRecord[]
  ): Promise<TrackMatchRecord[] | null> {
    const sourceRecords = overrideRecords || records;
    if (sourceRecords.length === 0) return sourceRecords;

    const activeTargetSession = targetSessions[targetService];
    if ((targetService === 'spotify' || targetService === 'tidal') && !activeTargetSession) {
      const lbl = SERVICE_LABEL[targetService];
      setMatchStatusBanner({
        type: 'error',
        text: `Подключите ${lbl} на шаге 2, чтобы искать совпадения в ${lbl}.`,
      });
      return null;
    }

    let targets: TrackMatchRecord[] = [];
    if (mode === 'pending') {
      targets = sourceRecords.filter((r) => r.breakdown.status === 'pending' && !r.manualOverride);
    } else if (mode === 'missing') {
      targets = sourceRecords.filter(
        (r) =>
          r.breakdown.status === 'missing' &&
          r.userDecision !== 'rejected' &&
          !r.manualOverride
      );
    } else {
      targets = sourceRecords.filter((r) => !r.manualOverride);
    }

    if (targets.length === 0) return sourceRecords;

    const groupedTargets = groupTracksByAlbum(targets);
    let workingRecords = [...sourceRecords];

    abortMatchingRef.current = false;
    setIsMatching(true);
    setMatchStatusBanner(null);
    setMatchProgress({ done: 0, total: groupedTargets.length });

    const chunkSize = targetService === 'tidal' ? 8 : targetService === 'spotify' ? 10 : 12;
    const batches = chunkArray(groupedTargets, chunkSize);
    const workerCount = Math.min(batches.length, targetService === 'tidal' ? 2 : 3);

    let processed = 0;
    let abortedDueToLimitOrAuth = false;
    let nextBatchIdx = 0;
    let activeRateLimitGate: Promise<boolean> | null = null;

    const coordinatePause = async (waitMs: number, reasonPrefix: string): Promise<boolean> => {
      if (!activeRateLimitGate) {
        activeRateLimitGate = waitWithAbortCountdown(waitMs, reasonPrefix).finally(() => {
          activeRateLimitGate = null;
        });
      }
      return activeRateLimitGate;
    };

    const runWorker = async () => {
      while (!abortMatchingRef.current && !abortedDueToLimitOrAuth) {
        if (activeRateLimitGate) {
          const ok = await activeRateLimitGate;
          if (!ok || abortMatchingRef.current || abortedDueToLimitOrAuth) break;
        }

        const batchIdx = nextBatchIdx;
        nextBatchIdx++;
        if (batchIdx >= batches.length) break;

        let pendingBatch = batches[batchIdx];
        let attempt = 0;
        const maxRetries = 3;

        while (pendingBatch.length > 0 && !abortMatchingRef.current && !abortedDueToLimitOrAuth) {
          if (activeRateLimitGate) {
            const ok = await activeRateLimitGate;
            if (!ok || abortMatchingRef.current || abortedDueToLimitOrAuth) break;
          }

          try {
            const res = await fetch('/api/match', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                tracks: pendingBatch.map((b) => b.source),
                resolveOdesli: !activeTargetSession,
                targetService,
                targetAuth: activeTargetSession
                  ? {
                      token: activeTargetSession.token,
                      clientToken: activeTargetSession.clientToken,
                      countryCode: activeTargetSession.countryCode,
                    }
                  : undefined,
              }),
            });

            if (!res.ok) {
              if (res.status === 429 && attempt < maxRetries) {
                attempt++;
                const retrySec = Number(res.headers.get('retry-after')) || 4;
                const ok = await coordinatePause(
                  Math.min(15000, Math.max(2500, retrySec * 1000)),
                  'Пауза API (лимит запросов)'
                );
                if (!ok) break;
                setMatchStatusBanner(null);
                continue;
              }
              setMatchStatusBanner({
                type: 'warning',
                text: `Сервер сверки вернул ошибку (${res.status}). Остальные треки сохранены без пометки «Не найден».`,
              });
              abortedDueToLimitOrAuth = true;
              break;
            }

            const data = await res.json();
            const batchResults: Array<{
              trackId: string;
              ranked: RankedCandidate[];
              skipped?: boolean;
            }> = data?.results || [];

            const completedItems = batchResults.filter((item) => !item.skipped);
            const skippedSet = new Set(
              batchResults.filter((item) => item.skipped).map((item) => item.trackId)
            );

            if (completedItems.length > 0) {
              const enrichedMap = new Map<string, RankedCandidate[]>();

              await Promise.all(
                completedItems.map(async (item) => {
                  const sourceTrack = pendingBatch.find((b) => b.source.id === item.trackId)?.source;
                  if (!sourceTrack || item.ranked.length === 0) {
                    enrichedMap.set(item.trackId, item.ranked);
                    return;
                  }

                  const topCand = item.ranked[0];
                  const secondCand = item.ranked[1];
                  const scoreGap = topCand
                    ? topCand.breakdown.totalScore - (secondCand?.breakdown.totalScore || 0)
                    : 0;
                  const isClearExact = Boolean(
                    topCand &&
                      topCand.breakdown.status === 'exact' &&
                      topCand.breakdown.totalScore >= 90 &&
                      (!secondCand || scoreGap >= 12)
                  );
                  const isObviousMiss = Boolean(topCand && topCand.breakdown.totalScore < 45);
                  const coverCandidates =
                    !sourceTrack.coverUrl || isObviousMiss
                      ? []
                      : isClearExact
                        ? item.ranked.slice(0, 1)
                        : item.ranked.slice(0, 3);

                  const coverScores: Record<string, number | null> = {};
                  if (coverCandidates.length > 0) {
                    await Promise.all(
                      coverCandidates.map(async (rc) => {
                        coverScores[rc.candidate.id] = await computeCoverSimilarity(
                          sourceTrack.coverUrl,
                          rc.candidate.coverUrl
                        );
                      })
                    );
                  }

                  const reranked = rankCandidates(
                    sourceTrack,
                    item.ranked.map((r) => r.candidate),
                    coverScores
                  );
                  enrichedMap.set(item.trackId, reranked);
                })
              );

              const applyMatchUpdates = (list: TrackMatchRecord[]) =>
                list.map((rec) => {
                  if (!enrichedMap.has(rec.source.id)) return rec;
                  const updatedRanked = enrichedMap.get(rec.source.id) || [];
                  const rejectedSet = new Set(rec.rejectedCandidateIds || []);
                  const filteredRanked = updatedRanked.filter(
                    (r) => !rejectedSet.has(r.candidate.id)
                  );
                  const best = filteredRanked[0] || null;
                  return {
                    ...rec,
                    bestMatch: best ? best.candidate : null,
                    breakdown: best
                      ? best.breakdown
                      : {
                          ...rec.breakdown,
                          status: 'missing' as const,
                          totalScore: 0,
                          warnings: ['Совпадения на выбранном сервисе не найдены'],
                        },
                    alternatives: filteredRanked,
                    userDecision: null,
                  };
                });

              workingRecords = applyMatchUpdates(workingRecords);
              setRecords((prev) => applyMatchUpdates(prev));

              processed += completedItems.length;
              setMatchProgress({ done: processed, total: groupedTargets.length });
            }

            if (data?.authError) {
              setMatchStatusBanner({
                type: 'error',
                text: data.authError,
              });
              abortedDueToLimitOrAuth = true;
              break;
            }

            if (data?.rateLimited || skippedSet.size > 0) {
              const remainingSkipped = pendingBatch.filter((b) => skippedSet.has(b.source.id));
              if (remainingSkipped.length > 0 && attempt < maxRetries) {
                attempt++;
                const baseDelay = Math.max(3000, Math.min(data?.retryAfterMs || 4000, 10000));
                const waitMs = Math.min(12000, Math.round(baseDelay * Math.pow(1.3, attempt - 1)));
                const ok = await coordinatePause(waitMs, 'Пауза API (лимит запросов)');
                if (!ok) break;
                setMatchStatusBanner(null);
                pendingBatch = remainingSkipped;
                continue;
              } else {
                setMatchStatusBanner({
                  type: 'warning',
                  text: `Достигнут временный лимит запросов ${targetLabel}. Непроверенные треки сохранены — подождите 20–30 сек и продолжите.`,
                });
                abortedDueToLimitOrAuth = true;
                break;
              }
            }

            pendingBatch = [];
          } catch {
            if (attempt < maxRetries) {
              attempt++;
              const ok = await coordinatePause(2500, 'Сбой сети при сверке');
              if (!ok) break;
              setMatchStatusBanner(null);
              continue;
            }
            setMatchStatusBanner({
              type: 'warning',
              text: 'Сетевая ошибка при сверке пакета. Остальные треки сохранены без потери статуса.',
            });
            abortedDueToLimitOrAuth = true;
            break;
          }
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

    setIsMatching(false);
    if (processed > 0) {
      setMatchingFilter((prev) => {
        if (prev === 'pending') {
          return workingRecords.some((r) => r.breakdown.status === 'review') ? 'review' : 'all';
        }
        return prev;
      });
    }
    if (abortMatchingRef.current || abortedDueToLimitOrAuth) {
      return null;
    }
    return workingRecords;
  }

  function handleConfirmMatch(trackId: string) {
    const nextId =
      activeTab === 'matching' && matchingFilter === 'review'
        ? findNextAfterResolution(trackId)
        : null;

    setRecords((prev) =>
      prev.map((rec) => {
        if (rec.source.id !== trackId || !rec.bestMatch) return rec;
        const reasons = rec.breakdown.reasons.includes('Подтверждено вручную (1-в-1)')
          ? rec.breakdown.reasons
          : [...rec.breakdown.reasons, 'Подтверждено вручную (1-в-1)'];
        return {
          ...rec,
          breakdown: {
            ...rec.breakdown,
            status: 'exact',
            reasons,
          },
          manualOverride: true,
          userDecision: 'confirmed',
        };
      })
    );

    if (nextId) {
      setSelectedTrackId(nextId);
    }
  }

  function handleRejectMatch(trackId: string) {
    const nextId =
      activeTab === 'matching' && matchingFilter === 'review'
        ? findNextAfterResolution(trackId)
        : null;

    setRecords((prev) =>
      prev.map((rec) => {
        if (rec.source.id !== trackId) return rec;
        const rejectedIds = new Set(rec.rejectedCandidateIds || []);
        if (rec.bestMatch?.id) rejectedIds.add(rec.bestMatch.id);
        return {
          ...rec,
          bestMatch: null,
          breakdown: {
            titleScore: 0,
            artistScore: 0,
            versionScore: 0,
            albumReleaseScore: 0,
            durationScore: 0,
            coverVisualScore: null,
            totalScore: 0,
            status: 'missing',
            reasons: [],
            warnings: ['Отброшено вручную — перенесено в «Не найдены»'],
          },
          rejectedCandidateIds: Array.from(rejectedIds),
          manualOverride: true,
          userDecision: 'rejected',
        };
      })
    );

    if (nextId) {
      setSelectedTrackId(nextId);
    }
  }

  function handleSelectCandidate(trackId: string, candidate: CandidateTrack) {
    setRecords((prev) =>
      prev.map((rec) => {
        if (rec.source.id !== trackId) return rec;
        const nextPreview = applyCandidatePreview(rec.source, rec.alternatives, candidate);
        return {
          ...rec,
          ...nextPreview,
        };
      })
    );
  }

  function handleUpdateAlternatives(trackId: string, ranked: RankedCandidate[]) {
    setRecords((prev) =>
      prev.map((rec) => {
        if (rec.source.id !== trackId) return rec;
        const best = ranked[0] || null;
        return {
          ...rec,
          bestMatch: best ? best.candidate : rec.bestMatch,
          breakdown: best ? best.breakdown : rec.breakdown,
          alternatives: ranked,
          manualOverride: false,
          userDecision: null,
        };
      })
    );
  }

  function handleUpdateLinks(trackId: string, links: CandidateTrack['platformLinks']) {
    setRecords((prev) =>
      prev.map((rec) => {
        if (rec.source.id !== trackId || !rec.bestMatch) return rec;
        return {
          ...rec,
          bestMatch: {
            ...rec.bestMatch,
            platformLinks: links,
          },
        };
      })
    );
  }

  const handleSetTransferStatus = useCallback((trackId: string, status: TransferStatus) => {
    setRecords((prev) =>
      prev.map((rec) => (rec.source.id === trackId ? { ...rec, transferStatus: status } : rec))
    );
  }, []);

  const handleBatchSetTransferStatuses = useCallback(
    (updates: Array<{ trackId: string; status: TransferStatus }>) => {
      if (updates.length === 0) return;
      const statusMap = new Map(updates.map((u) => [u.trackId, u.status]));
      setRecords((prev) =>
        prev.map((rec) => {
          const nextStatus = statusMap.get(rec.source.id);
          return nextStatus ? { ...rec, transferStatus: nextStatus } : rec;
        })
      );
    },
    []
  );

  const handleResetTransferStatuses = useCallback(() => {
    setRecords((prev) => prev.map((rec) => ({ ...rec, transferStatus: 'pending' })));
  }, []);

  async function handleClearServiceCache() {
    await clearServiceMatchCache(connectedAccount?.uid, targetService);
    setRecords((prev) => mergeTracksWithCache(prev.map((r) => r.source), {}));
    setMatchingFilter('pending');
  }

  function handleResetForeignCache(andRematch: boolean) {
    const cleaned = resetForeignCachedRecords(records, targetService);
    setRecords(cleaned);
    if (andRematch) {
      setMatchingFilter('pending');
      void runBatchMatching('pending', cleaned);
    }
  }

  function handleTabChange(nextTab: ActiveTab) {
    setActiveTab(nextTab);
    if (nextTab === 'matching') {
      if (stats.review > 0) {
        setMatchingFilter('review');
        const firstReview = records.find((r) => r.breakdown.status === 'review');
        if (firstReview) setSelectedTrackId(firstReview.source.id);
      } else if (stats.pending > 0) {
        setMatchingFilter('pending');
      } else {
        setMatchingFilter('all');
      }
    }
  }

  function handleStartReviewQueue() {
    setActiveTab('matching');
    setMatchingFilter('review');
    const firstReview = records.find((r) => r.breakdown.status === 'review');
    if (firstReview) setSelectedTrackId(firstReview.source.id);
  }

  const activeSession = targetSessions[targetService] || null;
  const targetLabel = SERVICE_LABEL[targetService];
  const foreignCachedCount = useMemo(
    () =>
      connectedAccount?.uid === 'demo-1600'
        ? 0
        : countForeignCachedRecords(records, targetService),
    [records, targetService, connectedAccount?.uid]
  );

  const eligibleAll = useMemo(
    () =>
      filterEligibleTransferRecords(records, {
        onlyConfirmedExact: true,
        preserveOldestFirst: true,
        mode: 'all',
      }),
    [records]
  );

  const remainingTransferCount = useMemo(
    () =>
      filterEligibleTransferRecords(records, {
        onlyConfirmedExact: true,
        preserveOldestFirst: true,
        mode: 'remaining',
      }).length,
    [records]
  );

  const doneTransferCount = useMemo(
    () =>
      eligibleAll.filter(
        (r) =>
          r.transferStatus === 'transferred' ||
          r.transferStatus === 'reliked' ||
          r.transferStatus === 'skipped'
      ).length,
    [eligibleAll]
  );

  const isTransferring = Boolean(transferActivity?.isTransferring);
  const isClearingLikes = Boolean(transferActivity?.isClearingLikes);
  const isBusy = isMatching || isTransferring || isClearingLikes;

  const primaryFlow = useMemo(
    () =>
      resolvePrimaryFlowAction({
        activeTab,
        hasLibrary: records.length > 0,
        targetService,
        hasTargetSession: Boolean(activeSession),
        pendingCount: stats.pending,
        exactCount: stats.exact,
        eligibleCount: eligibleAll.length,
        remainingTransferCount,
        doneTransferCount,
        isMatching,
        isTransferring,
        isClearingLikes,
      }),
    [
      activeTab,
      records.length,
      targetService,
      activeSession,
      stats.pending,
      stats.exact,
      eligibleAll.length,
      remainingTransferCount,
      doneTransferCount,
      isMatching,
      isTransferring,
      isClearingLikes,
    ]
  );

  const topBarPrimaryLabel =
    primaryFlow.kind === 'running'
      ? isMatching
        ? 'Остановить сверку'
        : 'Остановить'
      : primaryFlow.kind === 'connect_yandex'
        ? 'Подключить ЯМ'
        : primaryFlow.kind === 'connect_target'
          ? `Войти в ${targetLabel}`
          : primaryFlow.kind === 'match_pending'
            ? `Начать сверку (${stats.pending})`
            : primaryFlow.kind === 'go_to_transfer'
              ? `К переносу (${stats.exact})`
              : primaryFlow.kind === 'export_only'
                ? 'Открыть бэкап'
                : primaryFlow.kind === 'all_done'
                  ? 'Перенесено ✓'
                  : primaryFlow.kind === 'transfer_remaining'
                    ? `Доперенести (${remainingTransferCount})`
                    : `Перенести (${eligibleAll.length})`;

  function handlePrimaryTopBarAction() {
    if (primaryFlow.kind === 'running') {
      if (isMatching) {
        abortMatchingRef.current = true;
      } else {
        primaryTransferTriggerRef.current?.();
      }
      return;
    }
    if (primaryFlow.kind === 'connect_yandex') {
      setActiveTab('matching');
      window.setTimeout(() => {
        document.getElementById('yandex-token-input')?.focus();
      }, 40);
      return;
    }
    if (primaryFlow.kind === 'connect_target') {
      setActiveTab('matching');
      return;
    }
    if (primaryFlow.kind === 'match_pending') {
      setActiveTab('matching');
      void runBatchMatching('pending');
      return;
    }
    if (primaryFlow.kind === 'go_to_transfer') {
      setActiveTab('transfer');
      return;
    }
    if (primaryFlow.kind === 'export_only') {
      setActiveTab('export');
      return;
    }
    setActiveTab('transfer');
    primaryTransferTriggerRef.current?.();
  }

  const matchPct =
    matchProgress.total > 0
      ? Math.min(100, Math.round((matchProgress.done / matchProgress.total) * 100))
      : 0;

  return (
    <div className="min-h-screen flex flex-col">
      <TopBar
        activeTab={activeTab}
        onSelectTab={handleTabChange}
        totalTracks={records.length}
        reviewCount={stats.review}
        exactCount={stats.exact}
        primaryLabel={topBarPrimaryLabel}
        primaryDisabled={primaryFlow.disabled}
        isBusy={isBusy}
        onPrimaryAction={handlePrimaryTopBarAction}
      />

      <main className="flex-1 max-w-[1320px] w-full mx-auto px-4 sm:px-6 py-6 space-y-5">
        {bridgeNotice && (
          <div className="px-4 py-2.5 rounded-md border border-emerald-500/30 bg-emerald-950/25 text-xs text-emerald-300 flex items-center justify-between gap-3">
            <span className="inline-flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>{bridgeNotice}</span>
            </span>
            <button
              type="button"
              onClick={() => setBridgeNotice(null)}
              className="text-zinc-400 hover:text-zinc-200"
            >
              Скрыть
            </button>
          </div>
        )}

        {/* Background Transfer / Clear Progress Strip when viewing other tabs */}
        {records.length > 0 &&
          activeTab !== 'transfer' &&
          transferActivity &&
          (transferActivity.isTransferring ||
            transferActivity.isClearingLikes ||
            transferActivity.stoppedOnError) && (
            <div
              role="status"
              className={`px-4 py-2.5 rounded-lg border text-xs flex flex-wrap items-center justify-between gap-3 ${
                transferActivity.stoppedOnError
                  ? 'border-red-500/40 bg-red-950/25 text-red-200'
                  : 'border-amber-400/35 bg-amber-950/20 text-amber-100'
              }`}
            >
              <div className="flex flex-wrap items-center gap-2.5 font-mono tabular-nums">
                {transferActivity.isClearingLikes ? (
                  <span>
                    Очистка лайков {transferActivity.serviceLabel}: {transferActivity.clearDone} /{' '}
                    {transferActivity.clearTotal}
                  </span>
                ) : transferActivity.stoppedOnError ? (
                  <span>
                    Перенос в {transferActivity.serviceLabel} приостановлен на ошибке (
                    {transferActivity.done} / {transferActivity.total})
                  </span>
                ) : (
                  <span>
                    Идёт перенос в {transferActivity.serviceLabel}: {transferActivity.done} /{' '}
                    {transferActivity.total}
                    {transferActivity.currentTrackLabel
                      ? ` · ${transferActivity.currentTrackLabel}`
                      : ''}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => setActiveTab('transfer')}
                className="px-3 py-1 rounded bg-amber-400 text-zinc-950 font-semibold hover:bg-amber-300 shrink-0"
              >
                Вернуться к переносу →
              </button>
            </div>
          )}

        {/* TAB 1 (Default): Setup & Track Matching (Сверка) */}
        {activeTab === 'matching' && (
          <div className="space-y-6">
            <div className="space-y-1">
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-zinc-100 [text-wrap:balance]">
                Перенос лайков Яндекс Музыки без потерь
              </h1>
              <p className="text-sm text-zinc-400">
                Сначала подключите аккаунты и выполните сверку треков 1-в-1, а затем перейдите на
                вкладку «Перенос».
              </p>
            </div>

            <section className="border border-white/10 bg-[#12141A] rounded-lg p-5 sm:p-6 space-y-6">
              <TokenConnectPanel
                isLoading={isLoadingLibrary}
                errorMessage={libraryError}
                connectedAccount={connectedAccount}
                totalTracks={records.length}
                onSubmitToken={handleFetchYandexLikes}
                onLoadDemo={handleLoadDemo}
                hasLibrary={records.length > 0}
              />

              <div className="pt-5 border-t border-white/10">
                <TargetConnectPanel
                  targetService={targetService}
                  onChangeTargetService={(svc) => void handleSelectTargetService(svc)}
                  targetSessions={targetSessions}
                  onConnectTargetSession={handleConnectTargetSession}
                  onDisconnectTargetSession={(svc) => {
                    delete validatedBridgeTokensRef.current[svc];
                    setTargetSessions((prev) => {
                      const next = { ...prev };
                      delete next[svc];
                      saveTargetSessionsToStorage(next);
                      return next;
                    });
                  }}
                  onRequestExtensionSync={handleRequestExtensionSync}
                  onGoToExport={() => setActiveTab('export')}
                  disabled={isBusy}
                />
              </div>

              {records.length > 0 && (
                <div className="pt-5 border-t border-white/10 space-y-4">
                  <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                    <div className="space-y-1">
                      <h2 className="text-base font-semibold text-zinc-100">
                        3. Сверка треков (1-в-1)
                      </h2>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400 font-mono tabular-nums">
                        {stats.pending > 0 && (
                          <>
                            <span className="text-zinc-200">Не сверено: {stats.pending}</span>
                            <span aria-hidden="true">·</span>
                          </>
                        )}
                        <span className="text-emerald-400">Готово 1-в-1: {stats.exact}</span>
                        <span aria-hidden="true">·</span>
                        <span className={stats.review > 0 ? 'text-amber-300' : 'text-zinc-400'}>
                          Спорных: {stats.review}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>Не найдено: {stats.missing}</span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                      {isMatching ? (
                        <button
                          type="button"
                          onClick={() => {
                            abortMatchingRef.current = true;
                          }}
                          className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold rounded-md bg-red-500 text-white hover:bg-red-400 whitespace-nowrap"
                        >
                          <Pause className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>Остановить сверку</span>
                        </button>
                      ) : stats.pending > 0 ? (
                        <>
                          <button
                            type="button"
                            onClick={() => void runBatchMatching('pending')}
                            disabled={
                              serviceRequiresSessionForSearch(targetService) && !activeSession
                            }
                            className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold rounded-md bg-amber-400 text-zinc-950 hover:bg-amber-300 disabled:opacity-45 transition-colors whitespace-nowrap"
                          >
                            <Play className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Начать сверку ({stats.pending})</span>
                          </button>

                          {stats.exact > 0 && targetService !== 'apple' && (
                            <button
                              type="button"
                              onClick={() => setActiveTab('transfer')}
                              className="inline-flex items-center gap-1.5 px-3.5 py-2.5 text-xs font-medium rounded-md border border-white/15 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 whitespace-nowrap"
                            >
                              <span>К переносу ({stats.exact})</span>
                              <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          )}
                        </>
                      ) : (
                        <>
                          {stats.autoMissingCount > 0 && (
                            <button
                              type="button"
                              onClick={() => void runBatchMatching('missing')}
                              disabled={
                                serviceRequiresSessionForSearch(targetService) && !activeSession
                              }
                              className="inline-flex items-center gap-1.5 px-3.5 py-2.5 text-xs font-medium rounded-md border border-white/15 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 disabled:opacity-45 whitespace-nowrap"
                            >
                              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>Доискать ({stats.autoMissingCount})</span>
                            </button>
                          )}

                          {targetService === 'apple' ? (
                            <button
                              type="button"
                              onClick={() => setActiveTab('export')}
                              className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold rounded-md bg-emerald-500 text-zinc-950 hover:bg-emerald-400 whitespace-nowrap"
                            >
                              <span>Открыть бэкап ({stats.exact})</span>
                              <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setActiveTab('transfer')}
                              className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold rounded-md bg-emerald-500 text-zinc-950 hover:bg-emerald-400 whitespace-nowrap"
                            >
                              <span>Перейти к переносу ({stats.exact})</span>
                              <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>

                  {serviceRequiresSessionForSearch(targetService) && !activeSession && (
                    <p className="text-xs text-amber-300">
                      Для сверки по каталогу {targetLabel} сначала подключите аккаунт {targetLabel} на
                      шаге 2.
                    </p>
                  )}

                  {foreignCachedCount > 0 && (
                    <div
                      role="status"
                      className="p-3 rounded-md border border-white/15 bg-[#0B0C10] flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
                    >
                      <div className="flex items-start gap-2 text-zinc-300">
                        <AlertTriangle
                          className="w-4 h-4 text-amber-400 shrink-0 mt-0.5"
                          aria-hidden="true"
                        />
                        <span>
                          В кэше {targetLabel} осталось{' '}
                          <strong className="text-amber-300">{foreignCachedCount}</strong> совпадений
                          из чужого каталога (например, Deezer).
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={isMatching}
                          onClick={() => handleResetForeignCache(false)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-white/15 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>Очистить чужой кэш</span>
                        </button>
                        {activeSession && (
                          <button
                            type="button"
                            disabled={isMatching}
                            onClick={() => handleResetForeignCache(true)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-amber-400 text-zinc-950 hover:bg-amber-300 font-semibold disabled:opacity-50"
                          >
                            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Перепроверить в {targetLabel}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {isMatching && (
                    <div className="p-3.5 rounded-md border border-white/10 bg-[#0B0C10] space-y-2 text-xs font-mono tabular-nums">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-zinc-200">
                          Сверка в {targetLabel}: {matchProgress.done} / {matchProgress.total} (
                          {matchPct}%)
                        </span>
                      </div>
                      <div className="w-full h-1.5 rounded bg-zinc-800 overflow-hidden">
                        <div
                          className="h-full bg-amber-400 transition-all duration-200"
                          style={{ width: `${matchPct}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {matchStatusBanner && (
                    <div
                      role="status"
                      className={`p-3.5 rounded-md border text-xs flex items-center justify-between gap-3 ${
                        matchStatusBanner.type === 'error'
                          ? 'border-red-500/40 bg-red-950/30 text-red-200'
                          : 'border-amber-400/40 bg-amber-950/25 text-amber-200'
                      }`}
                    >
                      <span>{matchStatusBanner.text}</span>
                      <button
                        type="button"
                        onClick={() => setMatchStatusBanner(null)}
                        className="text-zinc-400 hover:text-zinc-100 shrink-0"
                      >
                        Скрыть
                      </button>
                    </div>
                  )}
                </div>
              )}
            </section>

            {records.length > 0 && (
              <div
                className={`grid gap-5 items-start ${
                  selectedRecord ? 'grid-cols-1 lg:grid-cols-12' : 'grid-cols-1'
                }`}
              >
                <div className={selectedRecord ? 'lg:col-span-7 xl:col-span-8 min-w-0' : 'min-w-0'}>
                  <TrackTable
                    mode="matching"
                    records={records}
                    selectedTrackId={selectedTrackId}
                    onSelectTrack={(id) =>
                      setSelectedTrackId((prev) => (prev === id ? null : id))
                    }
                    onConfirmMatch={handleConfirmMatch}
                    onRejectMatch={handleRejectMatch}
                    activeFilter={matchingFilter}
                    onChangeFilter={setMatchingFilter}
                    searchQuery={searchQuery}
                    onChangeSearch={setSearchQuery}
                    compact={Boolean(selectedRecord)}
                    targetService={targetService}
                  />
                </div>

                {selectedRecord && (
                  <div className="lg:col-span-5 xl:col-span-4 min-w-0">
                    <TrackInspector
                      key={selectedRecord.source.id}
                      record={selectedRecord}
                      targetService={targetService}
                      isDemoMode={connectedAccount?.uid === 'demo-1600'}
                      targetAuth={
                        activeSession
                          ? {
                              token: activeSession.token,
                              clientToken: activeSession.clientToken,
                              countryCode: activeSession.countryCode,
                            }
                          : null
                      }
                      queueCounterText={queueCounterText}
                      onNavigateQueue={handleNavigateQueue}
                      onClose={() => setSelectedTrackId(null)}
                      onConfirmMatch={handleConfirmMatch}
                      onRejectMatch={handleRejectMatch}
                      onSelectCandidate={handleSelectCandidate}
                      onUpdateAlternatives={handleUpdateAlternatives}
                      onUpdateLinks={handleUpdateLinks}
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* TAB 2: Dedicated Transfer Tab (kept mounted when library loaded so background transfer stays alive) */}
        <div className={activeTab === 'transfer' ? 'space-y-6' : 'hidden'}>
          {records.length === 0 ? (
            <section className="border border-white/10 bg-[#12141A] rounded-lg p-8 text-center space-y-3">
              <h2 className="text-base font-semibold text-zinc-200">
                Сначала подключите Яндекс Музыку и выполните сверку
              </h2>
              <p className="text-sm text-zinc-400 max-w-md mx-auto">
                Подберите совпадения 1-в-1 на вкладке «Сверка» — после этого можно будет запустить
                перенос по порядку.
              </p>
              <div className="pt-2 flex items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => setActiveTab('matching')}
                  className="px-4 py-2 text-xs font-semibold rounded-md bg-amber-400 text-zinc-950 hover:bg-amber-300"
                >
                  Перейти к сверке
                </button>
                <button
                  type="button"
                  onClick={handleLoadDemo}
                  className="px-4 py-2 text-xs font-medium rounded-md border border-white/15 bg-zinc-900 text-zinc-200 hover:bg-zinc-800"
                >
                  Открыть демо
                </button>
              </div>
            </section>
          ) : (
            <TargetTransferPanel
              records={records}
              hasLibrary={records.length > 0}
              targetService={targetService}
              onChangeTargetService={(svc) => void handleSelectTargetService(svc)}
              targetSessions={targetSessions}
              onConnectTargetSession={handleConnectTargetSession}
              onDisconnectTargetSession={(svc) => {
                delete validatedBridgeTokensRef.current[svc];
                setTargetSessions((prev) => {
                  const next = { ...prev };
                  delete next[svc];
                  saveTargetSessionsToStorage(next);
                  return next;
                });
              }}
              onSetTransferStatus={handleSetTransferStatus}
              onBatchSetTransferStatuses={handleBatchSetTransferStatuses}
              onResetTransferStatuses={handleResetTransferStatuses}
              onGoToMatching={() => setActiveTab('matching')}
              onGoToReview={handleStartReviewQueue}
              onGoToExport={() => setActiveTab('export')}
              onRequestExtensionSync={handleRequestExtensionSync}
              onTransferActivityChange={setTransferActivity}
              isMatching={isMatching}
              onClearServiceCache={() => void handleClearServiceCache()}
              onRegisterPrimaryTrigger={handleRegisterPrimaryTrigger}
            />
          )}
        </div>

        {/* TAB 3: Backup & Export */}
        {activeTab === 'export' && (
          <div>
            {records.length === 0 ? (
              <section className="border border-white/10 bg-[#12141A] rounded-lg p-8 text-center space-y-3">
                <h2 className="text-base font-semibold text-zinc-200">
                  Для экспорта сначала загрузите треки
                </h2>
                <p className="text-sm text-zinc-400 max-w-md mx-auto">
                  Подключите Яндекс Музыку на главном экране — после этого вы сможете скачать JSON,
                  CSV, M3U8 и текстовый список.
                </p>
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={() => setActiveTab('matching')}
                    className="px-4 py-2 text-xs font-semibold rounded-md bg-amber-400 text-zinc-950 hover:bg-amber-300"
                  >
                    Перейти к подключению
                  </button>
                </div>
              </section>
            ) : (
              <ExportPanel records={records} targetService={targetService} />
            )}
          </div>
        )}
      </main>
    </div>
  );
}

export default function HomePage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-[#0B0C10] text-zinc-400 flex items-center justify-center text-sm">
          Загрузка TrackMirror…
        </div>
      }
    >
      <TrackMirrorWorkbench />
    </Suspense>
  );
}
