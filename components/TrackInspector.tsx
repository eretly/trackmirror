'use client';

import { useState, FormEvent } from 'react';
import {
  X,
  CheckCircle2,
  AlertTriangle,
  ExternalLink,
  Search,
  RefreshCw,
  Image as ImageIcon,
  ChevronLeft,
  ChevronRight,
  Ban,
  Check,
} from 'lucide-react';
import {
  CandidateTrack,
  RankedCandidate,
  TargetService,
  TrackMatchRecord,
} from '@/lib/types';
import {
  buildOriginalSearchQuery,
  buildPlatformSearchUrl,
  buildRomanizedSearchVariants,
  formatDuration,
  hasCyrillic,
  isForeignProviderMatch,
  rankCandidates,
  resolveCandidateExternalLink,
} from '@/lib/matcher';
import { computeCoverSimilarity } from '@/lib/cover-similarity';
import CoverArt from './CoverArt';

interface TrackInspectorProps {
  record: TrackMatchRecord | null;
  targetService: TargetService;
  isDemoMode?: boolean;
  targetAuth?: {
    token: string;
    clientToken?: string | null;
    countryCode?: string | null;
  } | null;
  queueCounterText?: string | null;
  onNavigateQueue?: (dir: -1 | 1) => void;
  onClose: () => void;
  onConfirmMatch: (trackId: string) => void;
  onRejectMatch: (trackId: string) => void;
  onSelectCandidate: (trackId: string, candidate: CandidateTrack) => void;
  onUpdateAlternatives: (trackId: string, ranked: RankedCandidate[]) => void;
  onUpdateLinks: (trackId: string, links: CandidateTrack['platformLinks']) => void;
}

const SERVICE_LABEL: Record<TargetService, string> = {
  spotify: 'Spotify',
  tidal: 'Tidal',
  apple: 'Apple Music',
  deezer: 'Deezer',
};

const PROVIDER_LABEL: Record<CandidateTrack['provider'], string> = {
  spotify: 'Spotify',
  tidal: 'Tidal',
  itunes: 'Apple Music',
  deezer: 'Deezer',
  musicbrainz: 'MusicBrainz',
  odesli: 'Song.link',
  demo: 'Демо',
};

