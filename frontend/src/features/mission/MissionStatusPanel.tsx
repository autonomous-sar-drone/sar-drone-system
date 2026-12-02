import { Panel } from '../../components/Panel';
import type { HoldReason, MissionUpdateData } from '../../types/mission';
import { formatArea, formatMeters } from '../planning/format';
import { editMode, localIssue, type PlanningState } from '../planning/planningState';
import { polygonAreaM2 } from '../searchArea/geometry';
import type { Coverage } from '../coverage/useCoverage';
import { formatPercent, isEmpty, visiblePercent } from '../coverage/coverageState';
import { progressSummary } from '../map/routeProgress';
import { activityLabel } from './missionActions';
import { MISSION_STATE_COPY } from './missionCopy';

// The backend is authoritative once an execution exists; local phase only fills the gap before.
function missionLabel(
  s: PlanningState,
  mission: MissionUpdateData | null,
  revisitNumber: number | null,
): string {
  if (mission) {
    // PHASE 2: show what the aircraft is doing when the backend says, and fall back
    // to the lifecycle label when it does not.
    return (
      activityLabel(
        mission.missionState,
        mission.flightActivity,
        mission.holdReason,
        revisitNumber,
      ) ?? MISSION_STATE_COPY[mission.missionState].label
    );
  }
  if (s.phase === 'IDLE') return 'Not started';
  if (s.phase !== 'PLANNING') return s.phase.replace('_', ' ').toLowerCase();
  return s.plan ? 'Plan ready' : 'Planning';
}

const HOLD_REASON_COPY: Record<HoldReason, string> = {
  OPERATOR_PAUSE: 'You paused the search',
  MANUAL_RELEASE: 'Manual control handed back',
  REVISIT_ARRIVAL: 'Arrived at the stored viewpoint',
  // Stopped on the way to a sighting, so the aircraft is at neither the viewpoint
  // nor the route. Typed as a total Record on purpose: adding a hold reason to the
  // contract without wording for it here is a compile error, not a blank row.
  REVISIT_CANCELED: 'Revisit canceled part-way',
};

function areaLabel(s: PlanningState): string {
  const { vertices, closed } = s.searchArea;
  if (s.phase === 'IDLE' || vertices.length === 0) return 'Not defined';
  if (!closed) return `Drawing, ${vertices.length} corner${vertices.length === 1 ? '' : 's'}`;
  if (localIssue(s) === 'SELF_INTERSECTION') return 'Edges cross';
  return `${vertices.length} corners, ${formatArea(polygonAreaM2(vertices))}`;
}

function routeLabel(s: PlanningState): string {
  if (s.request.status === 'pending') return 'Generating…';
  if (s.plan) return `${s.plan.route.waypoints.length} waypoints, ${formatMeters(s.plan.metrics.routeDistanceM)}`;
  if (s.request.status === 'error') return 'Rejected';
  return editMode(s) === 'none' ? 'Not generated' : 'Not generated yet';
}

interface Props {
  planning: PlanningState;
  mission: MissionUpdateData | null;
  /** PHASE 2. Operator-facing number of the candidate being revisited, if any. */
  revisitNumber?: number | null;
  /** PHASE 3. Coverage state and the backend-owned Clear availability. */
  coverage?: Coverage | null;
}

export function MissionStatusPanel({
  planning, mission, revisitNumber = null, coverage = null,
}: Props) {
  const rows: Array<[string, string]> = [
    ['Mission', missionLabel(planning, mission, revisitNumber)],
    ['Search area', areaLabel(planning)],
    ['Route', routeLabel(planning)],
  ];
  // Why it is holding, when the backend says. A hold that follows a manual handback
  // reads very differently from one the operator asked for.
  if (mission?.holdReason) {
    rows.push(['Holding because', HOLD_REASON_COPY[mission.holdReason]]);
  }
  if (mission?.flightActivity === 'REVISITING') {
    rows.push(['Current destination', revisitNumber === null
      ? 'Historical camera viewpoint' : `Historical viewpoint for detection #${revisitNumber}`]);
  } else if (mission?.flightActivity === 'REJOINING' || mission?.flightActivity === 'PREPARING_REJOIN') {
    rows.push(['Current destination', 'Original search route']);
  } else if (mission?.activeTarget && (mission.missionState === 'RUNNING' || mission.missionState === 'PAUSED')) {
    const t = mission.activeTarget;
    rows.push([
      mission.missionState === 'RUNNING' ? 'Flying to' : 'Next search waypoint',
      `${t.latitudeDeg.toFixed(5)}, ${t.longitudeDeg.toFixed(5)}`,
    ]);
  }
  // PHASE 3. The percentage the backend measured, shown only while it belongs to
  // the plan on screen. Never computed here from tiles, pixels or route progress.
  const shownPercent =
    coverage === null ? null : visiblePercent(coverage.state, planning.plan?.planId ?? null);
  rows.push(['Coverage', formatPercent(shownPercent)]);

  const legs = progressSummary(mission?.routeProgress ?? null);
  if (legs !== null) rows.push(['Route progress', legs]);

  // Coverage can be frozen while the overlay still shows real history, so a
  // stalled percentage reads as deliberate rather than as a stuck console.
  if (coverage !== null && !coverage.state.accumulating && !isEmpty(coverage.state)) {
    rows.push(['Coverage status', 'Paused']);
  }

  if (planning.plan) {
    const { metrics, planningUsed } = planning.plan;
    rows.push(
      ['Distance to start', formatMeters(metrics.distanceToStartM)],
      ['Search altitude', `${planningUsed.searchAltitudeM} m above ground`],
      ['Lane spacing', `${planningUsed.laneSpacingM} m`],
    );
  }

  return (
    <Panel
      title="Mission status"
      area="mission"
      actions={
        coverage === null ? undefined : (
          <button
            type="button"
            className="btn btn--small"
            // Backend-owned. The console does not recreate the availability rules,
            // it shows the reason the backend gave for them.
            disabled={!coverage.canClear || coverage.clearing}
            title={coverage.clearUnavailableReason ?? undefined}
            aria-busy={coverage.clearing}
            onClick={() => void coverage.clear()}
          >
            {coverage.clearing ? 'Clearing…' : 'Clear coverage history'}
          </button>
        )
      }
    >
      <dl className="status-list">
        {rows.map(([label, value]) => (
          <div key={label} className="status-list__row">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {coverage?.clearError && (
        <p className="status-error" role="alert">
          {coverage.clearError.message}
        </p>
      )}
    </Panel>
  );
}
