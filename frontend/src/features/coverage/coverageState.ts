/**
 * The coverage collection and the rules for keeping it true. Pure, so every rule
 * below is testable without a socket, a map or a backend.
 *
 * The shape of the problem: the socket sends small deltas at roughly 2 Hz, HTTP
 * serves the authoritative whole, and the two can arrive in any order. Everything
 * here exists to make sure the overlay never claims ground that was not observed,
 * and never loses ground that was.
 */
import type {
  CoverageSnapshot,
  CoverageStatus,
  CoverageUpdateData,
  TileCorners,
} from '../../types/coverage';
import { cornersEqual, decodeObservedBitmap, observedIndices, tileKey } from './coverageTiles';

/** One tile's footprint and the cells observed within it. */
export interface CoverageTile {
  tileRow: number;
  tileCol: number;
  cornersLonLat: TileCorners;
  /** Observed cell indices. A set, because the same ground is observed repeatedly. */
  cells: ReadonlySet<number>;
}

export interface CoverageState extends CoverageStatus {
  /** Null until the first payload; the overlay draws nothing before that. */
  sessionId: string | null;
  /** -1 before the first payload. */
  revision: number;
  /** Keyed by tileKey(tileRow, tileCol). */
  tiles: ReadonlyMap<string, CoverageTile>;
}

export const EMPTY_COVERAGE: CoverageState = {
  sessionId: null,
  revision: -1,
  tiles: new Map(),
  planId: null,
  coveragePercent: null,
  accumulating: false,
  canClear: false,
  clearUnavailableReason: null,
};

/** Total observed cells across every tile. Drives "is there anything to clear". */
export function observedCellCount(state: CoverageState): number {
  let total = 0;
  for (const tile of state.tiles.values()) total += tile.cells.size;
  return total;
}

export function isEmpty(state: CoverageState): boolean {
  return observedCellCount(state) === 0;
}

/** What to do with an incoming socket update. */
export type CoverageAction =
  /** Apply it; the result is the new state. */
  | { kind: 'apply'; state: CoverageState }
  /** Something was missed or the session changed. Refetch the authoritative whole. */
  | { kind: 'refetch'; reason: 'session-changed' | 'revision-gap' | 'tile-geometry-changed' }
  /** Older than what we hold, or a repeat. Ignore it. */
  | { kind: 'ignore' };

/**
 * Fold one socket update into the state.
 *
 * Deltas merge as set unions and are never toggles. The backend reports the same
 * ground repeatedly as the aircraft passes over it, so XORing a repeat would erase
 * coverage that is still true.
 */
export function applyUpdate(state: CoverageState, update: CoverageUpdateData): CoverageAction {
  // A different session means the backend restarted. Every tile id and cell index
  // we hold belongs to a frame that no longer exists.
  if (state.sessionId !== null && update.sessionId !== state.sessionId) {
    return { kind: 'refetch', reason: 'session-changed' };
  }

  // Revisions are consecutive within a session, so a jump means at least one delta
  // never arrived and the observed set has a hole only a refetch can fill.
  if (state.revision >= 0 && update.revision > state.revision + 1) {
    return { kind: 'refetch', reason: 'revision-gap' };
  }

  // A repeat or a reordered frame must not move anything backwards.
  if (state.sessionId !== null && update.revision <= state.revision) {
    return { kind: 'ignore' };
  }

  // A reset discards every tile. Note this is driven by the flag and never inferred
  // from an empty tileUpdates array, which is an ordinary status-only heartbeat.
  const tiles = new Map(update.reset ? [] : state.tiles);

  for (const incoming of update.tileUpdates) {
    const key = tileKey(incoming.tileRow, incoming.tileCol);
    const existing = tiles.get(key);

    // Corners are immutable for the life of a tile. Geometry changing underneath
    // an existing tile would move historical coverage off the ground it was
    // observed on, so the whole state is rebuilt from the backend instead.
    if (existing !== undefined && !cornersEqual(existing.cornersLonLat, incoming.cornersLonLat)) {
      return { kind: 'refetch', reason: 'tile-geometry-changed' };
    }

    const cells = new Set(existing?.cells ?? []);
    for (const cell of incoming.addedCells) cells.add(cell);
    tiles.set(key, {
      tileRow: incoming.tileRow,
      tileCol: incoming.tileCol,
      cornersLonLat: incoming.cornersLonLat,
      cells,
    });
  }

  return {
    kind: 'apply',
    state: {
      sessionId: update.sessionId,
      revision: update.revision,
      tiles,
      planId: update.planId,
      coveragePercent: update.coveragePercent,
      accumulating: update.accumulating,
      canClear: update.canClear,
      clearUnavailableReason: update.clearUnavailableReason,
    },
  };
}

/** Replace the state wholesale from an authoritative snapshot. */
export function applySnapshot(snapshot: CoverageSnapshot): CoverageState {
  const tiles = new Map<string, CoverageTile>();
  for (const tile of snapshot.tiles) {
    const bytes = decodeObservedBitmap(tile.observedBitmap);
    // The client already rejected an undecodable bitmap, so this cannot normally
    // happen. Skipping beats throwing inside a render path.
    if (bytes === null) continue;
    tiles.set(tileKey(tile.tileRow, tile.tileCol), {
      tileRow: tile.tileRow,
      tileCol: tile.tileCol,
      cornersLonLat: tile.cornersLonLat,
      cells: new Set(observedIndices(bytes)),
    });
  }
  return {
    sessionId: snapshot.sessionId,
    revision: snapshot.revision,
    tiles,
    planId: snapshot.planId,
    coveragePercent: snapshot.coveragePercent,
    accumulating: snapshot.accumulating,
    canClear: snapshot.canClear,
    clearUnavailableReason: snapshot.clearUnavailableReason,
  };
}

/**
 * Whether a snapshot that has just arrived is still worth applying.
 *
 * A GET started before a newer socket update can land after it. Applying it then
 * would roll the overlay back to older ground. A snapshot from a different session
 * always wins, because the state it would replace belongs to a dead frame.
 */
export function snapshotIsNewer(state: CoverageState, snapshot: CoverageSnapshot): boolean {
  if (state.sessionId === null) return true;
  if (snapshot.sessionId !== state.sessionId) return true;
  return snapshot.revision >= state.revision;
}

/**
 * The percentage to show, or null for "No data".
 *
 * Only shown when the backend measured it against the plan currently on screen.
 * While the operator redraws a search area the old number describes a polygon that
 * is no longer in front of them, and a stale percentage is worse than none.
 */
export function visiblePercent(state: CoverageState, displayedPlanId: string | null): number | null {
  if (state.coveragePercent === null) return null;
  if (state.planId === null || displayedPlanId === null) return null;
  return state.planId === displayedPlanId ? state.coveragePercent : null;
}

/** Formatted for the status panel: one decimal place, exactly as sent. */
export function formatPercent(value: number | null): string {
  return value === null ? 'No data' : `${value.toFixed(1)}%`;
}
