'use client';

import { useMemo, useState } from 'react';
import {
  Search,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Clock,
  ChevronLeft,
  ChevronRight,
  Ban,
  Check,
  ExternalLink,
} from 'lucide-react';
import { TargetService, TrackMatchRecord } from '@/lib/types';
import { formatDuration, resolveCandidateExternalLink } from '@/lib/matcher';
import CoverArt from './CoverArt';

export type TrackFilter = 'all' | 'exact' | 'review' | 'unavailable' | 'missing' | 'pending';

interface TrackTableProps {
  mode: 'library' | 'matching';
  records: TrackMatchRecord[];
  selectedTrackId: string | null;
  onSelectTrack: (trackId: string) => void;
  onConfirmMatch?: (trackId: string) => void;
  onRejectMatch?: (trackId: string) => void;
  activeFilter: TrackFilter;
  onChangeFilter: (filter: TrackFilter) => void;
  searchQuery: string;
  onChangeSearch: (query: string) => void;
  compact?: boolean;
  targetService?: TargetService;
}

const LIBRARY_FILTER_OPTIONS: Array<{ id: TrackFilter; label: string }> = [
  { id: 'all', label: 'Все' },
  { id: 'unavailable', label: 'Недоступные в ЯМ' },
  { id: 'exact', label: 'Готовы 1-в-1' },
  { id: 'review', label: 'На проверке' },
  { id: 'missing', label: 'Не найдены' },
];

const MATCHING_FILTER_OPTIONS: Array<{ id: TrackFilter; label: string }> = [
  { id: 'review', label: 'На проверку' },
  { id: 'missing', label: 'Не найдены' },
  { id: 'exact', label: 'Готовы 1-в-1' },
  { id: 'pending', label: 'В очереди' },
  { id: 'all', label: 'Все' },
];

