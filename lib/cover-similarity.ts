export function toSafeCoverSrc(url: string | null | undefined): string | null {
  if (!url) return null;
  // Local static or relative assets render directly
  if (url.startsWith('/') || url.startsWith('data:')) {
    return url;
  }
  if (url.startsWith('https://')) {
    return `/api/image-proxy?url=${encodeURIComponent(url)}`;
  }
  return null;
}

/**
 * Pure brightness-, contrast-, and corner-badge-tolerant cover comparison (0..100)
 * for 16x16 RGB vectors (768 floats in 0..1).
 *
 * - Compensates for global brightness/gamma shifts between Yandex CDN and Spotify/Deezer CDNs.
 * - Trims top 12% outlier pixels so small stickers ("Parental Advisory", "Deluxe") do not tank the score.
 * - Separates genuinely different artwork (<50%) from near-identical artwork (85..100%).
 */
export function computeCoverVectorSimilarity(vecA: number[], vecB: number[]): number | null {
  if (vecA.length === 0 || vecA.length !== vecB.length) {
    return null;
  }

  const pixelCount = Math.floor(vecA.length / 3);
  if (pixelCount === 0) return null;

  const lumA = new Array<number>(pixelCount);
  const lumB = new Array<number>(pixelCount);
  let meanA = 0;
  let meanB = 0;

  for (let p = 0; p < pixelCount; p++) {
    const i = p * 3;
    const la = 0.299 * vecA[i] + 0.587 * vecA[i + 1] + 0.114 * vecA[i + 2];
    const lb = 0.299 * vecB[i] + 0.587 * vecB[i + 1] + 0.114 * vecB[i + 2];
    lumA[p] = la;
    lumB[p] = lb;
    meanA += la;
    meanB += lb;
  }
  meanA /= pixelCount;
  meanB /= pixelCount;

  let varA = 0;
  let varB = 0;
  let dotLum = 0;
  for (let p = 0; p < pixelCount; p++) {
    const da = lumA[p] - meanA;
    const db = lumB[p] - meanB;
    varA += da * da;
    varB += db * db;
    dotLum += da * db;
  }

  const stdA = Math.sqrt(varA / pixelCount);
  const stdB = Math.sqrt(varB / pixelCount);

  // Brightness-shifted RGB L1 difference per pixel, trimmed at best 88% pixels
  const brightnessShift = meanB - meanA;
  const pixelRgbDiffs = new Array<number>(pixelCount);
  for (let p = 0; p < pixelCount; p++) {
    const i = p * 3;
    const dr = Math.abs(vecA[i] + brightnessShift - vecB[i]);
    const dg = Math.abs(vecA[i + 1] + brightnessShift - vecB[i + 1]);
    const db = Math.abs(vecA[i + 2] + brightnessShift - vecB[i + 2]);
    pixelRgbDiffs[p] = (dr + dg + db) / 3;
  }
  pixelRgbDiffs.sort((a, b) => a - b);
  const keepCount = Math.max(1, Math.floor(pixelCount * 0.88));
  let trimmedRgbDiffSum = 0;
  for (let p = 0; p < keepCount; p++) {
    trimmedRgbDiffSum += pixelRgbDiffs[p];
  }
  const trimmedRgbSim = Math.max(0, 1 - (trimmedRgbDiffSum / keepCount) * 2.2);

  // Near-solid / minimalist flat covers (e.g., all-black square)
  if (stdA < 0.035 && stdB < 0.035) {
    let rawAbsSum = 0;
    for (let i = 0; i < vecA.length; i++) {
      rawAbsSum += Math.abs(vecA[i] - vecB[i]);
    }
    const flatSim = Math.max(0, 1 - (rawAbsSum / vecA.length) * 1.8);
    return Math.max(0, Math.min(100, Math.round(flatSim * 100)));
  }

  const denom = Math.sqrt(varA * varB);
  const lumCorr = denom > 1e-6 ? Math.max(0, dotLum / denom) : trimmedRgbSim;

  // Trimmed z-scored luminance structure similarity (robust to brightness, contrast, and small badges)
  const safeStdA = Math.max(stdA, 0.04);
  const safeStdB = Math.max(stdB, 0.04);
  const zDiffs = new Array<number>(pixelCount);
  for (let p = 0; p < pixelCount; p++) {
    const za = (lumA[p] - meanA) / safeStdA;
    const zb = (lumB[p] - meanB) / safeStdB;
    zDiffs[p] = Math.abs(za - zb);
  }
  zDiffs.sort((a, b) => a - b);
  let trimmedZSum = 0;
  for (let p = 0; p < keepCount; p++) {
    trimmedZSum += zDiffs[p];
  }
  const trimmedStructSim = Math.max(0, 1 - (trimmedZSum / keepCount) * 0.42);

  const combined = trimmedStructSim * 0.45 + lumCorr * 0.35 + trimmedRgbSim * 0.2;
  return Math.max(0, Math.min(100, Math.round(combined * 100)));
}

const MAX_FINGERPRINT_CACHE = 2000;
const fingerprintCache = new Map<string, number[]>();
const inFlightVectorLoads = new Map<string, Promise<number[] | null>>();

function setBoundedFingerprint(src: string, vec: number[]) {
  if (fingerprintCache.size >= MAX_FINGERPRINT_CACHE) {
    const oldest = fingerprintCache.keys().next().value;
    if (oldest) fingerprintCache.delete(oldest);
  }
  fingerprintCache.set(src, vec);
}

async function extractCoverVector(src: string): Promise<number[] | null> {
  if (typeof window === 'undefined') return null;
  if (fingerprintCache.has(src)) {
    return fingerprintCache.get(src) || null;
  }

  const existing = inFlightVectorLoads.get(src);
  if (existing) return existing;

  const loadPromise = new Promise<number[] | null>((resolve) => {
    let settled = false;
    const img = new Image();
    const finish = (vec: number[] | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      inFlightVectorLoads.delete(src);
      resolve(vec);
    };

    const timer = window.setTimeout(() => finish(null), 2000);

    img.crossOrigin = 'anonymous';
    img.referrerPolicy = 'no-referrer';
    img.onload = () => {
      try {
        const size = 16;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finish(null);
          return;
        }
        ctx.drawImage(img, 0, 0, size, size);
        const { data } = ctx.getImageData(0, 0, size, size);
        const vec: number[] = [];
        for (let i = 0; i < data.length; i += 4) {
          vec.push(data[i] / 255, data[i + 1] / 255, data[i + 2] / 255);
        }
        setBoundedFingerprint(src, vec);
        finish(vec);
      } catch {
        finish(null);
      }
    };
    img.onerror = () => finish(null);
    img.src = src;
  });

  inFlightVectorLoads.set(src, loadPromise);
  return loadPromise;
}

/**
 * Computes visual similarity (0..100) between two album covers using a 16x16 RGB grid
 * + structural correlation comparison in browser Canvas.
 */
export async function computeCoverSimilarity(
  sourceUrl: string | null | undefined,
  candidateUrl: string | null | undefined
): Promise<number | null> {
  const safeA = toSafeCoverSrc(sourceUrl);
  const safeB = toSafeCoverSrc(candidateUrl);
  if (!safeA || !safeB) return null;
  if (safeA === safeB) return 100;

  const [vecA, vecB] = await Promise.all([
    extractCoverVector(safeA),
    extractCoverVector(safeB),
  ]);

  if (!vecA || !vecB || vecA.length !== vecB.length) {
    return null;
  }

  return computeCoverVectorSimilarity(vecA, vecB);
}
