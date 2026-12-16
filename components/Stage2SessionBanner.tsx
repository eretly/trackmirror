'use client';

import { FormEvent, useEffect, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, ArrowRight, Plug, RefreshCw, Trash2 } from 'lucide-react';
import { TargetService } from '@/lib/types';

interface Stage2SessionBannerProps {
  targetService: TargetService;
  targetLabel: string;
  hasActiveSession: boolean;
  foreignCachedCount: number;
  isMatching: boolean;
  onConnectSession: (
    service: TargetService,
    tokenInput: string
  ) => Promise<{ ok: boolean; error?: string }>;
  onOpenTransferTab: () => void;
  onResetForeignCache: (andRematch: boolean) => void;
  onRequestExtensionSync?: () => void;
}

export default function Stage2SessionBanner({
  targetService,
  targetLabel,
  hasActiveSession,
  foreignCachedCount,
  isMatching,
  onConnectSession,
  onOpenTransferTab,
  onResetForeignCache,
  onRequestExtensionSync,
}: Stage2SessionBannerProps) {
  const [tokenInput, setTokenInput] = useState('');
  const [isConnecting, setIsConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const syncTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (hasActiveSession && syncTimerRef.current) {
      window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
  }, [hasActiveSession]);

  useEffect(() => {
    return () => {
      if (syncTimerRef.current) {
        window.clearTimeout(syncTimerRef.current);
      }
    };
  }, []);

  const needsSession =
    (targetService === 'spotify' || targetService === 'tidal') && !hasActiveSession;

  if (!needsSession && foreignCachedCount === 0) {
    return null;
  }

  function handleExtensionPull() {
    if (!onRequestExtensionSync) return;
    onRequestExtensionSync();
    setSyncNotice('Запрашиваем сессию из расширения…');
    if (syncTimerRef.current) {
      window.clearTimeout(syncTimerRef.current);
    }
    syncTimerRef.current = window.setTimeout(() => {
      setSyncNotice(
        `Ответ от расширения для ${targetLabel} не пришёл. Обновите расширение в chrome://extensions, откройте вкладку ${targetLabel} и нажмите «Считать и передать во все вкладки».`
      );
    }, 1200);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!tokenInput.trim()) {
      setConnectError(`Вставьте Bearer-токен веб-сессии ${targetLabel}.`);
      return;
    }
    setIsConnecting(true);
    setConnectError(null);
    const res = await onConnectSession(targetService, tokenInput);
    setIsConnecting(false);
    if (!res.ok) {
      setConnectError(res.error || `Не удалось подключить сессию ${targetLabel}.`);
    } else {
      setTokenInput('');
    }
  }

  return (
    <div className="space-y-2.5">
      {needsSession && (
        <section
          aria-label={`Подключение веб-сессии ${targetLabel}`}
          className="px-4 py-3 rounded-lg border border-amber-400/40 bg-amber-950/20 space-y-2.5"
        >
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2 text-xs">
            <div className="flex items-start gap-2 text-amber-200">
              <Plug className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <span className="font-semibold">
                  Веб-сессия {targetLabel} не подключена.
                </span>{' '}
                <span className="text-amber-100/80">
                  Подключите веб-сессию {targetLabel} для точного поиска по каталогу {targetLabel}.
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 self-start lg:self-center shrink-0">
              {onRequestExtensionSync && (
                <button
                  type="button"
                  onClick={handleExtensionPull}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-amber-400 text-zinc-950 hover:bg-amber-300 font-semibold whitespace-nowrap"
                >
                  <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Запросить из расширения</span>
                </button>
              )}

              <button
                type="button"
                onClick={onOpenTransferTab}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-amber-400/40 bg-amber-400/10 text-amber-300 hover:bg-amber-400/20 font-medium whitespace-nowrap"
              >
                <span>К подключению</span>
                <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>

          {syncNotice && (
            <p role="status" className="text-xs text-amber-200/90">
              {syncNotice}
            </p>
          )}

          <form onSubmit={handleSubmit} className="flex flex-col sm:flex-row gap-2">
            <label htmlFor="stage2-session-token" className="sr-only">
              Bearer-токен веб-сессии {targetLabel}
            </label>
            <input
              id="stage2-session-token"
              type="text"
              value={tokenInput}
              onChange={(e) => {
                setTokenInput(e.target.value);
                if (connectError) setConnectError(null);
              }}
              placeholder={`Вставьте Bearer-токен активной сессии ${targetLabel}…`}
              className="flex-1 h-8 px-3 text-xs font-mono rounded bg-[#0B0C10] border border-white/15 text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400"
            />
            <button
              type="submit"
              disabled={isConnecting}
              className="h-8 px-3.5 text-xs font-semibold rounded bg-amber-400 text-zinc-950 hover:bg-amber-300 disabled:opacity-50 whitespace-nowrap"
            >
              {isConnecting ? 'Проверка…' : `Подключить ${targetLabel}`}
            </button>
          </form>

          {connectError && (
            <p role="alert" className="text-xs text-red-300 flex items-center gap-1.5">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{connectError}</span>
            </p>
          )}
        </section>
      )}

      {foreignCachedCount > 0 && (
        <div
          role="status"
          className="px-4 py-2.5 rounded-lg border border-white/15 bg-[#12141A] flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
        >
          <div className="flex items-start gap-2 text-zinc-300">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              В кэше {targetLabel} осталось{' '}
              <strong className="text-amber-300">{foreignCachedCount}</strong> совпадений из чужого
              каталога (например, Deezer), сохранённых ранее.
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={isMatching}
              onClick={() => onResetForeignCache(false)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-white/15 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Очистить чужой кэш</span>
            </button>

            {hasActiveSession && (
              <button
                type="button"
                disabled={isMatching}
                onClick={() => onResetForeignCache(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-amber-400 text-zinc-950 hover:bg-amber-300 font-semibold disabled:opacity-50"
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Перепроверить в {targetLabel}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
