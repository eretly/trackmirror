'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Search,
  SkipForward,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import {
  TargetService,
  TargetSession,
  TrackMatchRecord,
  TransferStatus,
} from '@/lib/types';
import {
  buildRetryAndContinueQueue,
  computeTransferHttpRetryDelayMs,
  computeTransferRateLimitDelayMs,
  filterEligibleTransferRecords,
  getTransferTargetId,
  reconcileTransferBatch,
  TransferRunStatsSnapshot,
} from '@/lib/transfer-helpers';
import { generateTidalWebScript } from '@/lib/export-generators';
import CoverArt from './CoverArt';
import TargetConnectPanel, { TARGET_SERVICE_META } from './TargetConnectPanel';

export interface TransferActivitySnapshot {
  isTransferring: boolean;
  isClearingLikes: boolean;
  serviceLabel: string;
  done: number;
  total: number;
  clearDone: number;
  clearTotal: number;
  currentTrackLabel: string | null;
  stoppedOnError: boolean;
}

interface TargetTransferPanelProps {
  records: TrackMatchRecord[];
  hasLibrary: boolean;
  targetService: TargetService;
  onChangeTargetService: (service: TargetService) => void;
  targetSessions: Partial<Record<TargetService, TargetSession>>;
  onConnectTargetSession: (
    service: TargetService,
    tokenInput: string,
    clientToken?: string | null
  ) => Promise<{ ok: boolean; error?: string }>;
  onDisconnectTargetSession: (service: TargetService) => void;
  onSetTransferStatus: (trackId: string, status: TransferStatus) => void;
  onBatchSetTransferStatuses?: (
    updates: Array<{ trackId: string; status: TransferStatus }>
  ) => void;
  onResetTransferStatuses?: () => void;
  onGoToMatching?: () => void;
  onGoToReview?: () => void;
  onGoToExport?: () => void;
  onRequestExtensionSync?: () => void;
  onTransferActivityChange?: (snapshot: TransferActivitySnapshot) => void;
  isMatching?: boolean;
  onClearServiceCache?: () => void;
  onRegisterPrimaryTrigger?: (fn: (() => void) | null) => void;
}

type QueueViewFilter = 'all' | 'remaining' | 'done' | 'error';

