'use client';

import { FormEvent, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  RefreshCw,
} from 'lucide-react';
import { TargetService, TargetSession } from '@/lib/types';

export const TARGET_SERVICE_META: Array<{
  id: TargetService;
  label: string;
  loginUrl: string;
  supportsDirectTransfer: boolean;
  tokenLabel: string;
  tokenPlaceholder: string;
}> = [
  {
    id: 'spotify',
    label: 'Spotify',
    loginUrl: 'https://open.spotify.com',
    supportsDirectTransfer: true,
    tokenLabel: 'Токен веб-сессии Spotify',
    tokenPlaceholder: 'Вставьте Bearer-токен из open.spotify.com…',
  },
  {
    id: 'tidal',
    label: 'Tidal',
    loginUrl: 'https://listen.tidal.com',
    supportsDirectTransfer: true,
    tokenLabel: 'Токен веб-сессии Tidal',
    tokenPlaceholder: 'Вставьте Bearer-токен из listen.tidal.com…',
  },
  {
    id: 'deezer',
    label: 'Deezer',
    loginUrl: 'https://www.deezer.com',
    supportsDirectTransfer: true,
    tokenLabel: 'Cookie arl из активной сессии Deezer',
    tokenPlaceholder: 'Вставьте cookie arl из deezer.com…',
  },
  {
    id: 'apple',
    label: 'Apple Music',
    loginUrl: 'https://music.apple.com',
    supportsDirectTransfer: false,
    tokenLabel: 'Токен веб-сессии Apple Music',
    tokenPlaceholder: '',
  },
];

interface TargetConnectPanelProps {
  targetService: TargetService;
  onChangeTargetService: (service: TargetService) => void;
  targetSessions: Partial<Record<TargetService, TargetSession>>;
  onConnectTargetSession: (
    service: TargetService,
    tokenInput: string,
    clientToken?: string | null
  ) => Promise<{ ok: boolean; error?: string }>;
  onDisconnectTargetSession: (service: TargetService) => void;
  onRequestExtensionSync?: () => void;
  onGoToExport?: () => void;
  disabled?: boolean;
  title?: string;
  subtitle?: string;
  onAfterConnect?: () => void;
}

