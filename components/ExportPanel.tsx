'use client';

import { useState } from 'react';
import { Download, Copy, Check, FileJson, FileSpreadsheet, ListMusic, FileText } from 'lucide-react';
import { TargetService, TrackMatchRecord } from '@/lib/types';
import {
  generateCleanTextList,
  generateCsvExport,
  generateJsonArchive,
  generateM3u8Export,
} from '@/lib/export-generators';

export type ExportScope = 'all' | 'exact' | 'unavailable';

interface ExportPanelProps {
  records: TrackMatchRecord[];
  targetService?: TargetService;
}

const SERVICE_LABEL: Record<TargetService, string> = {
  spotify: 'Spotify',
  tidal: 'Tidal',
  apple: 'Apple Music',
  deezer: 'Deezer',
};

function downloadTextFile(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export default function ExportPanel({ records, targetService = 'spotify' }: ExportPanelProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [exportScope, setExportScope] = useState<ExportScope>('all');

  const exportSet =
    exportScope === 'unavailable'
      ? records.filter((r) => !r.source.available)
      : exportScope === 'exact'
        ? records.filter((r) => r.breakdown.status === 'exact')
        : records;

  async function handleCopy(id: string, content: string) {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 2000);
    } catch {
      // ignore clipboard error
    }
  }

  const formats = [
    {
      id: 'json',
      title: 'Полный архив JSON (100% метаданных)',
      description:
        'Все поля Яндекс Музыки, ссылки на оригинальные обложки 400×400, статусы доступности, ISRC, Tidal/Apple/Spotify ссылки и оценки совпадения.',
      filename: 'yandex-music-mirror.json',
      mime: 'application/json;charset=utf-8',
      icon: FileJson,
      build: () => generateJsonArchive(exportSet),
    },
    {
      id: 'csv',
      title: 'Таблица CSV для Excel и Google Sheets',
      description:
        'Кодировка UTF-8 BOM для корректной кириллицы: позиция, исполнитель, трек, версия, альбом, год, длительность, ISRC и прямые ссылки.',
      filename: 'yandex-music-mirror.csv',
      mime: 'text/csv;charset=utf-8',
      icon: FileSpreadsheet,
      build: () => generateCsvExport(exportSet),
    },
    {
      id: 'm3u8',
      title: 'Плейлист M3U8 (#EXTINF + #EXTISRC)',
      description:
        'Стандартный формат медиа-плейлистов с длительностью, альбомом и ISRC для импорта в десктопные каталогизаторы и медиаплееры.',
      filename: 'yandex-music-mirror.m3u8',
      mime: 'audio/x-mpegurl;charset=utf-8',
      icon: ListMusic,
      build: () => generateM3u8Export(exportSet),
    },
    {
      id: 'txt',
      title: 'Чистый текстовый список с альбомами',
      description:
        'Строки формата «Исполнитель - Трек (Версия) [Альбом]» с сохранением точного порядка лайков.',
      filename: 'yandex-music-mirror.txt',
      mime: 'text/plain;charset=utf-8',
      icon: FileText,
      build: () => generateCleanTextList(exportSet),
    },
  ];

  return (
    <section
      aria-labelledby="export-heading"
      className="border border-white/10 bg-[#12141A] rounded-lg p-6 space-y-5"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-white/10">
        <div>
          <h2 id="export-heading" className="text-xl font-bold text-zinc-100">
            Полный экспорт медиатеки ({exportSet.length} треков)
          </h2>
          <p className="text-sm text-zinc-400 mt-1">
            Выгружайте полный бэкап со всеми версиями, обложками и недоступными треками в один
            клик.
          </p>
        </div>

        <div className="flex items-center gap-1 p-1 rounded-md bg-[#0B0C10] border border-white/10 shrink-0 text-xs">
          <button
            type="button"
            onClick={() => setExportScope('all')}
            className={`px-2.5 py-1.5 rounded font-medium transition-colors whitespace-nowrap ${
              exportScope === 'all' ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            Все ({records.length})
          </button>
          <button
            type="button"
            onClick={() => setExportScope('exact')}
            className={`px-2.5 py-1.5 rounded font-medium transition-colors whitespace-nowrap ${
              exportScope === 'exact'
                ? 'bg-emerald-500/20 text-emerald-300'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            Готовые 1-в-1 ({SERVICE_LABEL[targetService]})
          </button>
          <button
            type="button"
            onClick={() => setExportScope('unavailable')}
            className={`px-2.5 py-1.5 rounded font-medium transition-colors whitespace-nowrap ${
              exportScope === 'unavailable'
                ? 'bg-zinc-800 text-zinc-100'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            Недоступные в ЯМ
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {formats.map((fmt) => {
          const Icon = fmt.icon;
          const isCopied = copiedId === fmt.id;
          return (
            <div
              key={fmt.id}
              className="p-4 rounded-md border border-white/10 bg-[#0B0C10] flex flex-col justify-between gap-4"
            >
              <div className="space-y-1.5">
                <div className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
                  <Icon className="w-4 h-4 text-amber-400 shrink-0" aria-hidden="true" />
                  <span>{fmt.title}</span>
                </div>
                <p className="text-xs text-zinc-400 leading-relaxed">{fmt.description}</p>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => downloadTextFile(fmt.filename, fmt.build(), fmt.mime)}
                  disabled={exportSet.length === 0}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded bg-amber-400 text-zinc-950 hover:bg-amber-300 disabled:opacity-50 transition-colors"
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Скачать {fmt.filename.split('.').pop()?.toUpperCase()}</span>
                </button>

                <button
                  type="button"
                  onClick={() => handleCopy(fmt.id, fmt.build())}
                  disabled={exportSet.length === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded border border-white/15 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 transition-colors"
                >
                  {isCopied ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                      <span>Скопировано</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Копировать</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
