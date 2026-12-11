'use client';

import { useState } from 'react';
import { Disc3 } from 'lucide-react';
import { toSafeCoverSrc } from '@/lib/cover-similarity';

interface CoverArtProps {
  src: string | null | undefined;
  alt: string;
  sizeClass?: string;
}

export default function CoverArt({
  src,
  alt,
  sizeClass = 'w-10 h-10',
}: CoverArtProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const safeSrc = toSafeCoverSrc(src);
  const failed = Boolean(safeSrc && failedSrc === safeSrc);

  if (!safeSrc || failed) {
    return (
      <div
        className={`${sizeClass} shrink-0 rounded-md border border-white/10 bg-zinc-900 flex items-center justify-center text-zinc-600`}
        aria-label={alt}
      >
        <Disc3 className="w-1/2 h-1/2" aria-hidden="true" />
      </div>
    );
  }

  return (
    <div
      className={`${sizeClass} shrink-0 rounded-md overflow-hidden border border-white/10 bg-zinc-900`}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={safeSrc}
        alt={alt}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setFailedSrc(safeSrc)}
        className="w-full h-full object-cover"
      />
    </div>
  );
}
