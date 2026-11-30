import { describe, expect, it } from 'vitest';
import type { RouteProgress } from '../../types/coverage';
import { progressAppliesTo, progressSummary, routeSegments } from './routeProgress';

const COORDS: [number, number][] = [
  [-97.75, 30.22],
  [-97.74, 30.22],
  [-97.74, 30.23],
  [-97.73, 30.23],
];

const progress = (over: Partial<RouteProgress> = {}): RouteProgress => ({
  completedSegmentIndices: [0],
  activeSegmentIndex: 1,
  totalSegments: 3,
  ...over,
});

describe('routeSegments', () => {
  it('splits a route into one segment per leg', () => {
    const segments = routeSegments(COORDS, null);
    expect(segments).toHaveLength(3);
    expect(segments[0].coordinates).toEqual([COORDS[0], COORDS[1]]);
    expect(segments[2].coordinates).toEqual([COORDS[2], COORDS[3]]);
  });

  it('flags the completed legs and the active one', () => {
    const segments = routeSegments(COORDS, progress());
    expect(segments.map((s) => s.completed)).toEqual([true, false, false]);
    expect(segments.map((s) => s.active)).toEqual([false, true, false]);
  });

  it('marks nothing when no progress is reported', () => {
    // A backend without this slice. The route must render exactly as it always
    // did, rather than as a route with no legs flown yet, which is a claim.
    const segments = routeSegments(COORDS, null);
    expect(segments.every((s) => !s.completed && !s.active)).toBe(true);
  });

  it('has no active leg during manual flight, a hold, a revisit or RTL', () => {
    const segments = routeSegments(COORDS, progress({ activeSegmentIndex: null }));
    expect(segments.some((s) => s.active)).toBe(false);
    // Completed legs stay styled: the aircraft leaving the route does not unfly them.
    expect(segments[0].completed).toBe(true);
  });

  it('handles a route too short to have any legs', () => {
    expect(routeSegments([], null)).toEqual([]);
    expect(routeSegments([COORDS[0]], null)).toEqual([]);
  });

  it('ignores a completed index outside the route', () => {
    // Defensive: parsing already rejects these, so reaching here means the two
    // disagree, and drawing nothing is better than drawing the wrong leg.
    const segments = routeSegments(COORDS, progress({ completedSegmentIndices: [0, 99] }));
    expect(segments.filter((s) => s.completed)).toHaveLength(1);
  });
});

describe('progressAppliesTo', () => {
  it('applies when the running mission is the plan on screen', () => {
    expect(progressAppliesTo(progress(), 'plan-1', 'plan-1', 4)).toBe(true);
  });

  it('does not apply to a different plan', () => {
    // The operator can have a new preview up while an older mission still runs.
    // Styling one plan's progress onto another's geometry marks legs as flown
    // that were never part of it.
    expect(progressAppliesTo(progress(), 'plan-1', 'plan-2', 4)).toBe(false);
  });

  it('does not apply when either plan is unknown', () => {
    expect(progressAppliesTo(progress(), null, 'plan-1', 4)).toBe(false);
    expect(progressAppliesTo(progress(), 'plan-1', null, 4)).toBe(false);
  });

  it('does not apply when the segment count disagrees with the route', () => {
    // A plan id can match while the geometry does not, mid-swap. The indices
    // would then point at legs that are not the ones the backend measured.
    expect(progressAppliesTo(progress({ totalSegments: 3 }), 'plan-1', 'plan-1', 9)).toBe(false);
  });

  it('does not apply when there is no progress', () => {
    expect(progressAppliesTo(null, 'plan-1', 'plan-1', 4)).toBe(false);
  });
});

describe('progressSummary', () => {
  it('counts legs flown out of the total', () => {
    expect(progressSummary(progress({ completedSegmentIndices: [0, 1] }))).toBe(
      '2 of 3 legs flown',
    );
  });

  it('says nothing when there is no progress or no route', () => {
    expect(progressSummary(null)).toBeNull();
    expect(progressSummary(progress({ totalSegments: 0, completedSegmentIndices: [] }))).toBeNull();
  });
});
