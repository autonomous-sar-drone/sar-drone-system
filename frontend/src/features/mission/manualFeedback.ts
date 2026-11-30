/**
 * Operator copy for the backend's manual-flight safety feedback (PHASE 2).
 *
 * The backend sends a code and nothing else:
 *   { "type": "manual_feedback", "data": { "code": "TERRAIN_FLOOR", "active": true } }
 *
 * Its own warning strings stay server-side and are deliberately not on the wire, so
 * the wording below is the frontend's to own. Source of truth for the code set:
 * backend/app/mission/manual_input_safety.py (ManualSafetyDecision.code).
 *
 * A code is latched. It arrives with active: true when the condition starts and
 * active: false when it ends, so the operator sees a warning for as long as it
 * applies rather than a toast that disappears while they are still blocked.
 */

/** Codes this build has copy for. A newer backend may send others. */
export type ManualFeedbackCode =
  | 'WRONG_AUTHORITY'
  | 'INPUT_SEQUENCE'
  | 'INPUT_STALE'
  | 'INPUT_AXES'
  | 'VEHICLE_UNAVAILABLE'
  | 'TERRAIN_UNAVAILABLE'
  | 'HEADING_UNAVAILABLE'
  | 'RELEASE_REQUIRED'
  | 'TERRAIN_FLOOR'
  | 'TERRAIN_CEILING';

export const MANUAL_FEEDBACK_CODES: readonly ManualFeedbackCode[] = [
  'WRONG_AUTHORITY',
  'INPUT_SEQUENCE',
  'INPUT_STALE',
  'INPUT_AXES',
  'VEHICLE_UNAVAILABLE',
  'TERRAIN_UNAVAILABLE',
  'HEADING_UNAVAILABLE',
  'RELEASE_REQUIRED',
  'TERRAIN_FLOOR',
  'TERRAIN_CEILING',
] as const;

/**
 * How loudly to show it.
 *
 * blocked  the aircraft is not moving on your input, and will not until this clears
 * advisory you need to do something, but nothing is wrong
 * link     the input channel is at fault rather than the aircraft
 */
export type ManualFeedbackSeverity = 'blocked' | 'advisory' | 'link';

export interface ManualFeedbackCopy {
  severity: ManualFeedbackSeverity;
  /** What is happening, in the operator's terms. */
  message: string;
  /** What to do about it. Null when there is nothing for them to do. */
  action: string | null;
}

const COPY: Record<ManualFeedbackCode, ManualFeedbackCopy> = {
  // Another socket or a later takeover owns the aircraft. Nothing this operator
  // presses will reach it, and the channel is about to be closed by the backend.
  WRONG_AUTHORITY: {
    severity: 'link',
    message: 'Manual control moved to another session.',
    action: 'Take the controls again to fly.',
  },
  INPUT_SEQUENCE: {
    severity: 'link',
    message: 'Control inputs arrived out of order.',
    action: 'If this keeps happening, give the controls back and take them again.',
  },
  INPUT_STALE: {
    severity: 'link',
    message: 'Control inputs are arriving too late to be used.',
    action: 'Check the connection to the backend.',
  },
  // Only reachable if the frontend sends something malformed, so there is nothing
  // useful for the operator to do. Named plainly rather than hidden.
  INPUT_AXES: {
    severity: 'link',
    message: 'The backend rejected a control input it could not read.',
    action: null,
  },
  VEHICLE_UNAVAILABLE: {
    severity: 'blocked',
    message: 'Aircraft telemetry is unavailable, so manual movement has stopped.',
    action: 'Wait for telemetry to come back.',
  },
  TERRAIN_UNAVAILABLE: {
    severity: 'blocked',
    message: 'Terrain data is unavailable here, so manual movement has stopped.',
    action: 'Give the controls back and resume the search.',
  },
  HEADING_UNAVAILABLE: {
    severity: 'blocked',
    message: 'Aircraft heading is unavailable, so manual movement has stopped.',
    action: 'Wait for heading to come back.',
  },
  // Sent while the operator is still holding keys from before the lockout. The
  // backend accepts the frame but will not move until the keys go neutral.
  RELEASE_REQUIRED: {
    severity: 'advisory',
    message: 'Let go of the flight keys before moving again.',
    action: null,
  },
  TERRAIN_FLOOR: {
    severity: 'blocked',
    message: 'At the lowest allowed height above the ground.',
    action: 'Climb to carry on.',
  },
  TERRAIN_CEILING: {
    severity: 'blocked',
    message: 'At the highest allowed height above the ground.',
    action: 'Descend to carry on.',
  },
};

/**
 * Copy for one feedback code.
 *
 * An unrecognized code means the backend is newer than this build. Show it rather
 * than swallowing it: a safety warning the operator cannot see is worse than one
 * worded generically, and treating it as blocked is the conservative reading.
 */
export function manualFeedbackCopy(code: string): ManualFeedbackCopy {
  if (Object.prototype.hasOwnProperty.call(COPY, code)) {
    return COPY[code as ManualFeedbackCode];
  }
  return {
    severity: 'blocked',
    message: 'The backend reported a manual flight limit this version does not recognize.',
    action: 'Give the controls back if the aircraft stops responding.',
  };
}

/** Whether this build has its own copy for the code. */
export function isKnownManualFeedback(code: string): code is ManualFeedbackCode {
  return Object.prototype.hasOwnProperty.call(COPY, code);
}
