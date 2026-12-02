/**
 * Terrain readiness as a gate on flight-authorizing actions.
 *
 * The backend will refuse to fly without adequate terrain, and its refusal is what
 * actually enforces this. The console's job is to stop offering actions it knows
 * will be refused, and to say why when there is something the operator can act on.
 *
 * Two rules matter more than the rest:
 *  - Recovery is never gated. Stop and giving the controls back stay available
 *    whatever terrain says, because the one moment terrain is broken is exactly
 *    when the operator may need to get the aircraft down.
 *  - Not knowing is not ready. An absent, unparsed or unrecognized status does not
 *    grant authority, so a backend that adds a state cannot make this build
 *    enable launch on a word it does not understand.
 */
import type { TerrainStatus } from '../../types/coverage';
import type { ActionState, MissionActions } from './missionActions';

export interface TerrainGate {
  /** Whether terrain-dependent flight may be authorized. */
  ready: boolean;
  /** Short reason for a disabled control. Null when ready. */
  reason: string | null;
  /**
   * The operator-visible message, shown as a banner. Only set on a genuine
   * failure: normal preparing and ready stay silent, so the console is not
   * permanently decorated with a status nobody needs to act on.
   */
  message: string | null;
}

const READY: TerrainGate = { ready: true, reason: null, message: null };

const PREPARING_REASON = 'Terrain data is still being prepared.';
const UNKNOWN_REASON = 'Waiting for terrain data.';
const UNAVAILABLE_FALLBACK =
  'Terrain data is unavailable for this operating area. Flight cannot start.';

export function terrainGate(status: TerrainStatus | null): TerrainGate {
  if (status === null || status.state === null) {
    // Includes an unrecognized state, which parsing resolves to null.
    return { ready: false, reason: UNKNOWN_REASON, message: null };
  }
  switch (status.state) {
    case 'READY':
      return READY;
    case 'PREPARING':
      // Loading is normal and finishes on its own, so it disables launch without
      // raising an alarm the operator cannot do anything about.
      return { ready: false, reason: PREPARING_REASON, message: null };
    case 'UNAVAILABLE':
      return {
        ready: false,
        reason: status.message ?? UNAVAILABLE_FALLBACK,
        message: status.message ?? UNAVAILABLE_FALLBACK,
      };
  }
}

/** Whether the operator should be shown a terrain message at all. */
export function hasTerrainMessage(gate: TerrainGate): boolean {
  return gate.message !== null;
}

function blocked(action: ActionState, reason: string): ActionState {
  // Keep an existing reason when the action was already unavailable: the mission
  // lifecycle reason is more specific than "terrain", and replacing it would tell
  // the operator to fix terrain when the real answer is to wait for takeoff.
  return action.available ? { available: false, reason } : action;
}

/**
 * Apply the gate to the mission action table.
 *
 * Only the terrain-dependent actions in this table are touched. Launch and
 * interrupted continuation use the separate canCommence check.
 * Stop, giving the controls back and cancelling a revisit are deliberately absent
 * from this list: each is a way out, not a way further in.
 */
export function gateMissionActions(actions: MissionActions, gate: TerrainGate): MissionActions {
  if (gate.ready) return actions;
  const reason = gate.reason ?? UNKNOWN_REASON;
  return {
    ...actions,
    resumeSearch: blocked(actions.resumeSearch, reason),
    takeControls: blocked(actions.takeControls, reason),
    revisit: blocked(actions.revisit, reason),
  };
}

/** Whether a mission may be commenced. Separate because it is not in the table. */
export function canCommence(gate: TerrainGate): ActionState {
  return gate.ready
    ? { available: true, reason: null }
    : { available: false, reason: gate.reason ?? UNKNOWN_REASON };
}
