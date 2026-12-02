/**
 * Which operator actions are legal right now, and what the aircraft is doing
 * (PHASE 2). Pure, so the whole availability table can be tested directly rather
 * than by rendering and clicking.
 *
 * The rule throughout: availability is derived from the server-owned missionState,
 * flightActivity and holdReason, never from what the operator just clicked. A click
 * may not optimistically claim takeover, holding or arrival.
 */
import type { FlightActivity, HoldReason, MissionState, MissionUpdateData } from '../../types/mission';
import { MISSION_STATE_COPY } from './missionCopy';

export interface ActionState {
  available: boolean;
  /** Short, operator-facing. Null when available. Shown on the disabled control. */
  reason: string | null;
}

const YES: ActionState = { available: true, reason: null };
const no = (reason: string): ActionState => ({ available: false, reason });

export interface MissionActions {
  /** Activity-aware label. Falls back to the existing lifecycle label. */
  label: string;
  /** Activity-aware detail line. Falls back to the existing lifecycle detail. */
  detail: string;
  pause: ActionState;
  resumeSearch: ActionState;
  stop: ActionState;
  takeControls: ActionState;
  giveControls: ActionState;
  cancelRevisit: ActionState;
  /** Mission-side permission only. A candidate still needs revisitAvailable. */
  revisit: ActionState;
  /** Whether the Take/Give slot should show Give rather than Take. */
  manualActive: boolean;
}

const WAITING_FOR_ACTIVITY = 'Waiting for aircraft flight status.';
const BUSY_LIFECYCLE = 'Not available while the aircraft is taking off or returning home.';

/**
 * The activity label. Returns null where the table says to keep showing the existing
 * lifecycle status, so the caller falls back rather than inventing new wording for a
 * state that already has some.
 */
export function activityLabel(
  state: MissionState,
  activity: FlightActivity | null,
  holdReason: HoldReason | null,
  revisitNumber: number | null,
): string | null {
  if (state === 'RUNNING' && activity === 'SEARCHING') return 'Searching';
  if (state === 'RUNNING' && activity === 'REJOINING') return 'Rejoining search route';
  if (state !== 'PAUSED') return null;
  switch (activity) {
    case 'MANUAL_CONTROL':
      return 'Manual control active';
    case 'HOLDING':
      // Same activity, three very different places for the operator: a plain hold
      // can rejoin the route, a viewpoint hold is the end of a revisit, and a
      // canceled revisit leaves the aircraft part-way to a detection, at neither.
      if (holdReason === 'REVISIT_ARRIVAL') return 'Holding at viewpoint';
      if (holdReason === 'REVISIT_CANCELED') return 'Holding, revisit canceled';
      return 'Holding position';
    case 'PREPARING_REJOIN':
      return 'Preparing to rejoin search';
    case 'REJOINING':
      return 'Rejoining search route';
    case 'REVISITING':
      // The id is not operator-facing. Without a number to show, stay generic rather
      // than printing an opaque identifier.
      return revisitNumber === null ? 'Revisiting a detection' : `Revisiting detection #${revisitNumber}`;
    default:
      return null;
  }
}

/**
 * The line under the buttons. Returns null where the lifecycle copy is still right.
 *
 * Needed because the PAUSED copy ("Holding position. Resume to carry on from the
 * next waypoint.") is true of an operator pause and false of everything else PAUSED
 * now covers. Telling someone flying the aircraft by hand that it is holding
 * position is exactly the kind of stale reassurance this console is supposed to
 * avoid.
 */
export function activityDetail(
  state: MissionState,
  activity: FlightActivity | null,
  holdReason: HoldReason | null,
): string | null {
  if (state === 'RUNNING' && activity === 'REJOINING') return 'Flying back to the search route.';
  if (state !== 'PAUSED') return null;
  switch (activity) {
    case 'MANUAL_CONTROL':
      return 'You are flying. Give controls back to hold position.';
    case 'HOLDING':
      // A canceled revisit leaves the aircraft part-way to a sighting, so it is at
      // neither the viewpoint nor the route and "Holding position" would place it
      // somewhere it is not.
      if (holdReason === 'REVISIT_ARRIVAL') {
        return 'At the stored viewpoint. Resume to carry on from the next waypoint.';
      }
      if (holdReason === 'REVISIT_CANCELED') {
        return 'Holding part-way to the sighting. Resume to carry on from the next waypoint.';
      }
      return null;
    case 'PREPARING_REJOIN':
      return 'Lining up to rejoin the search route.';
    case 'REJOINING':
      return 'Flying back to the search route.';
    case 'REVISITING':
      return 'Flying to the viewpoint this sighting was captured from.';
    default:
      return null;
  }
}

