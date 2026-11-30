/**
 * Frontend copy of the coverage contract.
 * Source of truth: Luis's "Coverage overlay and route progress, final contract
 * reply" of 25 November 2026, items C-01 to C-09.
 * If the backend schema changes, change it here in the same PR.
 *
 * Coverage is the ground the camera is estimated to have observed during the
 * autonomous search. The backend owns every part of that estimate. The frontend
 * decodes what it is sent and draws it, and never computes coverage itself.
 */

/** [longitude, latitude], the order MapLibre uses for image source coordinates. */
export type LonLat = readonly [number, number];

/**
 * A tile's four geographic corners in NW, NE, SE, SW order.
 *
 * That is MapLibre's image-source corner order, so the tuple goes straight into a
 * source without being reordered. The backend derives these from the session frame,
 * which is why the frontend needs no projection of its own.
 */
export type TileCorners = readonly [LonLat, LonLat, LonLat, LonLat];

/** One tile's newly observed cells. Corners arrive on every update, first or not. */
export interface CoverageTileUpdate {
  /** Signed. Increases south. */
  tileRow: number;
  /** Signed. Increases east. */
  tileCol: number;
  cornersLonLat: TileCorners;
  /** Cell indices newly observed since the previous revision. May be empty. */
  addedCells: number[];
}

/** One tile's complete observed set, as returned by GET /api/coverage. */
export interface CoverageTileSnapshot {
  tileRow: number;
  tileCol: number;
  cornersLonLat: TileCorners;
  /** Base64 of 2048 bytes. Bit i is cell i, least significant bit first. */
  observedBitmap: string;
}

/**
 * The parts of a coverage payload that describe the run rather than the geometry.
 * Both the socket update and the HTTP snapshot carry them, so they are shared.
 */
export interface CoverageStatus {
  /**
   * The validated plan whose polygon coveragePercent was computed over. The
   * percentage is only shown while this matches the plan on screen, so an operator
   * redrawing a search area never sees a number measured against the old one.
   */
  planId: string | null;
  /** Null means no valid plan or no eligible cells, which the panel shows as No data. */
  coveragePercent: number | null;
  /** False whenever the backend is not adding to coverage, for whatever reason. */
  accumulating: boolean;
  /** Backend-owned. The frontend never recomputes when clearing is allowed. */
  canClear: boolean;
  /** Operator-ready sentence for why Clear is unavailable. Null when it is available. */
  clearUnavailableReason: string | null;
}

export interface CoverageUpdateData extends CoverageStatus {
  sessionId: string;
  /** Monotonic within a session. A gap means an update was missed. */
  revision: number;
  /** True when the backend has discarded all coverage, so every tile goes. */
  reset: boolean;
  /** Empty is a valid status-only update, and is NOT a clear. */
  tileUpdates: CoverageTileUpdate[];
}

export interface CoverageUpdateMessage {
  type: 'coverage_update';
  data: CoverageUpdateData;
}

/** Body of GET /api/coverage and of a successful POST /api/coverage/clear. */
export interface CoverageSnapshot extends CoverageStatus {
  sessionId: string;
  revision: number;
  tiles: CoverageTileSnapshot[];
}

/** Same envelope the mission and detection commands already use. */
export interface CoverageError {
  code: 'COVERAGE_ACTION_NOT_ALLOWED' | 'NETWORK_ERROR' | 'UNEXPECTED_RESPONSE' | (string & {});
  message: string;
  details: Record<string, unknown>;
}

/**
 * PHASE 3. Terrain readiness, which gates flight rather than coverage.
 * An unrecognized state is treated as not ready, because granting flight authority
 * on a state this build does not understand is the unsafe direction to guess.
 */
export type TerrainState = 'PREPARING' | 'READY' | 'UNAVAILABLE';

export const TERRAIN_STATES: readonly TerrainState[] = ['PREPARING', 'READY', 'UNAVAILABLE'] as const;

export interface TerrainStatus {
  state: TerrainState | null;
  /** Operator-ready sentence. Only present, and only shown, on a genuine failure. */
  message: string | null;
}

export interface TerrainStatusMessage {
  type: 'terrain_status';
  data: TerrainStatus;
}

/** Progress through the planned route, owned entirely by the backend (C-10). */
export interface RouteProgress {
  /** Segment i joins planned waypoint i to waypoint i+1. */
  completedSegmentIndices: number[];
  /** Null during manual flight, holds, revisits, rejoins, transit and RTL. */
  activeSegmentIndex: number | null;
  totalSegments: number;
}