export default function TrackInspector({
  record,
  targetService,
  isDemoMode = false,
  targetAuth = null,
  queueCounterText = null,
  onNavigateQueue,
  onClose,
  onConfirmMatch,
  onRejectMatch,
  onSelectCandidate,
  onUpdateAlternatives,
  onUpdateLinks,
}: TrackInspectorProps) {
  const [customQuery, setCustomQuery] = useState('');
  const [isSearching, setIsSearching] = useState(false);
  const [isResolvingLinks, setIsResolvingLinks] = useState(false);
  const [isComparingCovers, setIsComparingCovers] = useState(false);
  const [inspectorNote, setInspectorNote] = useState<string | null>(null);

  if (!record) return null;

  const { source, bestMatch, breakdown, alternatives } = record;

  const targetLabel = SERVICE_LABEL[targetService];
  const durationDeltaSec =
    source.durationMs && bestMatch?.durationMs
      ? ((bestMatch.durationMs - source.durationMs) / 1000).toFixed(1)
      : null;

  const sourceHasCyrillic =
    hasCyrillic(source.title) || source.artists.some((a) => hasCyrillic(a));
  const romanPreview = sourceHasCyrillic
    ? buildRomanizedSearchVariants(`${source.artists[0] || ''} ${source.title}`)[0] || null
    : null;

  async function handleRecomputeCoverVisual() {
    if (!record || !bestMatch) return;
    setIsComparingCovers(true);
    setInspectorNote(null);
    try {
      const scores: Record<string, number | null> = {};
      await Promise.all(
        alternatives.map(async (alt) => {
          scores[alt.candidate.id] = await computeCoverSimilarity(
            source.coverUrl,
            alt.candidate.coverUrl
          );
        })
      );
      const reranked = rankCandidates(
        source,
        alternatives.map((a) => a.candidate),
        scores
      );
      onUpdateAlternatives(source.id, reranked);
      setInspectorNote('Визуальное сравнение обложек пересчитано.');
    } finally {
      setIsComparingCovers(false);
    }
  }

  async function executeCatalogSearch(queryStr: string) {
    if (!record || !queryStr.trim()) return;
    setIsSearching(true);
    setInspectorNote(null);
    try {
      const res = await fetch('/api/match', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tracks: [source],
          customQuery: queryStr.trim(),
          resolveOdesli: !targetAuth,
          targetService,
          targetAuth: targetAuth || undefined,
        }),
      });
      if (!res.ok) {
        setInspectorNote('Не удалось выполнить ручной поиск.');
        return;
      }
      const data = await res.json();
      if (data?.authError) {
        setInspectorNote(data.authError);
        return;
      }
      if (data?.rateLimited) {
        const waitSec = Math.max(1, Math.ceil((data.retryAfterMs || 3500) / 1000));
        setInspectorNote(`Лимит запросов API. Повторите поиск через ~${waitSec} сек.`);
        return;
      }
      const fetched: RankedCandidate[] = data?.results?.[0]?.ranked || [];
      if (fetched.length === 0) {
        setInspectorNote(`По запросу «${queryStr.trim()}» в ${targetLabel} ничего не найдено.`);
        return;
      }

      const coverScores: Record<string, number | null> = {};
      await Promise.all(
        fetched.slice(0, 8).map(async (item) => {
          coverScores[item.candidate.id] = await computeCoverSimilarity(
            source.coverUrl,
            item.candidate.coverUrl
          );
        })
      );

      const rescored = rankCandidates(
        source,
        fetched.map((f) => f.candidate),
        coverScores
      );
      onUpdateAlternatives(source.id, rescored);
      setInspectorNote(
        `Найдено вариантов: ${rescored.length}. Выберите нужный релиз или подтвердите 1-в-1.`
      );
    } catch {
      setInspectorNote('Ошибка сети при поиске в каталоге.');
    } finally {
      setIsSearching(false);
    }
  }

  async function handleCustomSearch(e: FormEvent) {
    e.preventDefault();
    const q = customQuery.trim() || buildOriginalSearchQuery(source);
    await executeCatalogSearch(q);
  }

  async function handleResolveOdesli() {
    if (!record || !bestMatch) return;
    const lookupUrl =
      bestMatch.platformLinks.spotifyUrl ||
      bestMatch.platformLinks.deezerUrl ||
      bestMatch.platformLinks.appleMusicUrl ||
      bestMatch.platformLinks.tidalUrl;
    if (!lookupUrl) {
      setInspectorNote(`Нет ссылки для поиска кросс-платформенного ID в ${targetLabel}.`);
      return;
    }
    setIsResolvingLinks(true);
    setInspectorNote(null);
    try {
      const res = await fetch('/api/odesli', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: lookupUrl }),
      });
      if (!res.ok) {
        setInspectorNote('Сервис Song.link временно недоступен для этого трека.');
        return;
      }
      const links = await res.json();
      onUpdateLinks(source.id, { ...bestMatch.platformLinks, ...links });
      setInspectorNote('Кросс-платформенные ссылки обновлены.');
    } catch {
      setInspectorNote('Не удалось получить ссылки через Song.link.');
    } finally {
      setIsResolvingLinks(false);
    }
  }

  const isConfirmed =
    breakdown.status === 'exact' && (record.userDecision === 'confirmed' || record.manualOverride);
  const isRejected = record.userDecision === 'rejected';

  return (
    <aside
      aria-label="Инспектор сверки 1-в-1"
      className="border border-white/10 bg-[#12141A] rounded-lg p-5 space-y-4 lg:sticky lg:top-20"
    >
      {/* Header + Queue Stepper */}
      <div className="flex items-start justify-between gap-3 pb-3 border-b border-white/10">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-xs font-mono text-zinc-400 tabular-nums">
            <span>Позиция #{source.index}</span>
            {queueCounterText && (
              <>
                <span className="text-zinc-600">·</span>
                <span className="text-amber-300">{queueCounterText}</span>
              </>
            )}
          </div>
          <h2 className="text-base font-bold text-zinc-100 truncate mt-0.5">
            {source.artists.join(', ')} — {source.title}
          </h2>
          {romanPreview && (
            <div className="text-[11px] text-zinc-400 mt-0.5 truncate">
              Романизация (для сверки): <span className="font-mono text-zinc-300">{romanPreview}</span>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {onNavigateQueue && (
            <>
              <button
                type="button"
                onClick={() => onNavigateQueue(-1)}
                aria-label="Предыдущий трек"
                className="p-1.5 rounded-md border border-white/10 bg-zinc-900 text-zinc-300 hover:text-white hover:bg-zinc-800"
              >
                <ChevronLeft className="w-4 h-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => onNavigateQueue(1)}
                aria-label="Следующий трек"
                className="p-1.5 rounded-md border border-white/10 bg-zinc-900 text-zinc-300 hover:text-white hover:bg-zinc-800"
              >
                <ChevronRight className="w-4 h-4" aria-hidden="true" />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть панель сверки"
            className="p-1.5 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-white/5"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Primary Decision Controls (Resolve Review / Missing) */}
      <div className="p-3 rounded-md border border-white/10 bg-[#0B0C10] space-y-2.5">
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="text-zinc-400">Решение для переноса в {targetLabel}:</span>
          <span
            className={`font-semibold ${
              breakdown.status === 'exact'
                ? 'text-emerald-400'
                : breakdown.status === 'review'
                  ? 'text-amber-300'
                  : 'text-red-400'
            }`}
          >
            {isConfirmed
              ? 'Подтверждено (1-в-1)'
              : isRejected
                ? 'Отброшено в «Не найдены»'
                : breakdown.status === 'exact'
                  ? 'Совпало автоматически'
                  : breakdown.status === 'review'
                    ? 'Требует вашего решения'
                    : 'Не найдено'}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => onConfirmMatch(source.id)}
            disabled={!bestMatch}
            className={`inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold rounded transition-colors disabled:opacity-40 ${
              isConfirmed
                ? 'bg-emerald-500/20 border border-emerald-400/50 text-emerald-300'
                : 'bg-emerald-500 text-zinc-950 hover:bg-emerald-400'
            }`}
          >
            <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{isConfirmed ? 'Подтверждено' : 'Верно (1-в-1)'}</span>
          </button>

          <button
            type="button"
            onClick={() => onRejectMatch(source.id)}
            className={`inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded border transition-colors ${
              isRejected
                ? 'border-red-500/50 bg-red-500/15 text-red-300'
                : 'border-white/15 bg-zinc-900 text-zinc-200 hover:bg-red-950/40 hover:border-red-500/40 hover:text-red-200'
            }`}
          >
            <Ban className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>В «Не найдены»</span>
          </button>
        </div>
      </div>

      {/* Side-by-Side Cover Comparison (Clean label without wedged provider) */}
      <div className="grid grid-cols-2 gap-4 items-start">
        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-zinc-400">Оригинал (Яндекс Музыка)</div>
          <CoverArt
            src={source.coverUrl}
            alt={`Обложка Яндекс Музыки: ${source.title}`}
            sizeClass="w-full aspect-square"
          />
          <div className="text-xs font-medium text-zinc-100 truncate" title={source.title}>
            {source.title}
            {source.version ? ` (${source.version})` : ''}
          </div>
          <div className="text-[11px] text-zinc-400 truncate" title={source.albumTitle || ''}>
            {source.albumTitle || 'Альбом не указан'}
          </div>
          <div className="text-[11px] font-mono text-zinc-500 tabular-nums">
            {source.releaseYear ?? '—'} · {formatDuration(source.durationMs)}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-zinc-400 truncate">
            {bestMatch ? 'Кандидат' : 'Кандидат не выбран'}
          </div>
          {bestMatch ? (
            (() => {
              const extLink = resolveCandidateExternalLink(bestMatch, targetService);
              return (
                <a
                  href={extLink.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`Открыть трек ${bestMatch.artists.join(', ')} — ${bestMatch.title} (${extLink.platformLabel})`}
                  title={`Нажмите, чтобы открыть трек в ${extLink.platformLabel}`}
                  className="group relative block rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                >
                  <CoverArt
                    src={bestMatch.coverUrl}
                    alt={`Обложка кандидата: ${bestMatch.title}`}
                    sizeClass="w-full aspect-square"
                  />
                  <span
                    aria-hidden="true"
                    className="absolute top-2 right-2 p-1 rounded bg-black/70 border border-white/15 text-zinc-200 group-hover:text-amber-300 group-hover:border-amber-400/50 transition-colors"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                  </span>
                  <span className="absolute inset-x-2 bottom-2 px-2 py-1 rounded bg-black/75 border border-white/15 text-[11px] font-medium text-amber-300 opacity-0 group-hover:opacity-100 transition-opacity inline-flex items-center justify-center gap-1.5">
                    <span>Открыть ({extLink.platformLabel})</span>
                    <ExternalLink className="w-3 h-3 shrink-0" aria-hidden="true" />
                  </span>
                </a>
              );
            })()
          ) : (
            <CoverArt
              src={null}
              alt="Обложка кандидата: отсутствует"
              sizeClass="w-full aspect-square"
            />
          )}
          <div className="text-xs font-medium text-zinc-100 truncate" title={bestMatch?.title || ''}>
            {bestMatch
              ? `${bestMatch.title}${
                  bestMatch.version &&
                  !bestMatch.title.toLowerCase().includes(bestMatch.version.toLowerCase())
                    ? ` (${bestMatch.version})`
                    : ''
                }`
              : 'Нет совпадения'}
          </div>
          <div
            className="text-[11px] text-zinc-400 truncate"
            title={
              bestMatch
                ? `${bestMatch.artists.join(', ')} · ${bestMatch.albumTitle}`
                : ''
            }
          >
            {bestMatch
              ? `${bestMatch.artists.join(', ')}${bestMatch.albumTitle ? ` · ${bestMatch.albumTitle}` : ''}`
              : 'Воспользуйтесь ручным поиском ниже'}
          </div>
          <div className="text-[11px] font-mono text-zinc-500 tabular-nums">
            {bestMatch?.releaseYear ?? '—'} · {formatDuration(bestMatch?.durationMs)}
            {durationDeltaSec !== null
              ? ` (${Number(durationDeltaSec) >= 0 ? '+' : ''}${durationDeltaSec}с)`
              : ''}
          </div>
        </div>
      </div>

      {/* Visual Cover Match & Score Summary */}
      <div className="p-3.5 rounded-md bg-[#0B0C10] border border-white/10 space-y-2.5">
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="text-zinc-400">Итоговая точность 1-в-1</span>
          <span className="font-mono font-semibold tabular-nums text-zinc-100">
            {breakdown.totalScore}%
            {breakdown.coverVisualScore !== null
              ? ` · Обложка ${breakdown.coverVisualScore}%`
              : ''}
          </span>
        </div>

        {bestMatch && (
          <button
            type="button"
            onClick={handleRecomputeCoverVisual}
            disabled={isComparingCovers}
            className="w-full inline-flex items-center justify-center gap-2 px-3 py-1.5 text-xs font-medium rounded border border-white/15 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 transition-colors"
          >
            <ImageIcon className="w-3.5 h-3.5" aria-hidden="true" />
            <span>
              {isComparingCovers
                ? 'Сравнение пикселей обложек…'
                : 'Сверить обложки по пикселям'}
            </span>
          </button>
        )}

        {!isDemoMode && bestMatch && isForeignProviderMatch(bestMatch, targetService) && (
          <div className="p-2 rounded border border-amber-400/40 bg-amber-950/25 text-xs text-amber-200 flex items-start gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              Кандидат из чужого каталога ({PROVIDER_LABEL[bestMatch.provider]}), а не{' '}
              {targetLabel}. Очистите чужой кэш или перепроверьте трек в {targetLabel}.
            </span>
          </div>
        )}

        {breakdown.warnings.length > 0 && (
          <ul className="space-y-1 text-xs text-amber-300">
            {breakdown.warnings.map((w, idx) => (
              <li key={idx} className="flex items-start gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{w}</span>
              </li>
            ))}
          </ul>
        )}

        {breakdown.reasons.length > 0 && (
          <ul className="space-y-1 text-xs text-emerald-400">
            {breakdown.reasons.map((r, idx) => (
              <li key={idx} className="flex items-start gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{r}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Alternatives Switcher (shown whenever >=1 candidates exist so user can always pick from missing/manual search) */}
      {alternatives.length > 0 && (
        <div className="space-y-2 pt-3 border-t border-white/10">
          <div className="text-xs font-semibold text-zinc-300">
            Найденные релизы ({alternatives.length}) — выберите нужный:
          </div>
          <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
            {alternatives.map((alt) => {
              const isActiveCandidate = bestMatch?.id === alt.candidate.id;
              const isChosenConfirmed = isActiveCandidate && breakdown.status === 'exact';
              const altLink = resolveCandidateExternalLink(alt.candidate, targetService);
              return (
                <div
                  key={alt.candidate.id}
                  className={`w-full flex items-center gap-2.5 p-2 rounded-md border transition-colors ${
                    isChosenConfirmed
                      ? 'border-emerald-400/60 bg-emerald-400/10'
                      : isActiveCandidate
                        ? 'border-amber-400/60 bg-amber-400/10'
                        : 'border-white/10 bg-[#0B0C10] hover:border-amber-400/50'
                  }`}
                >
                  <a
                    href={altLink.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`Открыть трек ${alt.candidate.artists.join(', ')} — ${alt.candidate.title} (${altLink.platformLabel})`}
                    title={`Открыть трек (${altLink.platformLabel})`}
                    className="group/alt relative shrink-0 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                  >
                    <CoverArt
                      src={alt.candidate.coverUrl}
                      alt={alt.candidate.albumTitle}
                      sizeClass="w-9 h-9"
                    />
                    <span
                      aria-hidden="true"
                      className="absolute inset-0 rounded-md bg-black/55 opacity-0 group-hover/alt:opacity-100 transition-opacity flex items-center justify-center text-amber-300"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </span>
                  </a>
                  <button
                    type="button"
                    onClick={() => onSelectCandidate(source.id, alt.candidate)}
                    className="min-w-0 flex-1 flex items-center justify-between gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 rounded"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-medium text-zinc-100 truncate">
                        {alt.candidate.title}
                        {alt.candidate.version &&
                        !alt.candidate.title
                          .toLowerCase()
                          .includes(alt.candidate.version.toLowerCase())
                          ? ` (${alt.candidate.version})`
                          : ''}
                      </div>
                      <div className="text-[11px] text-zinc-400 truncate">
                        {alt.candidate.artists.join(', ')} · {alt.candidate.albumTitle} ·{' '}
                        {alt.candidate.releaseYear ?? '—'} · {formatDuration(alt.candidate.durationMs)}
                      </div>
                    </div>
                    <div className="text-right font-mono tabular-nums text-[11px] shrink-0">
                      <div
                        className={
                          alt.breakdown.status === 'exact'
                            ? 'text-emerald-400 font-semibold'
                            : 'text-amber-300'
                        }
                      >
                        {alt.breakdown.totalScore}%
                      </div>
                      <div
                        className={
                          isChosenConfirmed
                            ? 'text-emerald-400'
                            : isActiveCandidate
                              ? 'text-amber-300'
                              : 'text-zinc-500'
                        }
                      >
                        {isChosenConfirmed ? '1-в-1 ✓' : isActiveCandidate ? 'В слоте' : 'Выбрать'}
                      </div>
                    </div>
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Manual Catalog Search (original artist & title) */}
      <form onSubmit={handleCustomSearch} className="pt-3 border-t border-white/10 space-y-2">
        <label htmlFor="manual-catalog-search" className="block text-xs font-medium text-zinc-300">
          Ручной поиск в {targetLabel}
        </label>

        <div className="flex gap-2">
          <input
            id="manual-catalog-search"
            type="text"
            value={customQuery}
            onChange={(e) => setCustomQuery(e.target.value)}
            placeholder={buildOriginalSearchQuery(source)}
            className="flex-1 h-8 px-2.5 text-xs rounded bg-[#0B0C10] border border-white/15 text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400"
          />
          <button
            type="submit"
            disabled={isSearching}
            aria-label="Искать релиз вручную"
            className="h-8 px-3 text-xs font-medium rounded bg-zinc-800 text-zinc-100 hover:bg-zinc-700 disabled:opacity-50 inline-flex items-center gap-1.5"
          >
            <Search className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{isSearching ? 'Поиск…' : 'Найти'}</span>
          </button>
        </div>
        {inspectorNote && <p className="text-xs text-zinc-400">{inspectorNote}</p>}
      </form>

      {/* Target Platform Links & Source Metadata */}
      <div className="pt-3 border-t border-white/10 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          {(() => {
            const directLink =
              targetService === 'spotify'
                ? bestMatch?.platformLinks.spotifyUrl
                : targetService === 'tidal'
                  ? bestMatch?.platformLinks.tidalUrl
                  : targetService === 'apple'
                    ? bestMatch?.platformLinks.appleMusicUrl
                    : bestMatch?.platformLinks.deezerUrl;

            const searchUrl = buildPlatformSearchUrl(
              buildOriginalSearchQuery(source),
              targetService
            );

            return (
              <>
                {directLink ? (
                  <a
                    href={directLink}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded bg-amber-400 text-zinc-950 hover:bg-amber-300 transition-colors"
                  >
                    <span>Открыть в {targetLabel}</span>
                    <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                  </a>
                ) : bestMatch ? (
                  <button
                    type="button"
                    onClick={handleResolveOdesli}
                    disabled={isResolvingLinks}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded border border-white/15 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
                  >
                    {isResolvingLinks && (
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    )}
                    <span>Найти ссылку {targetLabel}</span>
                  </button>
                ) : null}

                <a
                  href={searchUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded border border-white/15 bg-zinc-900 text-zinc-200 hover:bg-zinc-800"
                >
                  <span>Поиск в {targetLabel}</span>
                  <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                </a>
              </>
            );
          })()}
        </div>

        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
          <div>
            <dt className="text-zinc-500">Версия в ЯМ</dt>
            <dd className="text-zinc-200 mt-0.5">{source.version || 'Оригинал'}</dd>
          </div>
          <div>
            <dt className="text-zinc-500">Статус в ЯМ</dt>
            <dd className={`mt-0.5 ${source.available ? 'text-emerald-400' : 'text-red-400'}`}>
              {source.available ? 'Доступен' : source.unavailableReason || 'Недоступен'}
            </dd>
          </div>
          <div>
            <dt className="text-zinc-500">ISRC</dt>
            <dd className="font-mono text-zinc-200 mt-0.5">
              {bestMatch?.isrc || source.isrc || '—'}
            </dd>
          </div>
          <div>
            <dt className="text-zinc-500">Позиция в альбоме</dt>
            <dd className="font-mono tabular-nums text-zinc-200 mt-0.5">
              {source.trackPosition
                ? `Диск ${source.trackPosition.volume}, трек ${source.trackPosition.index}`
                : '—'}
            </dd>
          </div>
        </dl>
      </div>
    </aside>
  );
}