export default function TargetTransferPanel({
  records,
  hasLibrary,
  targetService,
  onChangeTargetService,
  targetSessions,
  onConnectTargetSession,
  onDisconnectTargetSession,
  onSetTransferStatus,
  onBatchSetTransferStatuses,
  onResetTransferStatuses,
  onGoToMatching,
  onGoToReview,
  onGoToExport,
  onRequestExtensionSync,
  onTransferActivityChange,
  isMatching = false,
  onClearServiceCache,
  onRegisterPrimaryTrigger,
}: TargetTransferPanelProps) {
  const [relikeExisting, setRelikeExisting] = useState(true);
  const [preserveOldestFirst, setPreserveOldestFirst] = useState(true);
  const [strictOrder, setStrictOrder] = useState(true);
  const [onlyConfirmedExact, setOnlyConfirmedExact] = useState(true);
  const [queueFilter, setQueueFilter] = useState<QueueViewFilter>('all');
  const [queueSearch, setQueueSearch] = useState('');

  const [isTransferring, setIsTransferring] = useState(false);
  const [isClearingLikes, setIsClearingLikes] = useState(false);
  const [confirmClearLikes, setConfirmClearLikes] = useState(false);
  const [stoppedTrackId, setStoppedTrackId] = useState<string | null>(null);
  const [transferBanner, setTransferBanner] = useState<{
    type: 'warning' | 'error' | 'info' | 'success';
    text: string;
  } | null>(null);
  const [currentTrackLabel, setCurrentTrackLabel] = useState<string | null>(null);
  const [transferErrors, setTransferErrors] = useState<Record<string, string>>({});
  const [transferStats, setTransferStats] = useState({
    done: 0,
    total: 0,
    transferred: 0,
    reliked: 0,
    skipped: 0,
    errors: 0,
  });
  const [clearStats, setClearStats] = useState({
    done: 0,
    total: 0,
    failed: 0,
  });
  const abortTransferRef = useRef(false);
  const [copiedFallback, setCopiedFallback] = useState(false);

  const activeMeta =
    TARGET_SERVICE_META.find((s) => s.id === targetService) || TARGET_SERVICE_META[0];
  const activeSession = targetSessions[targetService] || null;

  useEffect(() => {
    onTransferActivityChange?.({
      isTransferring,
      isClearingLikes,
      serviceLabel: activeMeta.label,
      done: transferStats.done,
      total: transferStats.total,
      clearDone: clearStats.done,
      clearTotal: clearStats.total,
      currentTrackLabel,
      stoppedOnError: Boolean(stoppedTrackId),
    });
  }, [
    onTransferActivityChange,
    isTransferring,
    isClearingLikes,
    activeMeta.label,
    transferStats.done,
    transferStats.total,
    clearStats.done,
    clearStats.total,
    currentTrackLabel,
    stoppedTrackId,
  ]);

  const readiness = useMemo(() => {
    let exactCount = 0;
    let reviewCount = 0;
    let missingCount = 0;
    let pendingCount = 0;
    let autoMissingCount = 0;
    for (const r of records) {
      if (r.breakdown.status === 'exact') exactCount++;
      else if (r.breakdown.status === 'review') reviewCount++;
      else if (r.breakdown.status === 'missing') {
        missingCount++;
        if (r.userDecision !== 'rejected' && !r.manualOverride) autoMissingCount++;
      } else pendingCount++;
    }
    return { exactCount, reviewCount, missingCount, pendingCount, autoMissingCount };
  }, [records]);

  const eligibleRecords = useMemo(
    () =>
      filterEligibleTransferRecords(records, {
        onlyConfirmedExact,
        preserveOldestFirst,
        mode: 'all',
      }),
    [records, onlyConfirmedExact, preserveOldestFirst]
  );

  const remainingRecords = useMemo(
    () =>
      filterEligibleTransferRecords(records, {
        onlyConfirmedExact,
        preserveOldestFirst,
        mode: 'remaining',
      }),
    [records, onlyConfirmedExact, preserveOldestFirst]
  );

  const errorRecords = useMemo(
    () =>
      filterEligibleTransferRecords(records, {
        onlyConfirmedExact,
        preserveOldestFirst,
        mode: 'errors',
      }),
    [records, onlyConfirmedExact, preserveOldestFirst]
  );

  const doneRecordsCount = useMemo(
    () =>
      eligibleRecords.filter(
        (r) =>
          r.transferStatus === 'transferred' ||
          r.transferStatus === 'reliked' ||
          r.transferStatus === 'skipped'
      ).length,
    [eligibleRecords]
  );

  const stepIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    eligibleRecords.forEach((r, idx) => {
      map.set(`${r.source.index}-${r.source.id}`, idx + 1);
    });
    return map;
  }, [eligibleRecords]);

  const visibleQueueRecords = useMemo(() => {
    const base =
      queueFilter === 'remaining'
        ? remainingRecords
        : queueFilter === 'done'
          ? eligibleRecords.filter(
              (r) =>
                r.transferStatus === 'transferred' ||
                r.transferStatus === 'reliked' ||
                r.transferStatus === 'skipped'
            )
          : queueFilter === 'error'
            ? errorRecords
            : eligibleRecords;

    const q = queueSearch.trim().toLowerCase();
    if (!q) return base;
    return base.filter((r) => {
      const hay = `${r.source.index} #${r.source.index} ${r.source.artists.join(' ')} ${r.source.title} ${r.source.version || ''} ${r.source.albumTitle || ''} ${r.source.id}`.toLowerCase();
      return hay.includes(q);
    });
  }, [queueFilter, queueSearch, eligibleRecords, remainingRecords, errorRecords]);

  function handleManualRowStatus(record: TrackMatchRecord, nextStatus: TransferStatus) {
    const resolvedStatus: TransferStatus =
      record.transferStatus === nextStatus ? 'pending' : nextStatus;
    onSetTransferStatus(record.source.id, resolvedStatus);
    if (resolvedStatus !== 'error') {
      setTransferErrors((prev) => {
        if (!(record.source.id in prev)) return prev;
        const next = { ...prev };
        delete next[record.source.id];
        return next;
      });
      if (stoppedTrackId === record.source.id) {
        setStoppedTrackId(null);
      }
    }
  }

  const fallbackTidalScript = useMemo(
    () =>
      generateTidalWebScript(records, {
        relikeExisting,
        preserveOldestFirst,
        delayMs: 450,
        onlyConfirmedExact,
      }),
    [records, relikeExisting, preserveOldestFirst, onlyConfirmedExact]
  );

  async function waitWithAbortCountdown(waitMs: number, prefix: string): Promise<boolean> {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (abortTransferRef.current) return false;
      const sec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      setTransferBanner({
        type: 'warning',
        text: `${prefix}: автоматический повтор через ${sec}с…`,
      });
      await new Promise((r) => setTimeout(r, Math.min(500, Math.max(100, deadline - Date.now()))));
    }
    return !abortTransferRef.current;
  }

  const handleStartDirectTransfer = useCallback(
    async (mode: 'remaining' | 'errors' | 'all', overrideQueue?: TrackMatchRecord[]) => {
      if (targetService === 'apple') {
        onGoToExport?.();
        return;
      }
      if (!activeSession) return;

      const queue =
        overrideQueue ||
        filterEligibleTransferRecords(records, {
          onlyConfirmedExact,
          preserveOldestFirst,
          mode,
        });

      if (queue.length === 0) {
        if (records.length > 0) {
          setTransferBanner({
            type: 'info',
            text: 'Готовых 1-в-1 треков для переноса пока нет — сначала выполните сверку во вкладке «Сверка».',
          });
        }
        return;
      }

      abortTransferRef.current = false;
      setIsTransferring(true);
      setStoppedTrackId(null);
      setConfirmClearLikes(false);
      setTransferBanner(null);
      setClearStats({ done: 0, total: 0, failed: 0 });
      setTransferStats({
        done: 0,
        total: queue.length,
        transferred: 0,
        reliked: 0,
        skipped: 0,
        errors: 0,
      });

      const runStatuses = new Map<string, TransferStatus>();
      let latestStats: TransferRunStatsSnapshot = {
        done: 0,
        total: queue.length,
        transferred: 0,
        reliked: 0,
        skipped: 0,
        errors: 0,
      };
      let knownFavoriteIds: string[] | undefined;
      let stoppedEarly = false;
      const trackRetryCounts = new Map<string, number>();
      const MAX_TRACK_AUTO_RETRIES = 5;

      const batchSize = targetService === 'deezer' ? 15 : 20;
      for (let i = 0; i < queue.length; i += batchSize) {
        if (abortTransferRef.current || stoppedEarly) break;

        let pendingBatch = queue.slice(i, i + batchSize);
        let attempt = 0;
        const maxRetries = 5;

        while (pendingBatch.length > 0 && !abortTransferRef.current && !stoppedEarly) {
          const firstItem = pendingBatch[0];
          if (firstItem) {
            setCurrentTrackLabel(
              `${firstItem.source.artists[0] || ''} — ${firstItem.source.title}`
            );
          }

          const payloadItems = pendingBatch.map((r) => ({
            trackId: r.source.id,
            targetId: getTransferTargetId(r, targetService),
            artist: r.source.artists[0] || '',
            title: r.source.title,
            version: r.source.version || null,
            isrc: r.bestMatch?.isrc || r.source.isrc || null,
            durationSec: r.source.durationMs ? Math.round(r.source.durationMs / 1000) : null,
          }));

          try {
            const res = await fetch('/api/target/transfer', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                service: targetService,
                token: activeSession.token,
                clientToken: activeSession.clientToken,
                userId: activeSession.userId,
                countryCode: activeSession.countryCode,
                relikeExisting,
                strictOrder,
                knownFavoriteIds,
                items: payloadItems,
              }),
            });

            const data = await res.json().catch(() => null);

            if (Array.isArray(data?.knownFavoriteIds) && !knownFavoriteIds) {
              knownFavoriteIds = data.knownFavoriteIds;
            }

            if (!res.ok) {
              if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
                attempt++;
                const waitMs = computeTransferHttpRetryDelayMs({
                  service: targetService,
                  status: res.status,
                  retryAfterHeader: res.headers.get('retry-after'),
                  attempt,
                });
                const ok = await waitWithAbortCountdown(
                  waitMs,
                  res.status === 429
                    ? `Пауза ${activeMeta.label} (лимит запросов)`
                    : `Сбой сервера (${res.status}), автоповтор ${attempt}/${maxRetries}`
                );
                if (!ok) break;
                setTransferBanner(null);
                continue;
              }
              setTransferBanner({
                type: 'error',
                text:
                  data?.error ||
                  `Сервер вернул ошибку (${res.status}). Остальные треки сохранены в очереди.`,
              });
              stoppedEarly = true;
              break;
            }

            const itemResults: Array<{
              trackId: string;
              status: TransferStatus;
              error?: string;
            }> = data?.results || [];

            const stoppedErrId: string | null = data?.stoppedOnError?.trackId || null;
            const stoppedErrRetries = stoppedErrId ? trackRetryCounts.get(stoppedErrId) || 0 : 0;
            const shouldAutoRetryStopped =
              Boolean(stoppedErrId) && !data?.authError && stoppedErrRetries < MAX_TRACK_AUTO_RETRIES;

            const autoRetryErrorIds = new Set<string>();
            if (shouldAutoRetryStopped && stoppedErrId) {
              autoRetryErrorIds.add(stoppedErrId);
            } else if (!strictOrder && !data?.authError) {
              for (const ir of itemResults) {
                if (ir.status === 'error' && (trackRetryCounts.get(ir.trackId) || 0) < 4) {
                  autoRetryErrorIds.add(ir.trackId);
                }
              }
            }

            const outcome = reconcileTransferBatch({
              runStatuses,
              itemResults,
              autoRetryErrorIds,
              total: queue.length,
            });
            const { completedIds, batchUpdates, newErrors } = outcome;

            if (completedIds.size > 0) {
              if (onBatchSetTransferStatuses) {
                onBatchSetTransferStatuses(batchUpdates);
              } else {
                for (const u of batchUpdates) {
                  onSetTransferStatus(u.trackId, u.status);
                }
              }
              latestStats = outcome.stats;
              setTransferErrors((prev) => {
                const next = { ...prev };
                for (const id of completedIds) {
                  if (newErrors[id]) next[id] = newErrors[id];
                  else delete next[id];
                }
                return next;
              });
              setTransferStats(outcome.stats);
            }

            if (data?.authError) {
              setTransferBanner({
                type: 'error',
                text: data.authError,
              });
              stoppedEarly = true;
              break;
            }

            if (shouldAutoRetryStopped && stoppedErrId) {
              const nextRetry = stoppedErrRetries + 1;
              trackRetryCounts.set(stoppedErrId, nextRetry);
              const failedRec = queue.find((q) => q.source.id === stoppedErrId);
              const failedTitle = failedRec
                ? `#${failedRec.source.index} ${failedRec.source.artists[0] || ''} — ${failedRec.source.title}`
                : 'трек';
              const ok = await waitWithAbortCountdown(
                1100 * nextRetry + 2000,
                `Ошибка на ${failedTitle} — автоповтор ${nextRetry}/${MAX_TRACK_AUTO_RETRIES}`
              );
              if (!ok) break;
              setTransferBanner(null);
              pendingBatch = pendingBatch.filter((b) => !completedIds.has(b.source.id));
              continue;
            }

            if (data?.stoppedOnError) {
              const failedRec = queue.find((q) => q.source.id === data.stoppedOnError.trackId);
              const failedTitle = failedRec
                ? `#${failedRec.source.index} ${failedRec.source.artists[0] || ''} — ${failedRec.source.title}`
                : 'Трек';
              setStoppedTrackId(data.stoppedOnError.trackId);
              setTransferBanner({
                type: 'error',
                text: `Остановлено после ${MAX_TRACK_AUTO_RETRIES} автоповторов на ${failedTitle}: ${data.stoppedOnError.error}. Трек не засчитан — продолжение начнётся с него же («Повторить и продолжить» или «Доперенести оставшиеся»).`,
              });
              stoppedEarly = true;
              break;
            }

            if (autoRetryErrorIds.size > 0) {
              for (const eid of autoRetryErrorIds) {
                trackRetryCounts.set(eid, (trackRetryCounts.get(eid) || 0) + 1);
              }
              const ok = await waitWithAbortCountdown(
                3200,
                `Автоповтор сбойных треков (${autoRetryErrorIds.size})`
              );
              if (!ok) break;
              setTransferBanner(null);
              pendingBatch = pendingBatch.filter((b) => !completedIds.has(b.source.id));
              continue;
            }

            const remainingInBatch = pendingBatch.filter((b) => !completedIds.has(b.source.id));

            if (data?.rateLimited || remainingInBatch.length > 0) {
              if (remainingInBatch.length > 0 && attempt < maxRetries) {
                attempt++;
                const waitMs = computeTransferRateLimitDelayMs({
                  service: targetService,
                  retryAfterMs: data?.retryAfterMs,
                  attempt,
                });
                const ok = await waitWithAbortCountdown(
                  waitMs,
                  `Пауза ${activeMeta.label} (лимит запросов, попытка ${attempt}/${maxRetries})`
                );
                if (!ok) break;
                setTransferBanner(null);
                pendingBatch = remainingInBatch;
                continue;
              } else if (remainingInBatch.length > 0) {
                setTransferBanner({
                  type: 'warning',
                  text: `Достигнут лимит запросов ${activeMeta.label}. Оставшиеся треки сохранены — подождите 20 сек и нажмите «Доперенести».`,
                });
                stoppedEarly = true;
                break;
              }
            }

            pendingBatch = [];
          } catch {
            if (attempt < maxRetries) {
              attempt++;
              const ok = await waitWithAbortCountdown(
                2000 * attempt + 2000,
                'Сбой сети при переносе'
              );
              if (!ok) break;
              setTransferBanner(null);
              continue;
            }
            setTransferBanner({
              type: 'warning',
              text: 'Сетевая ошибка при переносе пакета. Оставшиеся треки не потеряны.',
            });
            stoppedEarly = true;
            break;
          }
        }
      }

      setCurrentTrackLabel(null);
      setIsTransferring(false);

      if (!stoppedEarly && !abortTransferRef.current && (latestStats.done > 0 || latestStats.errors > 0)) {
        setTransferBanner({
          type: latestStats.errors > 0 ? 'warning' : 'success',
          text:
            latestStats.errors > 0
              ? `Перенос в ${activeMeta.label} завершён: добавлено ${latestStats.transferred + latestStats.reliked}, пропущено ${latestStats.skipped}, с ошибкой ${latestStats.errors}. Ошибки можно повторить одной кнопкой.`
              : `Готово! В «Понравившиеся» ${activeMeta.label} перенесено ${latestStats.transferred + latestStats.reliked} треков строго по порядку (пропущено уже лайкнутых: ${latestStats.skipped}).`,
        });
      } else if (abortTransferRef.current) {
        setTransferBanner({
          type: 'info',
          text: 'Перенос поставлен на паузу. Нажмите «Доперенести оставшиеся», чтобы продолжить с того же места.',
        });
      }
    },
    [
      activeSession,
      targetService,
      records,
      onGoToExport,
      onlyConfirmedExact,
      preserveOldestFirst,
      relikeExisting,
      strictOrder,
      activeMeta.label,
      onBatchSetTransferStatuses,
      onSetTransferStatus,
    ]
  );

  // Register primary trigger so TopBar CTA executes directly in click event context
  const latestPrimaryTriggerRef = useRef<() => void>(() => {});
  useEffect(() => {
    latestPrimaryTriggerRef.current = () => {
      if (isTransferring || isClearingLikes) {
        abortTransferRef.current = true;
      } else {
        const mode = doneRecordsCount > 0 && remainingRecords.length > 0 ? 'remaining' : 'all';
        void handleStartDirectTransfer(mode);
      }
    };
  });

  useEffect(() => {
    onRegisterPrimaryTrigger?.(() => latestPrimaryTriggerRef.current());
    return () => onRegisterPrimaryTrigger?.(null);
  }, [onRegisterPrimaryTrigger]);

  async function handleRetryStoppedAndContinue() {
    if (!stoppedTrackId) return;
    const retryQueue = buildRetryAndContinueQueue(remainingRecords, stoppedTrackId);
    await handleStartDirectTransfer('remaining', retryQueue);
  }

  async function handleSkipStoppedAndContinue() {
    if (!stoppedTrackId) return;
    const skipId = stoppedTrackId;
    onSetTransferStatus(skipId, 'skipped');
    setStoppedTrackId(null);
    setTransferErrors((prev) => {
      const next = { ...prev };
      delete next[skipId];
      return next;
    });
    const nextQueue = remainingRecords.filter((r) => r.source.id !== skipId);
    await handleStartDirectTransfer('remaining', nextQueue);
  }

  async function handleClearAllFavorites() {
    if (!activeSession) return;
    setConfirmClearLikes(false);
    abortTransferRef.current = false;
    setIsClearingLikes(true);
    setStoppedTrackId(null);
    setTransferStats({
      done: 0,
      total: 0,
      transferred: 0,
      reliked: 0,
      skipped: 0,
      errors: 0,
    });
    setTransferBanner({
      type: 'info',
      text: `Загружаем список текущих лайков в ${activeMeta.label}…`,
    });
    setClearStats({ done: 0, total: 0, failed: 0 });

    try {
      const listRes = await fetch('/api/target/clear-likes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          service: targetService,
          step: 'list',
          token: activeSession.token,
          clientToken: activeSession.clientToken,
          userId: activeSession.userId,
          countryCode: activeSession.countryCode,
        }),
      });
      const listJson = await listRes.json().catch(() => null);
      if (!listRes.ok || listJson?.authError) {
        setTransferBanner({
          type: 'error',
          text: listJson?.authError || listJson?.error || `Не удалось прочитать лайки в ${activeMeta.label}.`,
        });
        setIsClearingLikes(false);
        return;
      }

      const ids: string[] = Array.isArray(listJson?.trackIds) ? listJson.trackIds : [];
      if (ids.length === 0) {
        onResetTransferStatuses?.();
        setTransferBanner({
          type: 'success',
          text: `В «Понравившихся» ${activeMeta.label} уже пусто — можно запускать чистый перенос.`,
        });
        setIsClearingLikes(false);
        return;
      }

      setClearStats({ done: 0, total: ids.length, failed: 0 });
      setTransferBanner(null);

      const batchSize = targetService === 'spotify' ? 40 : 20;
      let removedTotal = 0;
      let failedTotal = 0;
      let stopped = false;

      for (let i = 0; i < ids.length; i += batchSize) {
        if (abortTransferRef.current || stopped) break;
        const batch = ids.slice(i, i + batchSize);
        let attempt = 0;
        let doneBatch = false;

        while (!doneBatch && !abortTransferRef.current && !stopped) {
          const rmRes = await fetch('/api/target/clear-likes', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              service: targetService,
              step: 'remove',
              token: activeSession.token,
              clientToken: activeSession.clientToken,
              userId: activeSession.userId,
              countryCode: activeSession.countryCode,
              trackIds: batch,
            }),
          });
          const rmJson = await rmRes.json().catch(() => null);

          if (rmJson?.authError) {
            setTransferBanner({ type: 'error', text: rmJson.authError });
            stopped = true;
            break;
          }

          if (rmJson?.rateLimited && attempt < 5) {
            attempt++;
            const ok = await waitWithAbortCountdown(
              computeTransferRateLimitDelayMs({
                service: targetService,
                retryAfterMs: rmJson.retryAfterMs,
                attempt,
              }),
              `Пауза очистки ${activeMeta.label}`
            );
            if (!ok) break;
            setTransferBanner(null);
            continue;
          }

          const remCount = Number(rmJson?.removed || 0);
          const failCount = Array.isArray(rmJson?.failedIds) ? rmJson.failedIds.length : 0;
          removedTotal += remCount;
          failedTotal += failCount;
          setClearStats({
            done: Math.min(ids.length, i + batch.length),
            total: ids.length,
            failed: failedTotal,
          });
          doneBatch = true;
        }
      }

      onResetTransferStatuses?.();
      setTransferErrors({});
      if (!stopped && !abortTransferRef.current) {
        setTransferBanner({
          type: failedTotal > 0 ? 'warning' : 'success',
          text: `Очищено в ${activeMeta.label}: снято лайков ${removedTotal} из ${ids.length}${
            failedTotal > 0 ? ` (не удалось снять: ${failedTotal})` : ''
          }. Теперь можно запустить чистый перенос строго по порядку.`,
        });
      } else if (abortTransferRef.current) {
        setTransferBanner({
          type: 'info',
          text: `Очистка остановлена (успешно удалено ${removedTotal} из ${ids.length}).`,
        });
      }
    } catch {
      setTransferBanner({
        type: 'error',
        text: `Сетевая ошибка при очистке лайков в ${activeMeta.label}.`,
      });
    } finally {
      setIsClearingLikes(false);
    }
  }

  async function handleCopyFallback() {
    try {
      await navigator.clipboard.writeText(fallbackTidalScript);
      setCopiedFallback(true);
      setTimeout(() => setCopiedFallback(false), 2000);
    } catch {
      // ignore
    }
  }

  const progressPct =
    transferStats.total > 0
      ? Math.min(100, Math.round((transferStats.done / transferStats.total) * 100))
      : 0;

  const clearPct =
    clearStats.total > 0
      ? Math.min(100, Math.round((clearStats.done / clearStats.total) * 100))
      : 0;

  const isBusy = isMatching || isTransferring || isClearingLikes;

  const primaryTransferLabel =
    doneRecordsCount > 0 && remainingRecords.length > 0
      ? `Доперенести оставшиеся (${remainingRecords.length})`
      : doneRecordsCount > 0 && remainingRecords.length === 0 && eligibleRecords.length > 0
        ? `Все треки перенесены (${eligibleRecords.length})`
        : `Перенести в ${activeMeta.label} (${eligibleRecords.length})`;

  return (
    <div className="space-y-6">
      <section className="border border-white/10 bg-[#12141A] rounded-lg p-5 sm:p-6 space-y-6">
        <TargetConnectPanel
          targetService={targetService}
          onChangeTargetService={(svc) => {
            onChangeTargetService(svc);
            setTransferBanner(null);
            setConfirmClearLikes(false);
            setStoppedTrackId(null);
          }}
          targetSessions={targetSessions}
          onConnectTargetSession={onConnectTargetSession}
          onDisconnectTargetSession={onDisconnectTargetSession}
          onRequestExtensionSync={onRequestExtensionSync}
          onGoToExport={onGoToExport}
          disabled={isBusy}
          title="Сервис для переноса"
          subtitle="Убедитесь, что нужный аккаунт подключён перед запуском переноса."
          onAfterConnect={() => setTransferBanner(null)}
        />

        {hasLibrary && readiness.pendingCount > 0 && (
          <div
            role="status"
            className="p-3.5 rounded-md border border-amber-400/35 bg-amber-950/20 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3"
          >
            <div className="flex items-start gap-2 text-amber-200">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
              <span>
                Ещё не сверено треков: <strong>{readiness.pendingCount}</strong>. Сначала выполните
                сверку, чтобы подготовить весь список 1-в-1 к переносу.
              </span>
            </div>
            {onGoToMatching && (
              <button
                type="button"
                onClick={onGoToMatching}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-amber-400 text-zinc-950 font-semibold hover:bg-amber-300 whitespace-nowrap shrink-0 self-start sm:self-center"
              >
                <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Перейти к сверке</span>
              </button>
            )}
          </div>
        )}

        {/* Transfer Launch Controls */}
        {hasLibrary && activeMeta.supportsDirectTransfer && (
          <div className="pt-5 border-t border-white/10 space-y-4">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div className="space-y-1">
                <h2 className="text-base font-semibold text-zinc-100">
                  Перенос в {activeMeta.label}
                </h2>
                <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400 font-mono tabular-nums">
                  <span className="text-emerald-400">Готово 1-в-1: {readiness.exactCount}</span>
                  <span aria-hidden="true">·</span>
                  <span className={readiness.reviewCount > 0 ? 'text-amber-300' : 'text-zinc-400'}>
                    Спорных: {readiness.reviewCount}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>Не найдено: {readiness.missingCount}</span>
                  {doneRecordsCount > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-zinc-200">
                        Отмечено перенесёнными: {doneRecordsCount}/{eligibleRecords.length}
                      </span>
                    </>
                  )}
                  {readiness.reviewCount > 0 && onGoToReview && (
                    <button
                      type="button"
                      onClick={onGoToReview}
                      className="ml-1 font-sans text-amber-300 hover:text-amber-200 underline underline-offset-4 whitespace-nowrap"
                    >
                      Проверить спорные ({readiness.reviewCount})
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                {!isBusy && errorRecords.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleStartDirectTransfer('errors')}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border border-red-400/40 bg-red-950/35 text-red-200 hover:bg-red-900/40 whitespace-nowrap"
                  >
                    <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Повторить ошибки ({errorRecords.length})</span>
                  </button>
                )}

                {isTransferring || isClearingLikes ? (
                  <button
                    type="button"
                    onClick={() => {
                      abortTransferRef.current = true;
                    }}
                    className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold rounded-md bg-red-500 text-white hover:bg-red-400 whitespace-nowrap"
                  >
                    <Pause className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{isClearingLikes ? 'Остановить очистку' : 'Пауза'}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() =>
                      void handleStartDirectTransfer(
                        doneRecordsCount > 0 && remainingRecords.length > 0 ? 'remaining' : 'all'
                      )
                    }
                    disabled={
                      !activeSession ||
                      isMatching ||
                      eligibleRecords.length === 0 ||
                      (doneRecordsCount > 0 && remainingRecords.length === 0)
                    }
                    className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold rounded-md bg-amber-400 text-zinc-950 hover:bg-amber-300 disabled:opacity-45 transition-colors whitespace-nowrap"
                  >
                    <Play className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{primaryTransferLabel}</span>
                  </button>
                )}
              </div>
            </div>

          {transferBanner && (
            <div
              role="status"
              className={`p-3.5 rounded-md border text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                transferBanner.type === 'error'
                  ? 'border-red-500/40 bg-red-950/30 text-red-200'
                  : transferBanner.type === 'warning'
                    ? 'border-amber-400/40 bg-amber-950/25 text-amber-200'
                    : transferBanner.type === 'success'
                      ? 'border-emerald-500/40 bg-emerald-950/25 text-emerald-200'
                      : 'border-white/15 bg-[#0B0C10] text-zinc-200'
              }`}
            >
              <span>{transferBanner.text}</span>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {stoppedTrackId && !isTransferring && (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleRetryStoppedAndContinue()}
                      className="px-3 py-1 rounded bg-amber-400 text-zinc-950 font-semibold hover:bg-amber-300"
                    >
                      Повторить и продолжить
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSkipStoppedAndContinue()}
                      className="px-3 py-1 rounded border border-white/20 bg-zinc-900 text-zinc-100 hover:bg-zinc-800"
                    >
                      Пропустить и продолжить
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setTransferBanner(null);
                    setStoppedTrackId(null);
                  }}
                  className="text-zinc-400 hover:text-zinc-100"
                >
                  Скрыть
                </button>
              </div>
            </div>
          )}

          {/* transfer status & progress */}

          {(isClearingLikes || clearStats.total > 0) && (
            <div className="p-3.5 rounded-md border border-red-400/25 bg-[#0B0C10] space-y-2 text-xs font-mono tabular-nums">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-red-200">
                  Очистка лайков {activeMeta.label}: {clearStats.done} / {clearStats.total} ({clearPct}%)
                </span>
                <span className="text-zinc-400">Ошибок: {clearStats.failed}</span>
              </div>
              <div className="w-full h-1.5 rounded bg-zinc-800 overflow-hidden">
                <div
                  className="h-full bg-red-400 transition-all duration-200"
                  style={{ width: `${clearPct}%` }}
                />
              </div>
            </div>
          )}

          {(isTransferring || transferStats.done > 0 || transferStats.errors > 0) && (
            <div className="p-3.5 rounded-md border border-white/10 bg-[#0B0C10] space-y-2 text-xs font-mono tabular-nums">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-zinc-200">
                  Прогресс: {transferStats.done} / {transferStats.total} ({progressPct}%)
                  {currentTrackLabel ? ` · ${currentTrackLabel}` : ''}
                </span>
                <span className="text-zinc-400">
                  Добавлено {transferStats.transferred} · Перелайкано {transferStats.reliked} ·
                  Пропущено {transferStats.skipped} · Ошибок {transferStats.errors}
                </span>
              </div>
              <div className="w-full h-1.5 rounded bg-zinc-800 overflow-hidden">
                <div
                  className={`h-full transition-all duration-200 ${
                    transferStats.errors > 0 && !isTransferring ? 'bg-amber-400' : 'bg-emerald-400'
                  }`}
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </div>
          )}

          {/* Collapsed Advanced Settings & Maintenance (keeps main screen super clean) */}
          <details className="pt-2 border-t border-white/10 text-xs">
            <summary className="cursor-pointer inline-flex items-center gap-2 text-zinc-400 hover:text-zinc-200 select-none">
              <SlidersHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Дополнительные настройки и сброс</span>
            </summary>

            <div className="mt-4 space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                <label className="flex items-start gap-2.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    disabled={isBusy}
                    checked={relikeExisting}
                    onChange={(e) => setRelikeExisting(e.target.checked)}
                    className="mt-0.5 accent-amber-400 disabled:opacity-50"
                  />
                  <div>
                    <div className="font-medium text-zinc-200">Перелайкивать существующие</div>
                    <div className="text-zinc-500">
                      Снимает и заново ставит лайк по положению в списке
                    </div>
                  </div>
                </label>

                <label className="flex items-start gap-2.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    disabled={isBusy}
                    checked={preserveOldestFirst}
                    onChange={(e) => setPreserveOldestFirst(e.target.checked)}
                    className="mt-0.5 accent-amber-400 disabled:opacity-50"
                  />
                  <div>
                    <div className="font-medium text-zinc-200">Сохранять порядок (#1 наверху)</div>
                    <div className="text-zinc-500">
                      Добавляет от старых к новым, чтобы верх списка совпал
                    </div>
                  </div>
                </label>

                <label className="flex items-start gap-2.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    disabled={isBusy}
                    checked={strictOrder}
                    onChange={(e) => setStrictOrder(e.target.checked)}
                    className="mt-0.5 accent-amber-400 disabled:opacity-50"
                  />
                  <div>
                    <div className="font-medium text-zinc-200">Строгий порядок (стоп при ошибке)</div>
                    <div className="text-zinc-500">
                      Не перескакивает сбойный трек (выкл. = пакетный турбо-перенос)
                    </div>
                  </div>
                </label>

                <label className="flex items-start gap-2.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    disabled={isBusy}
                    checked={onlyConfirmedExact}
                    onChange={(e) => setOnlyConfirmedExact(e.target.checked)}
                    className="mt-0.5 accent-amber-400 disabled:opacity-50"
                  />
                  <div>
                    <div className="font-medium text-zinc-200">Только 1-в-1 совпадения</div>
                    <div className="text-zinc-500">
                      Пропускать треки со статусом «Проверить»
                    </div>
                  </div>
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-white/10">
                {doneRecordsCount > 0 && onResetTransferStatuses && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={onResetTransferStatuses}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-white/15 bg-zinc-900 text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
                  >
                    <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Сбросить отметки переноса</span>
                  </button>
                )}

                {onClearServiceCache && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={onClearServiceCache}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-white/15 bg-zinc-900 text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Сбросить кэш подбора</span>
                  </button>
                )}

                {activeSession && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => setConfirmClearLikes((v) => !v)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-red-400/35 bg-red-950/30 text-red-200 hover:bg-red-900/40 disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Анлайк всех в {activeMeta.label}</span>
                  </button>
                )}
              </div>

              {confirmClearLikes && !isClearingLikes && (
                <div className="p-3.5 rounded-md border border-red-500/40 bg-red-950/25 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <span className="text-red-200">
                    Удалить <strong>все лайкнутые треки</strong> из вашего аккаунта{' '}
                    <strong>{activeMeta.label}</strong> и сбросить локальные отметки переноса?
                  </span>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setConfirmClearLikes(false)}
                      className="px-3 py-1.5 rounded border border-white/15 bg-zinc-900 text-zinc-300 hover:bg-zinc-800"
                    >
                      Отмена
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleClearAllFavorites()}
                      className="px-3.5 py-1.5 rounded bg-red-500 text-white font-semibold hover:bg-red-400"
                    >
                      Да, снять все лайки
                    </button>
                  </div>
                </div>
              )}

              {targetService === 'tidal' && (
                <div className="space-y-2 pt-2 border-t border-white/10">
                  <button
                    type="button"
                    onClick={handleCopyFallback}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-white/15 bg-zinc-900 text-zinc-200 hover:bg-zinc-800"
                  >
                    {copiedFallback ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                        <span>Скрипт для консоли Tidal скопирован</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Копировать резервный скрипт Tidal</span>
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>
          </details>
        </div>
        )}
      </section>

      {/* Full Queue Preview */}
      {hasLibrary && eligibleRecords.length > 0 && (
        <section
          aria-label="Очередь переноса по порядку"
          className="border border-white/10 bg-[#0B0C10] rounded-lg overflow-hidden"
        >
          <div className="px-4 py-3 border-b border-white/10 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <h3 className="text-sm font-semibold text-zinc-100">
              Очередь для {activeMeta.label} ({visibleQueueRecords.length}
              {queueSearch.trim() ? ` из ${eligibleRecords.length}` : ''})
            </h3>

            <div className="flex flex-wrap items-center gap-2.5 justify-end">
              <div className="relative w-full sm:w-60">
                <label htmlFor="transfer-queue-search" className="sr-only">
                  Поиск в очереди переноса
                </label>
                <Search
                  className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                />
                <input
                  id="transfer-queue-search"
                  type="search"
                  value={queueSearch}
                  onChange={(e) => setQueueSearch(e.target.value)}
                  placeholder="Поиск по треку или #…"
                  className="w-full h-8 pl-8 pr-3 text-xs rounded bg-[#12141A] border border-white/15 text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400"
                />
              </div>

              <div className="flex items-center gap-1 p-1 rounded bg-[#12141A] border border-white/10 text-xs shrink-0 overflow-x-auto max-w-full">
                {(
                  [
                    { id: 'all', label: `Все ${eligibleRecords.length}` },
                    { id: 'remaining', label: `Остались ${remainingRecords.length}` },
                    { id: 'done', label: `Готово ${doneRecordsCount}` },
                    { id: 'error', label: `Ошибки ${errorRecords.length}` },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setQueueFilter(tab.id)}
                    className={`px-2.5 py-1 rounded font-medium whitespace-nowrap ${
                      queueFilter === tab.id
                        ? 'bg-zinc-800 text-zinc-100'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="divide-y divide-white/[0.06] max-h-[560px] overflow-y-auto">
            {visibleQueueRecords.length === 0 ? (
              <div className="px-5 py-10 text-center text-xs text-zinc-400">
                {queueSearch.trim()
                  ? 'По этому запросу в очереди ничего не найдено.'
                  : 'В этом фильтре пока нет треков.'}
              </div>
            ) : (
              visibleQueueRecords.map((r, queuePos) => {
                const qStr = encodeURIComponent(
                  `${r.source.artists[0] || ''} ${r.source.title}${r.source.version ? ' ' + r.source.version : ''}`
                );
                const directUrl =
                  (targetService === 'spotify' && r.bestMatch?.platformLinks.spotifyUrl) ||
                  (targetService === 'tidal' && r.bestMatch?.platformLinks.tidalUrl) ||
                  (targetService === 'apple' && r.bestMatch?.platformLinks.appleMusicUrl) ||
                  (targetService === 'deezer' && r.bestMatch?.platformLinks.deezerUrl) ||
                  (targetService === 'spotify'
                    ? `https://open.spotify.com/search/${qStr}`
                    : targetService === 'tidal'
                      ? `https://tidal.com/search?q=${qStr}`
                      : targetService === 'apple'
                        ? `https://music.apple.com/search?term=${qStr}`
                        : `https://www.deezer.com/search/${qStr}`);

                const rowKey = `${r.source.index}-${r.source.id}`;
                const trueStep = stepIndexMap.get(rowKey) ?? queuePos + 1;
                const targetId = getTransferTargetId(r, targetService);
                const errReason = transferErrors[r.source.id];

                return (
                  <div
                    key={rowKey}
                    className="[content-visibility:auto] [contain-intrinsic-size:52px] px-4 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs hover:bg-white/[0.02]"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="w-10 font-mono tabular-nums text-zinc-500 shrink-0">
                        #{r.source.index}
                      </span>
                      <CoverArt
                        src={r.bestMatch?.coverUrl || r.source.coverUrl}
                        alt={r.source.title}
                        sizeClass="w-8 h-8"
                      />
                      <div className="min-w-0">
                        <div className="font-medium text-zinc-100 truncate">
                          {r.source.artists.join(', ')} — {r.source.title}
                          {r.source.version ? ` (${r.source.version})` : ''}
                        </div>
                        <div className="text-[11px] text-zinc-500 truncate">
                          Шаг {trueStep}
                          {targetId ? ` · ID ${targetId}` : ''}
                          {r.transferStatus === 'error' ? (
                            <span className="text-red-400">
                              {' '}
                              · {errReason || 'Ошибка переноса'}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleManualRowStatus(r, 'transferred')}
                        title="Отметить как добавленный"
                        className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] whitespace-nowrap ${
                          r.transferStatus === 'transferred'
                            ? 'text-emerald-300 bg-emerald-500/15'
                            : 'text-zinc-500 hover:text-zinc-200'
                        }`}
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>
                          {r.transferStatus === 'transferred'
                            ? 'Добавлен'
                            : r.transferStatus === 'reliked'
                              ? 'Перелайкан'
                              : r.transferStatus === 'skipped'
                                ? 'Пропущен'
                                : 'В очереди'}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleManualRowStatus(r, 'reliked')}
                        aria-label={`Перелайкан ${r.source.title}`}
                        title="Отметить как перелайканный"
                        className={`p-1 rounded ${
                          r.transferStatus === 'reliked'
                            ? 'text-amber-300 bg-amber-400/15'
                            : 'text-zinc-500 hover:text-zinc-200'
                        }`}
                      >
                        <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>

                      <button
                        type="button"
                        onClick={() => handleManualRowStatus(r, 'skipped')}
                        aria-label={`Пропустить ${r.source.title}`}
                        title="Пропустить"
                        className={`p-1 rounded ${
                          r.transferStatus === 'skipped'
                            ? 'text-zinc-200 bg-zinc-800'
                            : 'text-zinc-500 hover:text-zinc-200'
                        }`}
                      >
                        <SkipForward className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>

                      <a
                        href={directUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`Открыть ${r.source.title} в ${activeMeta.label}`}
                        className="p-1 text-zinc-400 hover:text-zinc-100"
                      >
                        <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                      </a>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>
      )}

      {/* Subtle footer link to inspect disputed tracks or export */}
      {hasLibrary && onGoToReview && readiness.reviewCount > 0 && (
        <div className="flex items-center justify-end text-xs">
          <button
            type="button"
            onClick={onGoToReview}
            className="inline-flex items-center gap-1.5 text-zinc-400 hover:text-amber-300 transition-colors"
          >
            <span>Разобрать спорные совпадения ({readiness.reviewCount})</span>
            <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