export function missionActions(
  mission: MissionUpdateData | null,
  revisitNumber: number | null = null,
): MissionActions {
  const state = mission?.missionState ?? 'IDLE';
  const activity = mission?.flightActivity ?? null;
  const holdReason = mission?.holdReason ?? null;
  const copy = MISSION_STATE_COPY[state];
  const phase2 = activity !== null;
  const activeMission = state === 'RUNNING' || state === 'PAUSED';
  const takingOffOrReturning = state === 'PREFLIGHT_CHECK' || state === 'RETURNING_HOME';
  const unavailableReason = takingOffOrReturning
    ? BUSY_LIFECYCLE
    : !phase2 ? WAITING_FOR_ACTIVITY : 'Not available during the current flight activity.';
  const manualActive = state === 'PAUSED' && activity === 'MANUAL_CONTROL';

  const base: MissionActions = {
    label: activityLabel(state, activity, holdReason, revisitNumber) ?? copy.label,
    detail: activityDetail(state, activity, holdReason) ?? copy.detail,
    pause: no('The search is not running.'),
    resumeSearch: no('The search is not paused.'),
    // Backend Stop accepts RUNNING and PAUSED only; INTERRUPTED has already landed.
    stop: state === 'RUNNING' || state === 'PAUSED' ? YES : no('There is nothing to stop.'),
    takeControls: no(activeMission || takingOffOrReturning
      ? unavailableReason : 'Manual control is only available during an active mission.'),
    giveControls: no('Manual control is not active.'),
    cancelRevisit: no('No revisit is in progress.'),
    revisit: no(activeMission || takingOffOrReturning
      ? unavailableReason : 'Revisiting is only available during an active mission.'),
    manualActive,
  };

  if (!phase2) {
    // Phase 1 backend. Keep the existing Pause/Resume/Stop behaviour exactly as it
    // was and offer none of the Phase 2 actions.
    if (state === 'RUNNING') base.pause = YES;
    if (state === 'PAUSED') base.resumeSearch = YES;
    return base;
  }

  if (state === 'RUNNING' && activity === 'SEARCHING') {
    base.pause = YES;
    base.takeControls = YES;
    base.revisit = YES;
    return base;
  }

  if (state === 'RUNNING' && activity === 'REJOINING') {
    // Resume publishes RUNNING + REJOINING until the original route is reached.
    base.revisit = no('Wait for the aircraft to rejoin the search route.');
    base.takeControls = no('Wait for the aircraft to rejoin the search route.');
    base.pause = no('Wait for the aircraft to rejoin the search route.');
    return base;
  }

  if (state === 'PAUSED') {
    switch (activity) {
      case 'MANUAL_CONTROL':
        // No Resume Search here on purpose. Rejoining the route from a hand-flown
        // position is a backend-controlled manoeuvre that starts from a confirmed
        // hold, so control comes back first and the rejoin is a separate decision.
        base.giveControls = YES;
        base.takeControls = no('You already have control.');
        base.resumeSearch = no('Give control back before resuming the search.');
        base.revisit = no('Give controls back before revisiting a detection.');
        break;
      case 'HOLDING':
        base.resumeSearch = YES;
        base.takeControls = YES;
        // The backend accepts revisits from any HOLDING state, including arrival.
        base.revisit = YES;
        break;
      case 'PREPARING_REJOIN':
        // The backend does not accept takeover during rejoin preparation.
        base.takeControls = no('Wait for the aircraft to finish preparing to rejoin.');
        base.resumeSearch = no('Already rejoining the search.');
        base.revisit = no('Wait for the aircraft to rejoin the search route.');
        break;
      case 'REJOINING':
        base.takeControls = YES;
        base.resumeSearch = no('Already rejoining the search.');
        base.revisit = no('Wait for the aircraft to rejoin the search route.');
        break;
      case 'REVISITING':
        base.takeControls = YES;
        base.cancelRevisit = YES;
        base.resumeSearch = no('Cancel the revisit or wait for it to arrive.');
        base.revisit = no('Cancel the current revisit or wait for it to arrive.');
        break;
      default:
        break;
    }
    return base;
  }

  // RETURNING_HOME, PREFLIGHT_CHECK, INTERRUPTED, COMPLETED, IDLE, PLANNING all keep
  // their existing lifecycle behaviour and offer no manual keyboard control.
  return base;
}
