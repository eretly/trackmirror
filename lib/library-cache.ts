import {
  CandidateTrack,
  MatchBreakdown,
  RankedCandidate,
  TargetService,
  TrackMatchRecord,
  TransferStatus,
  YandexTrack,
} from './types';

export interface CachedAccount {
  uid: string;
  login: string;
  displayName: string;
}

export interface CachedLibrarySnapshot {
  account: CachedAccount | null;
  tracks: YandexTrack[];
  updatedAt: string;
}

export interface CachedMatchEntry {
  bestMatch: CandidateTrack | null;
  breakdown: MatchBreakdown;
  alternatives: RankedCandidate[];
  manualOverride: boolean;
  userDecision?: 'confirmed' | 'rejected' | null;
  rejectedCandidateIds?: string[];
  transferStatus: TransferStatus;
  cachedAt: string;
}

export interface CachedServiceMatches {
  key: string;
  entries: Record<string, CachedMatchEntry>;
  updatedAt: string;
}

const DB_NAME = 'trackmirror_cache_v1';
const DB_VERSION = 1;
const STORE_LIBRARY = 'library';
const STORE_MATCHES = 'matches';

let cachedDbPromise: Promise<IDBDatabase | null> | null = null;

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !window.indexedDB) {
    return Promise.resolve(null);
  }
  if (cachedDbPromise) return cachedDbPromise;

  cachedDbPromise = new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_LIBRARY)) {
          db.createObjectStore(STORE_LIBRARY);
        }
        if (!db.objectStoreNames.contains(STORE_MATCHES)) {
          db.createObjectStore(STORE_MATCHES);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          cachedDbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        cachedDbPromise = null;
        resolve(null);
      };
    } catch {
      cachedDbPromise = null;
      resolve(null);
    }
  });

  return cachedDbPromise;
}

export function createEmptyRecord(track: YandexTrack): TrackMatchRecord {
  return {
    source: track,
    bestMatch: null,
    breakdown: {
      titleScore: 0,
      artistScore: 0,
      versionScore: 0,
      albumReleaseScore: 0,
      durationScore: 0,
      coverVisualScore: null,
      totalScore: 0,
      status: 'pending',
      reasons: [],
      warnings: [],
    },
    alternatives: [],
    manualOverride: false,
    userDecision: null,
    rejectedCandidateIds: [],
    transferStatus: 'pending',
  };
}

export function mergeTracksWithCache(
  tracks: YandexTrack[],
  cachedEntries: Record<string, CachedMatchEntry>
): TrackMatchRecord[] {
  return tracks.map((track) => {
    const cached = cachedEntries[track.id];
    if (!cached) {
      return createEmptyRecord(track);
    }
    return {
      source: track,
      bestMatch: cached.bestMatch,
      breakdown: cached.breakdown,
      alternatives: cached.alternatives || [],
      manualOverride: Boolean(cached.manualOverride),
      userDecision: cached.userDecision ?? null,
      rejectedCandidateIds: cached.rejectedCandidateIds ?? [],
      transferStatus: cached.transferStatus || 'pending',
    };
  });
}

export function buildMatchCacheKey(accountUid: string | null | undefined, service: TargetService): string {
  return `${accountUid || 'local'}:${service}`;
}

export async function saveLibrarySnapshot(
  account: CachedAccount | null,
  tracks: YandexTrack[]
): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  try {
    const payload: CachedLibrarySnapshot = {
      account,
      tracks,
      updatedAt: new Date().toISOString(),
    };
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_LIBRARY, 'readwrite');
      tx.objectStore(STORE_LIBRARY).put(payload, 'current');
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // ignore cache write failure
  }
}

export async function loadLibrarySnapshot(): Promise<CachedLibrarySnapshot | null> {
  const db = await openCacheDb();
  if (!db) return null;
  try {
    return await new Promise<CachedLibrarySnapshot | null>((resolve) => {
      const tx = db.transaction(STORE_LIBRARY, 'readonly');
      const req = tx.objectStore(STORE_LIBRARY).get('current');
      req.onsuccess = () => resolve((req.result as CachedLibrarySnapshot | undefined) || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function saveServiceMatchCache(
  accountUid: string | null | undefined,
  service: TargetService,
  records: TrackMatchRecord[]
): Promise<string> {
  const updatedAt = new Date().toISOString();
  const db = await openCacheDb();
  if (!db) return updatedAt;

  const entries: Record<string, CachedMatchEntry> = {};
  for (const r of records) {
    if (
      r.breakdown.status === 'pending' &&
      !r.manualOverride &&
      r.alternatives.length === 0 &&
      r.transferStatus === 'pending'
    ) {
      continue;
    }
    entries[r.source.id] = {
      bestMatch: r.bestMatch,
      breakdown: r.breakdown,
      alternatives: r.alternatives,
      manualOverride: r.manualOverride,
      userDecision: r.userDecision ?? null,
      rejectedCandidateIds: r.rejectedCandidateIds ?? [],
      transferStatus: r.transferStatus,
      cachedAt: updatedAt,
    };
  }

  const key = buildMatchCacheKey(accountUid, service);
  const payload: CachedServiceMatches = {
    key,
    entries,
    updatedAt,
  };

  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_MATCHES, 'readwrite');
      tx.objectStore(STORE_MATCHES).put(payload, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // ignore cache write failure
  }

  return updatedAt;
}

export async function loadServiceMatchCache(
  accountUid: string | null | undefined,
  service: TargetService
): Promise<CachedServiceMatches | null> {
  const db = await openCacheDb();
  if (!db) return null;
  const key = buildMatchCacheKey(accountUid, service);
  try {
    return await new Promise<CachedServiceMatches | null>((resolve) => {
      const tx = db.transaction(STORE_MATCHES, 'readonly');
      const req = tx.objectStore(STORE_MATCHES).get(key);
      req.onsuccess = () => resolve((req.result as CachedServiceMatches | undefined) || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function clearServiceMatchCache(
  accountUid: string | null | undefined,
  service: TargetService
): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  const key = buildMatchCacheKey(accountUid, service);
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_MATCHES, 'readwrite');
      tx.objectStore(STORE_MATCHES).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // ignore
  }
}
