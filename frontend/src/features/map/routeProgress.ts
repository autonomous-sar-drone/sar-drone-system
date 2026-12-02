/**
 * Turns the backend's route progress into per-segment map features (C-10).
 *
 * The backend alone decides a segment is done, after the aircraft actually flew it
 * under autonomous guidance. Nothing here infers progress from position, from the
 * active target, or from how far along the route the aircraft looks, because all
 * three would mark ground as searched that nobody searched.
 */
import type { RouteProgress } from '../../types/coverage';

export interface RouteSegment {
  /** Segment i joins waypoint i to waypoint i+1. */
  index: number;
  coordinates: [number, number][];
  completed: boolean;
  /** The leg being flown now. At most one, and none during manual flight or a hold. */
  active: boolean;
}

/**
 * Whether this progress report describes the route currently on screen.
 *
 * Two guards, because the operator can have a new preview up while a mission from
 * an older plan is still running. Styling one plan's progress onto another plan's
 * geometry would mark legs as flown that were never part of it.
 */
export function progressAppliesTo(
  progress: RouteProgress | null,
  missionPlanId: string | null,
  displayedPlanId: string | null,
  waypointCount: number,
): boolean {
  if (progress === null) return false;
  if (missionPlanId === null || displayedPlanId === null) return false;
  if (missionPlanId !== displayedPlanId) return false;
  // A plan id can match while the geometry does not, for instance mid-swap. The
  // segment count is the cheap structural check that the indices mean what we think.
  return progress.totalSegments === Math.max(0, waypointCount - 1);
}

/**
 * Split a route into segments, flagging the ones the backend has reported.
 *
 * Passing null progress yields the ordinary route: every segment present, none
 * styled. That is deliberately the same output a Phase 1 backend produces, so an
 * older backend renders exactly as it did before this slice.
 */
export function routeSegments(
  coordinates: readonly [number, number][],
  progress: RouteProgress | null,
): RouteSegment[] {
  const completed = new Set(progress?.completedSegmentIndices ?? []);
  const active = progress?.activeSegmentIndex ?? null;
  const segments: RouteSegment[] = [];
  for (let index = 0; index + 1 < coordinates.length; index += 1) {
    segments.push({
      index,
      coordinates: [coordinates[index], coordinates[index + 1]],
      completed: completed.has(index),
      active: active === index,
    });
  }
  return segments;
}

/** How much of the route is done, for the status panel. Null when not reported. */
export function progressSummary(progress: RouteProgress | null): string | null {
  if (progress === null || progress.totalSegments === 0) return null;
  return `${progress.completedSegmentIndices.length} of ${progress.totalSegments} legs flown`;
}