export default function TargetConnectPanel({
  targetService,
  onChangeTargetService,
  targetSessions,
  onConnectTargetSession,
  onDisconnectTargetSession,
  onRequestExtensionSync,
  onGoToExport,
  disabled = false,
  title = '2. Куда переносим',
  subtitle = 'Выберите сервис и откройте его в соседней вкладке — расширение подхватит аккаунт само.',
  onAfterConnect,
}: TargetConnectPanelProps) {
  const [manualTokenInput, setManualTokenInput] = useState('');
  const [isConnecting, setIsConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [extensionSyncHint, setExtensionSyncHint] = useState<string | null>(null);
  const syncTimerRef = useRef<number | null>(null);
  const lastAutoConnectTokenRef = useRef<string>('');

  const activeMeta =
    TARGET_SERVICE_META.find((s) => s.id === targetService) || TARGET_SERVICE_META[0];
  const activeSession = targetSessions[targetService] || null;

  useEffect(() => {
    return () => {
      if (syncTimerRef.current) {
        window.clearTimeout(syncTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (activeSession && syncTimerRef.current) {
      window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
  }, [activeSession]);

  async function submitTargetToken(rawToken: string) {
    const cleaned = rawToken.trim();
    if (!cleaned) {
      setConnectError('Вставьте токен веб-сессии или подключите через расширение.');
      return;
    }
    lastAutoConnectTokenRef.current = cleaned;
    setIsConnecting(true);
    setConnectError(null);
    const res = await onConnectTargetSession(targetService, cleaned);
    setIsConnecting(false);
    if (!res.ok) {
      setConnectError(res.error || 'Не удалось проверить веб-сессию.');
    } else {
      setManualTokenInput('');
      setExtensionSyncHint(null);
      onAfterConnect?.();
    }
  }

  function handleManualTokenChange(val: string) {
    setManualTokenInput(val);
    if (connectError) setConnectError(null);
    const trimmed = val.trim();
    if (
      !isConnecting &&
      trimmed.length >= 24 &&
      !/\s/.test(trimmed.replace(/^Bearer\s+/i, '')) &&
      trimmed !== lastAutoConnectTokenRef.current
    ) {
      void submitTargetToken(trimmed);
    }
  }

  async function handleManualConnect(e: FormEvent) {
    e.preventDefault();
    await submitTargetToken(manualTokenInput);
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-zinc-100">{title}</h2>
          <p className="text-xs text-zinc-400">{subtitle}</p>
        </div>

        <div className="flex items-center gap-1 p-1 rounded-md bg-[#0B0C10] border border-white/10 overflow-x-auto shrink-0">
          {TARGET_SERVICE_META.map((svc) => {
            const isSelected = targetService === svc.id;
            const isConn = Boolean(targetSessions[svc.id]);
            return (
              <button
                key={svc.id}
                type="button"
                disabled={disabled}
                onClick={() => {
                  onChangeTargetService(svc.id);
                  setConnectError(null);
                  setExtensionSyncHint(null);
                }}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 ${
                  isSelected
                    ? 'bg-amber-400 text-zinc-950 font-semibold'
                    : 'text-zinc-300 hover:text-white'
                }`}
              >
                {svc.label}
                {isConn ? ' ✓' : ''}
              </button>
            );
          })}
        </div>
      </div>

      {activeMeta.supportsDirectTransfer ? (
        activeSession ? (
          <div className="flex flex-wrap items-center justify-between gap-3 py-1 text-xs">
            <div className="flex items-center gap-2 text-emerald-400">
              <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span className="font-medium">
                Аккаунт {activeMeta.label} подключён
                {activeSession.displayName ? ` (${activeSession.displayName})` : ''}
              </span>
            </div>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onDisconnectTargetSession(targetService)}
              className="text-zinc-400 hover:text-zinc-100 disabled:opacity-50 whitespace-nowrap"
            >
              Отключить
            </button>
          </div>
        ) : (
          <div className="p-4 rounded-md bg-[#0B0C10] border border-white/10 space-y-3">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
              <div className="space-y-1 text-xs">
                <div className="font-medium text-zinc-200">
                  Автоматическое подключение {activeMeta.label}
                </div>
                <div className="text-zinc-400">
                  Скачайте расширение один раз, войдите в {activeMeta.label} в соседней вкладке —
                  дальше всё подключится без копирования токенов.
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <a
                  href="/api/extension/download"
                  download="trackmirror-extension.zip"
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-md bg-amber-400 text-zinc-950 hover:bg-amber-300 whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Скачать расширение (ZIP)</span>
                </a>

                <a
                  href={activeMeta.loginUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-white/15 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 whitespace-nowrap shrink-0"
                >
                  <span>Открыть {activeMeta.label}</span>
                  <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                </a>

                {onRequestExtensionSync && (
                  <button
                    type="button"
                    onClick={() => {
                      onRequestExtensionSync();
                      setExtensionSyncHint('Ищем открытую вкладку…');
                      if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
                      syncTimerRef.current = window.setTimeout(() => {
                        setExtensionSyncHint(
                          `Не нашли активную сессию ${activeMeta.label}. Убедитесь, что расширение загружено в chrome://extensions и вы вошли в аккаунт на вкладке ${activeMeta.label}.`
                        );
                      }, 1500);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-white/15 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 whitespace-nowrap shrink-0"
                  >
                    <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Проверить</span>
                  </button>
                )}
              </div>
            </div>

            <div className="text-[11px] text-zinc-500">
              Как добавить в Chrome/Edge: откройте{' '}
              <span className="font-mono text-zinc-300">chrome://extensions</span> → включите «Режим
              разработчика» → перетащите скачанный ZIP прямо на страницу (или распакуйте в папку).
            </div>

            {extensionSyncHint && (
              <p role="status" className="text-xs text-amber-300">
                {extensionSyncHint}
              </p>
            )}

            <details className="pt-2 border-t border-white/10 text-xs">
              <summary className="cursor-pointer text-zinc-400 hover:text-zinc-200 select-none">
                Без расширения: вставить токен вручную
              </summary>
              <form onSubmit={handleManualConnect} className="mt-3 flex flex-col sm:flex-row gap-2">
                <label htmlFor="target-session-token" className="sr-only">
                  {activeMeta.tokenLabel}
                </label>
                <input
                  id="target-session-token"
                  type="text"
                  value={manualTokenInput}
                  onChange={(e) => handleManualTokenChange(e.target.value)}
                  placeholder={activeMeta.tokenPlaceholder}
                  className="flex-1 h-9 px-3 text-xs font-mono rounded bg-[#12141A] border border-white/15 text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400"
                />
                <button
                  type="submit"
                  disabled={isConnecting}
                  className="h-9 px-4 text-xs font-semibold rounded bg-zinc-800 text-zinc-100 hover:bg-zinc-700 disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  {isConnecting ? 'Проверка…' : 'Подключить'}
                </button>
              </form>
              {connectError && (
                <p role="alert" className="mt-2 text-xs text-red-400 flex items-center gap-1.5">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>{connectError}</span>
                </p>
              )}
            </details>
          </div>
        )
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3 py-1 text-xs text-zinc-400">
          <span>
            Прямой перенос в один клик доступен для Spotify, Tidal и Deezer. Для Apple Music можно
            сначала сверить треки 1-в-1, а затем скачать архив.
          </span>
          {onGoToExport && (
            <button
              type="button"
              onClick={onGoToExport}
              className="text-amber-300 hover:text-amber-200 font-medium whitespace-nowrap"
            >
              Открыть бэкап →
            </button>
          )}
        </div>
      )}
    </div>
  );
}
