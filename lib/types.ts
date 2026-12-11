export type MatchStatus = 'exact' | 'review' | 'missing' | 'pending';

export type TransferStatus = 'pending' | 'queued' | 'transferred' | 'reliked' | 'skipped' | 'error';

export type TargetService = 'spotify' | 'tidal' | 'apple' | 'deezer';

export interface TargetSession {
  service: TargetService;
  token: string;
  clientToken?: string | null;
  userId?: string | null;
  countryCode?: string | null;
  displayName?: string | null;
  connectedAt: string;
}

export interface YandexTrack {
  index: number; // 1-based position in liked tracks
  id: string;
  albumId: string | null;
  title: string;
  version: string | null;
  artists: string[];
  albumTitle: string | null;
  albumVersion: string | null;
  releaseYear: number | null;
  releaseDate: string | null;
  durationMs: number | null;
  coverUrl: string | null;
  available: boolean;
  unavailableReason: string | null;
  contentWarning: 'explicit' | 'clean' | null;
  genre: string | null;
  isrc: string | null;
  trackPosition: { volume: number; index: number } | null;
  likedAt: string | null;
}

export interface PlatformLinks {
  tidalUrl?: string;
  tidalId?: string;
  spotifyUrl?: string;
  spotifyId?: string;
  appleMusicUrl?: string;
  deezerUrl?: string;
  deezerId?: string;
  youtubeMusicUrl?: string;
  songLinkUrl?: string;
}

export interface CandidateTrack {
  id: string;
  provider: 'spotify' | 'tidal' | 'itunes' | 'deezer' | 'musicbrainz' | 'odesli' | 'demo';
  title: string;
  version: string | null;
  artists: string[];
  albumTitle: string;
  albumType: 'album' | 'single' | 'ep' | 'compilation' | 'unknown';
  releaseYear: number | null;
  durationMs: number;
  coverUrl: string | null;
  isrc: string | null;
  explicit: boolean;
  previewUrl: string | null;
  platformLinks: PlatformLinks;
}

export interface MatchBreakdown {
  titleScore: number;
  artistScore: number;
  versionScore: number;
  albumReleaseScore: number;
  durationScore: number;
  coverVisualScore: number | null; // 0..100 visual cover similarity
  totalScore: number; // 0..100
  status: MatchStatus;
  reasons: string[];
  warnings: string[];
}

export interface RankedCandidate {
  candidate: CandidateTrack;
  breakdown: MatchBreakdown;
}

export interface TrackMatchRecord {
  source: YandexTrack;
  bestMatch: CandidateTrack | null;
  breakdown: MatchBreakdown;
  alternatives: RankedCandidate[];
  manualOverride: boolean;
  userDecision?: 'confirmed' | 'rejected' | null;
  rejectedCandidateIds?: string[];
  transferStatus: TransferStatus;
}

export interface LibraryStats {
  total: number;
  available: number;
  unavailable: number;
  exact: number;
  review: number;
  missing: number;
  pending: number;
}
