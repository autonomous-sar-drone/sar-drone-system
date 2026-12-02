import { describe, expect, it } from 'vitest';
import type {
  CoverageSnapshot,
  CoverageUpdateData,
  TileCorners,
} from '../../types/coverage';
import {
  EMPTY_COVERAGE,
  applySnapshot,
  applyUpdate,
  formatPercent,
  isEmpty,
  observedCellCount,
  snapshotIsNewer,
  visiblePercent,
  type CoverageState,
} from './coverageState';
import { BITMAP_BYTES, tileKey } from './coverageTiles';

const CORNERS: TileCorners = [
  [-98.452180000, 31.005840000],
  [-98.449499328, 31.005839972],
  [-98.449499393, 31.003530952],
  [-98.452180000, 31.003530980],
];

const OTHER_CORNERS: TileCorners = [
  [-98.449499328, 31.005839972],
  [-98.446818656, 31.005839944],
  [-98.446818721, 31.003530924],
  [-98.449499393, 31.003530952],
];

function update(over: Partial<CoverageUpdateData> = {}): CoverageUpdateData {
  return {
    sessionId: 'run-7f3a',
    revision: 1,
    reset: false,
    tileUpdates: [],
    planId: 'plan-abc',
    coveragePercent: 21.8,
    accumulating: true,
    canClear: false,
    clearUnavailableReason: 'Stop or pause the search before clearing coverage.',
    ...over,
  };
}

function tile(tileRow: number, tileCol: number, addedCells: number[], corners = CORNERS) {
  return { tileRow, tileCol, cornersLonLat: corners, addedCells };
}