export function filterTrackRecords(
  records: TrackMatchRecord[],
  activeFilter: TrackFilter,
  searchQuery: string
): TrackMatchRecord[] {
  const q = searchQuery.trim().toLowerCase();
  return records.filter((r) => {
    if (activeFilter === 'exact' && r.breakdown.status !== 'exact') return false;
    if (activeFilter === 'review' && r.breakdown.status !== 'review') return false;
    if (activeFilter === 'missing' && r.breakdown.status !== 'missing') return false;
    if (activeFilter === 'pending' && r.breakdown.status !== 'pending') return false;
    if (activeFilter === 'unavailable' && r.source.available) return false;

    if (!q) return true;
    const haystack = [
      r.source.title,
      r.source.version || '',
      r.source.artists.join(' '),
      r.source.albumTitle || '',
      r.source.id,
      r.bestMatch?.title || '',
      r.bestMatch?.isrc || r.source.isrc || '',
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

export default function TrackTable({
  mode,
  records,
  selectedTrackId,
  onSelectTrack,
  onConfirmMatch,
  onRejectMatch,
  activeFilter,
  onChangeFilter,
  searchQuery,
  onChangeSearch,
  compact = false,
  targetService = 'spotify',
}: TrackTableProps) {
  const [pageSize, setPageSize] = useState<number>(50);
  const [page, setPage] = useState<number>(1);

  const filterOptions = mode === 'matching' ? MATCHING_FILTER_OPTIONS : LIBRARY_FILTER_OPTIONS;

  const counts = useMemo(() => {
    let exact = 0;
    let review = 0;
    let unavailable = 0;
    let missing = 0;
    let pending = 0;
    for (const r of records) {
      if (r.breakdown.status === 'exact') exact++;
      else if (r.breakdown.status === 'review') review++;
      else if (r.breakdown.status === 'missing') missing++;
      else pending++;
      if (!r.source.available) unavailable++;
    }
    return { all: records.length, exact, review, unavailable, missing, pending };
  }, [records]);

  const filtered = useMemo(
    () => filterTrackRecords(records, activeFilter, searchQuery),
    [records, activeFilter, searchQuery]
  );

  const totalPages = pageSize === 0 ? 1 : Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const visibleRows = useMemo(() => {
    if (pageSize === 0) return filtered;
    const start = (safePage - 1) * pageSize;
    return filtered.slice(start, start + pageSize);
  }, [filtered, pageSize, safePage]);

  function handleFilterClick(filter: TrackFilter) {
    onChangeFilter(filter);
    setPage(1);
  }

  return (
    <section
      aria-label={mode === 'library' ? 'Таблица треков медиатеки' : 'Таблица сверки и разбора треков'}
      className="border border-white/10 bg-[#12141A] rounded-lg overflow-hidden"
    >
      {/* Toolbar */}
      <div className="p-4 border-b border-white/10 flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Segmented filter buttons */}
          <div className="flex items-center gap-1 p-1 rounded-md bg-[#0B0C10] border border-white/10 overflow-x-auto max-w-full">
            {filterOptions.map((opt) => {
              const isActive = activeFilter === opt.id;
              const count = counts[opt.id];
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => handleFilterClick(opt.id)}
                  className={`px-2.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
                    isActive
                      ? 'bg-zinc-800 text-zinc-100'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {opt.label}{' '}
                  <span className="font-mono tabular-nums text-zinc-500 ml-1">{count}</span>
                </button>
              );
            })}
          </div>

          {/* Search & Page size */}
          <div className="flex flex-wrap items-center gap-3 flex-1 justify-end min-w-[260px]">
            <div className="relative flex-1 sm:w-72">
              <label htmlFor="track-search" className="sr-only">
                Поиск по названию, артисту, альбому или ISRC
              </label>
              <Search
                className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                id="track-search"
                type="search"
                value={searchQuery}
                onChange={(e) => {
                  onChangeSearch(e.target.value);
                  setPage(1);
                }}
                placeholder="Поиск трека, артиста, ISRC…"
                className="w-full h-9 pl-9 pr-3 text-xs rounded-md bg-[#0B0C10] border border-white/15 text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400"
              />
            </div>

            <div className="flex items-center gap-2 text-xs text-zinc-400 shrink-0">
              <label htmlFor="page-size-select">Показать:</label>
              <select
                id="page-size-select"
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setPage(1);
                }}
                className="h-9 px-2.5 text-xs font-mono rounded-md bg-[#0B0C10] border border-white/15 text-zinc-200 focus:outline-none focus:border-amber-400"
              >
                <option value={50}>50</option>
                <option value={100}>100</option>
                <option value={250}>250</option>
                <option value={0}>Все ({filtered.length})</option>
              </select>
            </div>
          </div>
        </div>
      </div>

      {/* Data Table */}
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse min-w-[580px] sm:min-w-0 sm:table-fixed">
          <thead>
            <tr className="border-b border-white/10 text-[11px] font-semibold text-zinc-400 bg-[#0F1116]">
              <th className="py-2.5 pl-3 pr-2 w-11 text-right font-mono">#</th>
              <th className="py-2.5 px-3">Трек и версия (Яндекс Музыка)</th>
              {!compact && mode === 'library' && (
                <th className="py-2.5 px-3 hidden md:table-cell w-48">Альбом и год</th>
              )}
              {mode === 'library' && <th className="py-2.5 px-3 w-28">Доступ в ЯМ</th>}
              {!compact && (
                <th className="py-2.5 px-3 w-16 text-right font-mono hidden sm:table-cell">
                  Время
                </th>
              )}
              <th className="py-2.5 px-3">Найденный кандидат</th>
              <th
                className={`py-2.5 pl-2 pr-3 sm:pr-4 text-right whitespace-nowrap ${
                  compact
                    ? 'w-[144px] 2xl:w-[212px]'
                    : mode === 'matching'
                      ? 'w-[216px]'
                      : 'w-[152px]'
                }`}
              >
                {mode === 'matching' ? 'Статус / решение' : 'Совпадение'}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/[0.06] text-xs">
            {visibleRows.length === 0 ? (
              <tr>
                <td colSpan={7} className="py-12 text-center text-sm text-zinc-400">
                  {activeFilter === 'review'
                    ? 'Все спорные треки разобраны — проверять больше нечего.'
                    : 'По текущему фильтру треки не найдены.'}
                </td>
              </tr>
            ) : (
              visibleRows.map((record) => {
                const { source, bestMatch, breakdown } = record;
                const isSelected = selectedTrackId === source.id;

                return (
                  <tr
                    key={`${source.index}-${source.id}`}
                    className={`transition-colors ${
                      isSelected ? 'bg-amber-400/10' : 'hover:bg-white/[0.03]'
                    }`}
                  >
                    <td className="py-2.5 pl-3 pr-2 text-right font-mono tabular-nums text-zinc-500">
                      {source.index}
                    </td>

                    <td className="py-2.5 px-3 min-w-0">
                      <button
                        type="button"
                        onClick={() => onSelectTrack(source.id)}
                        aria-label={`Открыть инспектор для ${source.artists.join(', ')} — ${source.title}`}
                        className="flex items-center gap-2.5 text-left w-full min-w-0 group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 rounded"
                      >
                        <CoverArt
                          src={source.coverUrl}
                          alt={`Обложка ${source.albumTitle || source.title}`}
                          sizeClass="w-9 h-9"
                        />
                        <div className="min-w-0 flex-1 overflow-hidden">
                          <div className="font-semibold text-zinc-100 group-hover:text-amber-300 transition-colors truncate">
                            {source.title}
                            {source.version &&
                            !source.title.toLowerCase().includes(source.version.toLowerCase()) ? (
                              <span className="text-zinc-400 font-normal ml-1.5">
                                ({source.version})
                              </span>
                            ) : null}
                          </div>
                          <div className="text-zinc-400 truncate">
                            {source.artists.join(', ')}
                            {source.contentWarning === 'explicit' ? (
                              <span className="text-zinc-500"> · E</span>
                            ) : null}
                          </div>
                        </div>
                      </button>
                    </td>

                    {!compact && mode === 'library' && (
                      <td className="py-2.5 px-3 hidden md:table-cell text-zinc-300 min-w-0">
                        <div className="truncate">
                          {source.albumTitle || <span className="text-zinc-500">Без альбома</span>}
                        </div>
                        <div className="text-[11px] text-zinc-500 font-mono tabular-nums">
                          {source.releaseYear ?? '—'}
                          {source.albumVersion ? ` · ${source.albumVersion}` : ''}
                        </div>
                      </td>
                    )}

                    {mode === 'library' && (
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        {source.available ? (
                          <span className="inline-flex items-center gap-1.5 text-emerald-400">
                            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                            <span>Доступен</span>
                          </span>
                        ) : (
                          <span
                            className="inline-flex items-center gap-1.5 text-red-400"
                            title={source.unavailableReason || 'Недоступен'}
                          >
                            <Ban className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                            <span>Недоступен</span>
                          </span>
                        )}
                      </td>
                    )}

                    {!compact && (
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-zinc-300 whitespace-nowrap hidden sm:table-cell">
                        {formatDuration(source.durationMs)}
                      </td>
                    )}

                    <td className="py-2.5 px-3 min-w-0">
                      {bestMatch ? (
                        (() => {
                          const extLink = resolveCandidateExternalLink(bestMatch, targetService);
                          return (
                            <div className="flex items-center gap-2.5 min-w-0">
                              <a
                                href={extLink.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                aria-label={`Открыть трек ${bestMatch.artists.join(', ')} — ${bestMatch.title} (${extLink.platformLabel})`}
                                title={`Открыть найденный трек (${extLink.platformLabel})`}
                                className="group/cover relative shrink-0 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                              >
                                <CoverArt
                                  src={bestMatch.coverUrl}
                                  alt={`Обложка кандидата ${bestMatch.albumTitle}`}
                                  sizeClass="w-8 h-8"
                                />
                                <span
                                  aria-hidden="true"
                                  className="absolute inset-0 rounded-md bg-black/55 opacity-0 group-hover/cover:opacity-100 transition-opacity flex items-center justify-center text-amber-300"
                                >
                                  <ExternalLink className="w-3.5 h-3.5" />
                                </span>
                              </a>
                              <button
                                type="button"
                                onClick={() => onSelectTrack(source.id)}
                                className="min-w-0 flex-1 overflow-hidden text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 rounded"
                              >
                                <div className="text-zinc-200 hover:text-amber-300 transition-colors truncate">
                                  {bestMatch.title}
                                  {bestMatch.version &&
                                  !bestMatch.title
                                    .toLowerCase()
                                    .includes(bestMatch.version.toLowerCase()) ? (
                                    <span className="text-zinc-400 ml-1">({bestMatch.version})</span>
                                  ) : null}
                                </div>
                                <div className="text-[11px] text-zinc-500 truncate">
                                  {bestMatch.artists.join(', ')}
                                  {bestMatch.albumTitle ? ` · ${bestMatch.albumTitle}` : ''}
                                  {bestMatch.releaseYear ? ` · ${bestMatch.releaseYear}` : ''}
                                </div>
                              </button>
                            </div>
                          );
                        })()
                      ) : (
                        <button
                          type="button"
                          onClick={() => onSelectTrack(source.id)}
                          className="text-left text-zinc-400 hover:text-amber-300 transition-colors truncate max-w-full block"
                        >
                          {breakdown.status === 'pending'
                            ? 'Ожидает сверки'
                            : record.userDecision === 'rejected'
                              ? 'Отброшен · Найти вручную'
                              : 'Не найден · Искать вручную'}
                        </button>
                      )}
                    </td>

                    <td className="py-2.5 pl-2 pr-3 sm:pr-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => onSelectTrack(source.id)}
                          title={
                            breakdown.status === 'review'
                              ? `Проверить · ${breakdown.totalScore}%`
                              : breakdown.status === 'exact'
                                ? `1-в-1 · ${breakdown.totalScore}%`
                                : undefined
                          }
                          className="inline-flex items-center justify-end gap-1 font-mono tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 rounded px-1 py-0.5"
                        >
                          {breakdown.status === 'exact' && (
                            <>
                              <CheckCircle2
                                className="w-3.5 h-3.5 text-emerald-400 shrink-0"
                                aria-hidden="true"
                              />
                              <span className="text-emerald-400 font-semibold">
                                <span className={compact ? 'hidden 2xl:inline' : ''}>
                                  1-в-1 ·{' '}
                                </span>
                                {breakdown.totalScore}%
                              </span>
                            </>
                          )}
                          {breakdown.status === 'review' && (
                            <>
                              <AlertTriangle
                                className="w-3.5 h-3.5 text-amber-400 shrink-0"
                                aria-hidden="true"
                              />
                              <span className="text-amber-300 font-semibold">
                                <span className={compact ? 'hidden 2xl:inline' : ''}>
                                  Проверить ·{' '}
                                </span>
                                {breakdown.totalScore}%
                              </span>
                            </>
                          )}
                          {breakdown.status === 'missing' && (
                            <>
                              <XCircle
                                className="w-3.5 h-3.5 text-red-400 shrink-0"
                                aria-hidden="true"
                              />
                              <span className="text-red-400">
                                {record.userDecision === 'rejected' ? 'Отброшен' : 'Не найден'}
                              </span>
                            </>
                          )}
                          {breakdown.status === 'pending' && (
                            <>
                              <Clock
                                className="w-3.5 h-3.5 text-zinc-500 shrink-0"
                                aria-hidden="true"
                              />
                              <span className="text-zinc-400">В очереди</span>
                            </>
                          )}
                        </button>

                        {mode === 'matching' &&
                          breakdown.status === 'review' &&
                          onConfirmMatch &&
                          onRejectMatch && (
                            <div className="inline-flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                onClick={() => onConfirmMatch(source.id)}
                                aria-label={`Подтвердить 1-в-1: ${source.title}`}
                                title="Верно (1-в-1)"
                                className="p-1.5 rounded border border-emerald-500/35 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500 hover:text-zinc-950 transition-colors"
                              >
                                <Check className="w-3.5 h-3.5" aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                onClick={() => onRejectMatch(source.id)}
                                aria-label={`Отбросить в не найдены: ${source.title}`}
                                title="Отбросить в «Не найдены»"
                                className="p-1.5 rounded border border-white/10 bg-zinc-800 text-zinc-300 hover:bg-red-500/30 hover:text-red-200 transition-colors"
                              >
                                <Ban className="w-3.5 h-3.5" aria-hidden="true" />
                              </button>
                            </div>
                          )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination Footer */}
      {totalPages > 1 && (
        <div className="px-4 py-3 border-t border-white/10 flex items-center justify-between text-xs text-zinc-400">
          <div className="font-mono tabular-nums">
            Показано {visibleRows.length} из {filtered.length} · Стр. {safePage} / {totalPages}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={safePage <= 1}
              aria-label="Предыдущая страница"
              className="p-1.5 rounded border border-white/15 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
            >
              <ChevronLeft className="w-4 h-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={safePage >= totalPages}
              aria-label="Следующая страница"
              className="p-1.5 rounded border border-white/15 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
            >
              <ChevronRight className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
