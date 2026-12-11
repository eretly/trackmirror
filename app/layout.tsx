import type { Metadata } from 'next';
import { Manrope, Public_Sans, JetBrains_Mono } from 'next/font/google';
import './globals.css';

const manrope = Manrope({
  subsets: ['latin', 'cyrillic'],
  weight: ['400', '600', '700'],
  variable: '--font-manrope',
  display: 'swap',
});

const publicSans = Public_Sans({
  subsets: ['latin'],
  weight: ['400', '600'],
  variable: '--font-public-sans',
  display: 'swap',
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin', 'cyrillic'],
  weight: ['400', '600'],
  variable: '--font-jetbrains-mono',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'TrackMirror — Точный 1-в-1 перенос Яндекс Музыки',
  description:
    'Студия точного 1-в-1 переноса и полной архивации медиатеки Яндекс Музыки по обложкам, версиям и позиции.',
  openGraph: {
    title: 'TrackMirror — Точный 1-в-1 перенос Яндекс Музыки',
    description:
      'Студия точного 1-в-1 переноса и полной архивации медиатеки Яндекс Музыки по обложкам, версиям и позиции.',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'TrackMirror — Точный 1-в-1 перенос Яндекс Музыки',
    description:
      'Студия точного 1-в-1 переноса и полной архивации медиатеки Яндекс Музыки по обложкам, версиям и позиции.',
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="ru"
      className={`${manrope.variable} ${publicSans.variable} ${jetbrainsMono.variable}`}
    >
      <body
        suppressHydrationWarning
        className="min-h-screen bg-[#0B0C10] text-zinc-100 antialiased selection:bg-amber-400/25 selection:text-amber-200"
      >
        {children}
      </body>
    </html>
  );
}
