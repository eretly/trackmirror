'use client';

import { useRef, useState, FormEvent } from 'react';
import { ExternalLink, KeyRound, Play, AlertCircle, CheckCircle2, RefreshCw } from 'lucide-react';
import { parseYandexTokenInput } from '@/lib/token-parser';

const YANDEX_OAUTH_URL =
  'https://oauth.yandex.ru/authorize?response_type=token&client_id=23cabbbdc6cd418abb4b39c32c41195d';

interface TokenConnectPanelProps {
  isLoading: boolean;
  errorMessage: string | null;
  connectedAccount: { uid: string; login: string; displayName: string } | null;
  totalTracks: number;
  onSubmitToken: (tokenInput: string) => void;
  onLoadDemo: () => void;
  hasLibrary: boolean;
}

export default function TokenConnectPanel({
  isLoading,
  errorMessage,
  connectedAccount,
  totalTracks,
  onSubmitToken,
  onLoadDemo,
  hasLibrary,
}: TokenConnectPanelProps) {
  const [rawInput, setRawInput] = useState('');
  const [localValidationError, setLocalValidationError] = useState<string | null>(null);
  const [expandedWhenLoaded, setExpandedWhenLoaded] = useState(false);
  const lastAutoSubmittedRef = useRef<string>('');

  function submitValidToken(value: string) {
    const parsed = parseYandexTokenInput(value);
    if (!parsed.ok) {
      setLocalValidationError(parsed.error);
      return;
    }
    lastAutoSubmittedRef.current = value.trim();
    setLocalValidationError(null);
    setExpandedWhenLoaded(false);
    onSubmitToken(value);
  }

  function handleInputChange(nextValue: string) {
    setRawInput(nextValue);
    if (localValidationError) setLocalValidationError(null);
    const trimmed = nextValue.trim();
    if (!isLoading && trimmed && trimmed !== lastAutoSubmittedRef.current) {
      const parsed = parseYandexTokenInput(trimmed);
      if (parsed.ok) {
        submitValidToken(trimmed);
      }
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    submitValidToken(rawInput);
  }

  function handleDemoClick() {
    setLocalValidationError(null);
    setExpandedWhenLoaded(false);
    onLoadDemo();
  }

  const displayedError = localValidationError || errorMessage;

  if (hasLibrary && !expandedWhenLoaded && !displayedError) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 text-sm">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" aria-hidden="true" />
          <span className="font-semibold text-zinc-100">1. Яндекс Музыка подключена</span>
          <span aria-hidden="true" className="hidden sm:inline text-zinc-600">
            ·
          </span>
          <span className="text-zinc-300 font-mono tabular-nums text-xs">
            {totalTracks} треков
            {connectedAccount ? ` (${connectedAccount.displayName})` : ''}
          </span>
        </div>

        <button
          type="button"
          onClick={() => setExpandedWhenLoaded(true)}
          className="text-xs text-zinc-400 hover:text-zinc-100 transition-colors whitespace-nowrap shrink-0"
        >
          Обновить или сменить аккаунт
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-zinc-100">
            1. Подключите Яндекс Музыку
          </h2>
          <p className="text-xs text-zinc-400">
            Нажмите «Войти в Яндекс», затем просто скопируйте ссылку из адресной строки и вставьте
            сюда — загрузка начнётся сама.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <a
            href={YANDEX_OAUTH_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-md bg-amber-400 text-zinc-950 hover:bg-amber-300 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
          >
            <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Войти в Яндекс</span>
          </a>

          {hasLibrary && expandedWhenLoaded && (
            <button
              type="button"
              onClick={() => {
                setLocalValidationError(null);
                setExpandedWhenLoaded(false);
              }}
              className="px-3 py-2 text-xs font-medium text-zinc-400 hover:text-zinc-200 whitespace-nowrap shrink-0"
            >
              Свернуть
            </button>
          )}
        </div>
      </div>

      <form onSubmit={handleSubmit} className="space-y-2.5" noValidate>
        <div className="flex flex-col sm:flex-row gap-2.5">
          <div className="flex-1 relative">
            <label htmlFor="yandex-token-input" className="sr-only">
              Ссылка авторизации или токен Яндекс Музыки
            </label>
            <KeyRound
              className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              id="yandex-token-input"
              type="text"
              value={rawInput}
              onChange={(e) => handleInputChange(e.target.value)}
              placeholder="Вставьте ссылку вида https://music.yandex.ru/#access_token=..."
              autoComplete="off"
              spellCheck={false}
              className="w-full h-10 pl-10 pr-4 text-xs sm:text-sm font-mono rounded-md bg-[#0B0C10] border border-white/15 text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400 transition-colors"
            />
          </div>

          <button
            type="submit"
            disabled={isLoading || !rawInput.trim()}
            className="h-10 px-4 text-xs font-semibold rounded-md border border-white/15 bg-zinc-900 text-zinc-100 hover:bg-zinc-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 inline-flex items-center justify-center gap-2"
          >
            {isLoading && <RefreshCw className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
            <span>{isLoading ? 'Загружаем…' : 'Загрузить треки'}</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-500">
          <span>
            Если установлено расширение TrackMirror, ссылка после входа подхватится автоматически.
          </span>

          <button
            type="button"
            onClick={handleDemoClick}
            disabled={isLoading}
            className="inline-flex items-center gap-1.5 text-zinc-400 hover:text-amber-300 transition-colors whitespace-nowrap"
          >
            <Play className="w-3 h-3" aria-hidden="true" />
            <span>Попробовать на демо-треках</span>
          </button>
        </div>

        {displayedError && (
          <div
            role="alert"
            className="flex items-start gap-2.5 p-3 rounded-md border border-red-500/30 bg-red-950/30 text-xs text-red-200"
          >
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{displayedError}</span>
          </div>
        )}
      </form>
    </div>
  );
}