function bitmapOf(indices: number[]): string {
  const bytes = new Uint8Array(BITMAP_BYTES);
  for (const i of indices) bytes[i >> 3] |= 1 << (i & 7);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function snapshot(over: Partial<CoverageSnapshot> = {}): CoverageSnapshot {
  return {
    sessionId: 'run-7f3a',
    revision: 5,
    tiles: [{ tileRow: 0, tileCol: 0, cornersLonLat: CORNERS, observedBitmap: bitmapOf([1, 2]) }],
    planId: 'plan-abc',
    coveragePercent: 10,
    accumulating: false,
    canClear: true,
    clearUnavailableReason: null,
    ...over,
  };
}

/** Apply a chain of updates, failing loudly if any of them is not applicable. */
function applied(start: CoverageState, ...updates: CoverageUpdateData[]): CoverageState {
  return updates.reduce((state, u) => {
    const action = applyUpdate(state, u);
    if (action.kind !== 'apply') throw new Error(`expected apply, got ${action.kind}`);
    return action.state;
  }, start);
}

const cellsOf = (state: CoverageState, row = 0, col = 0) =>
  [...(state.tiles.get(tileKey(row, col))?.cells ?? [])].sort((a, b) => a - b);

describe('merging deltas', () => {
  it('adds cells to a new tile', () => {
    const state = applied(EMPTY_COVERAGE, update({ tileUpdates: [tile(0, 0, [1, 2, 3])] }));
    expect(cellsOf(state)).toEqual([1, 2, 3]);
    expect(observedCellCount(state)).toBe(3);
  });

  it('unions into an existing tile rather than replacing it', () => {
    const state = applied(
      EMPTY_COVERAGE,
      update({ revision: 1, tileUpdates: [tile(0, 0, [1, 2])] }),
      update({ revision: 2, tileUpdates: [tile(0, 0, [3])] }),
    );
    expect(cellsOf(state)).toEqual([1, 2, 3]);
  });

  it('does not toggle or double count a repeated observation', () => {
    // The aircraft passes over the same ground more than once, so the backend
    // reports cells it has already reported. Treating a delta as an XOR would
    // erase ground that is still observed.
    const state = applied(
      EMPTY_COVERAGE,
      update({ revision: 1, tileUpdates: [tile(0, 0, [5])] }),
      update({ revision: 2, tileUpdates: [tile(0, 0, [5])] }),
      update({ revision: 3, tileUpdates: [tile(0, 0, [5, 6])] }),
    );
    expect(cellsOf(state)).toEqual([5, 6]);
    expect(observedCellCount(state)).toBe(2);
  });

  it('keeps tiles apart by their signed ids', () => {
    const state = applied(
      EMPTY_COVERAGE,
      update({
        tileUpdates: [tile(0, 0, [1]), tile(-1, -1, [2], OTHER_CORNERS), tile(1, -1, [3], OTHER_CORNERS)],
      }),
    );
    expect(state.tiles.size).toBe(3);
    expect(cellsOf(state, 0, 0)).toEqual([1]);
    expect(cellsOf(state, -1, -1)).toEqual([2]);
    expect(cellsOf(state, 1, -1)).toEqual([3]);
  });

  it('leaves tiles it does not mention untouched', () => {
    const state = applied(
      EMPTY_COVERAGE,
      update({ revision: 1, tileUpdates: [tile(0, 0, [1]), tile(0, 1, [2], OTHER_CORNERS)] }),
      update({ revision: 2, tileUpdates: [tile(0, 0, [9])] }),
    );
    expect(cellsOf(state, 0, 0)).toEqual([1, 9]);
    expect(cellsOf(state, 0, 1)).toEqual([2]);
  });

  it('treats an empty tileUpdates array as a status-only heartbeat, not a clear', () => {
    const state = applied(
      EMPTY_COVERAGE,
      update({ revision: 1, tileUpdates: [tile(0, 0, [1, 2])] }),
      update({ revision: 2, tileUpdates: [], accumulating: false }),
    );
    expect(cellsOf(state)).toEqual([1, 2]);
    expect(state.accumulating).toBe(false);
  });

  it('carries the status fields through on every update', () => {
    const state = applied(
      EMPTY_COVERAGE,
      update({ canClear: true, clearUnavailableReason: null, coveragePercent: 44.4 }),
    );
    expect(state.canClear).toBe(true);
    expect(state.clearUnavailableReason).toBeNull();
    expect(state.coveragePercent).toBe(44.4);
  });
});

describe('reset', () => {
  it('clears every tile', () => {
    const state = applied(
      EMPTY_COVERAGE,
      update({ revision: 1, tileUpdates: [tile(0, 0, [1]), tile(0, 1, [2], OTHER_CORNERS)] }),
      update({ revision: 2, reset: true }),
    );
    expect(state.tiles.size).toBe(0);
    expect(isEmpty(state)).toBe(true);
  });

  it('can clear and add in the same update', () => {
    const state = applied(
      EMPTY_COVERAGE,
      update({ revision: 1, tileUpdates: [tile(0, 0, [1, 2, 3])] }),
      update({ revision: 2, reset: true, tileUpdates: [tile(0, 0, [7])] }),
    );
    expect(cellsOf(state)).toEqual([7]);
  });
});

describe('revisions and sessions', () => {
  it('asks for a refetch when a revision is skipped', () => {
    const state = applied(EMPTY_COVERAGE, update({ revision: 1 }));
    expect(applyUpdate(state, update({ revision: 3 }))).toEqual({
      kind: 'refetch',
      reason: 'revision-gap',
    });
  });

  it('accepts the next consecutive revision', () => {
    const state = applied(EMPTY_COVERAGE, update({ revision: 1 }));
    expect(applyUpdate(state, update({ revision: 2 })).kind).toBe('apply');
  });

  it('ignores a repeated or reordered revision rather than moving backwards', () => {
    const state = applied(EMPTY_COVERAGE, update({ revision: 5, tileUpdates: [tile(0, 0, [1])] }));
    expect(applyUpdate(state, update({ revision: 5 })).kind).toBe('ignore');
    expect(applyUpdate(state, update({ revision: 4 })).kind).toBe('ignore');
  });

  it('asks for a refetch when the session changes', () => {
    // A restarted backend issues a new session id, and every tile id and cell
    // index we hold belongs to the frame that went with it.
    const state = applied(EMPTY_COVERAGE, update({ revision: 1 }));
    expect(applyUpdate(state, update({ sessionId: 'run-other', revision: 2 }))).toEqual({
      kind: 'refetch',
      reason: 'session-changed',
    });
  });

  it('accepts any revision as the first thing it ever sees', () => {
    // Joining mid-run is normal: the console may connect at revision 400.
    expect(applyUpdate(EMPTY_COVERAGE, update({ revision: 400 })).kind).toBe('apply');
  });
});

describe('tile geometry is immutable', () => {
  it('asks for a refetch when corners change under an existing tile', () => {
    const state = applied(EMPTY_COVERAGE, update({ revision: 1, tileUpdates: [tile(0, 0, [1])] }));
    const moved = applyUpdate(
      state,
      update({ revision: 2, tileUpdates: [tile(0, 0, [2], OTHER_CORNERS)] }),
    );
    expect(moved).toEqual({ kind: 'refetch', reason: 'tile-geometry-changed' });
  });

  it('does not apply any part of an update whose geometry is rejected', () => {
    // All or nothing: a half-applied update would leave cells merged into a tile
    // the backend has just told us is somewhere else.
    const state = applied(EMPTY_COVERAGE, update({ revision: 1, tileUpdates: [tile(0, 0, [1])] }));
    applyUpdate(state, update({
      revision: 2,
      tileUpdates: [tile(0, 1, [8], OTHER_CORNERS), tile(0, 0, [2], OTHER_CORNERS)],
    }));
    expect(state.tiles.size).toBe(1);
    expect(cellsOf(state)).toEqual([1]);
  });

  it('accepts the same corners repeated, which every update carries', () => {
    const state = applied(
      EMPTY_COVERAGE,
      update({ revision: 1, tileUpdates: [tile(0, 0, [1])] }),
      update({ revision: 2, tileUpdates: [tile(0, 0, [2])] }),
    );
    expect(cellsOf(state)).toEqual([1, 2]);
  });
});

describe('snapshots', () => {
  it('replaces the state wholesale and decodes every bitmap', () => {
    const state = applySnapshot(snapshot());
    expect(cellsOf(state)).toEqual([1, 2]);
    expect(state.revision).toBe(5);
    expect(state.canClear).toBe(true);
  });

  it('is applied when it is at least as new as what we hold', () => {
    const state = applied(EMPTY_COVERAGE, update({ revision: 4 }));
    expect(snapshotIsNewer(state, snapshot({ revision: 5 }))).toBe(true);
    expect(snapshotIsNewer(state, snapshot({ revision: 4 }))).toBe(true);
  });

  it('is discarded when a newer socket update has already landed', () => {
    // A GET started before an update can finish after it. Applying it then would
    // roll the overlay back to ground the aircraft has already moved past.
    const state = applied(EMPTY_COVERAGE, update({ revision: 9 }));
    expect(snapshotIsNewer(state, snapshot({ revision: 5 }))).toBe(false);
  });

  it('is always applied when it belongs to a different session', () => {
    // A restart resets revisions, so a lower number from a new session is still
    // the only truth available.
    const state = applied(EMPTY_COVERAGE, update({ revision: 400 }));
    expect(snapshotIsNewer(state, snapshot({ sessionId: 'run-new', revision: 1 }))).toBe(true);
  });

  it('is applied over an empty state whatever its revision', () => {
    expect(snapshotIsNewer(EMPTY_COVERAGE, snapshot({ revision: 0 }))).toBe(true);
  });

  it('carries an empty tile list through as a cleared state', () => {
    const state = applySnapshot(snapshot({ tiles: [] }));
    expect(isEmpty(state)).toBe(true);
  });
});

describe('the percentage shown', () => {
  const withPlan = (planId: string | null, percent: number | null): CoverageState => ({
    ...EMPTY_COVERAGE,
    planId,
    coveragePercent: percent,
  });

  it('is shown when it was measured against the plan on screen', () => {
    expect(visiblePercent(withPlan('plan-abc', 21.8), 'plan-abc')).toBe(21.8);
  });

  it('is hidden while the operator is drawing a different polygon', () => {
    // The old number describes a search area that is no longer in front of them.
    expect(visiblePercent(withPlan('plan-abc', 21.8), 'plan-new')).toBeNull();
  });

  it('is hidden when there is no plan on screen yet', () => {
    expect(visiblePercent(withPlan('plan-abc', 21.8), null)).toBeNull();
  });

  it('is hidden when the backend sent no percentage', () => {
    expect(visiblePercent(withPlan('plan-abc', null), 'plan-abc')).toBeNull();
  });

  it('shows exactly what the backend sent, to one decimal place', () => {
    // Never recomputed from tile counts or map pixels: the backend measures over
    // eligible cell centres in the validated polygon and this only formats it.
    expect(formatPercent(21.8)).toBe('21.8%');
    expect(formatPercent(0)).toBe('0.0%');
    expect(formatPercent(100)).toBe('100.0%');
    expect(formatPercent(7.04)).toBe('7.0%');
    expect(formatPercent(null)).toBe('No data');
  });
});

describe('observedCellCount', () => {
  it('totals across tiles and drives whether there is anything to clear', () => {
    expect(isEmpty(EMPTY_COVERAGE)).toBe(true);
    const state = applied(
      EMPTY_COVERAGE,
      update({ tileUpdates: [tile(0, 0, [1, 2]), tile(0, 1, [3], OTHER_CORNERS)] }),
    );
    expect(observedCellCount(state)).toBe(3);
    expect(isEmpty(state)).toBe(false);
  });

  it('counts a tile with no cells as empty', () => {
    const state = applied(EMPTY_COVERAGE, update({ tileUpdates: [tile(0, 0, [])] }));
    expect(state.tiles.size).toBe(1);
    expect(isEmpty(state)).toBe(true);
  });
});
