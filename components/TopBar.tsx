'use client';

import { RefreshCw } from 'lucide-react';

export type ActiveTab = 'matching' | 'transfer' | 'export';

interface TopBarProps {
  activeTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  totalTracks: number;
  reviewCount: number;
  exactCount: number;
  primaryLabel: string;
  primaryDisabled: boolean;
  isBusy: boolean;
  onPrimaryAction: () => void;
}

export default function TopBar({
  activeTab,
  onSelectTab,
  totalTracks,
  reviewCount,
  exactCount,
  primaryLabel,
  primaryDisabled,
  isBusy,
  onPrimaryAction,
}: TopBarProps) {
  const navItems: Array<{ id: ActiveTab; label: string }> = [
    {
      id: 'matching',
      label:
        totalTracks > 0
          ? reviewCount > 0
            ? `Сверка (${totalTracks} · ${reviewCount})`
            : `Сверка (${totalTracks})`
          : 'Сверка',
    },
    {
      id: 'transfer',
      label: exactCount > 0 ? `Перенос (${exactCount})` : 'Перенос',
    },
    { id: 'export', label: 'Бэкап' },
  ];

  return (
    <header className="sticky top-0 z-30 border-b border-white/10 bg-[#0B0C10]/95 backdrop-blur-sm">
      <div className="max-w-[1200px] mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-8">
        {/* Zone 1: Single-element wordmark */}
        <button
          type="button"
          onClick={() => onSelectTab('matching')}
          className="text-lg font-bold tracking-tight text-zinc-100 hover:text-white transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 rounded"
        >
          TrackMirror
        </button>

        {/* Zone 2: 3 concise single-line nav links */}
        <nav aria-label="Основные разделы" className="hidden md:flex items-center gap-6">
          {navItems.map((item) => {
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`py-4 text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
                  isActive
                    ? 'border-amber-400 text-zinc-100'
                    : 'border-transparent text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: 1 primary action */}
        <div className="shrink-0">
          <button
            type="button"
            onClick={onPrimaryAction}
            disabled={primaryDisabled}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-md bg-amber-400 text-zinc-950 hover:bg-amber-300 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
          >
            {isBusy && <RefreshCw className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
            <span>{primaryLabel}</span>
          </button>
        </div>
      </div>

      {/* Compact mobile nav row */}
      <nav
        aria-label="Мобильная навигация"
        className="md:hidden flex items-center gap-4 overflow-x-auto px-4 border-t border-white/5"
      >
        {navItems.map((item) => {
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectTab(item.id)}
              className={`py-2.5 text-xs font-medium border-b-2 whitespace-nowrap shrink-0 ${
                isActive ? 'border-amber-400 text-zinc-100' : 'border-transparent text-zinc-400'
              }`}
            >
              {item.label}
            </button>
          );
        })}
      </nav>
    </header>
  );
}
