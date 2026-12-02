import { parseCorners, parseCoverageStatus } from './coverageClient';
import { parseCandidate } from './detectionsClient';
import { parseFlightActivity, parseHoldReason, parseRouteProgress } from './missionsClient';
import { isValidCellIndex } from '../features/coverage/coverageTiles';
import {
  TERRAIN_STATES,
  type CoverageTileUpdate,
  type CoverageUpdateData,
  type TerrainState,
  type TerrainStatus,
} from '../types/coverage';
import type { DetectionUpdateData } from '../types/detections';
import type { EventMessage } from '../types/events';
import {
  INTERRUPTION_REASONS,
  MISSION_STATES,
  type ActiveTarget,
  type MissionRuntimeError,
  type InterruptionReason,
  type MissionState,
  type MissionUpdateData,
} from '../types/mission';
import type { TelemetryData } from '../types/telemetry';
import {
  HEALTH_STATES,
  type CameraHealth,
  type DetectorHealth,
  type HealthState,
  type VisionStatus,
} from '../types/vision';

export type ParseResult =
  | { kind: 'ok'; message: EventMessage }
  /** Well-formed message of a type this build does not handle yet. Safe to ignore. */
  | { kind: 'unknown_type'; type: string }
  | { kind: 'invalid'; reason: string };

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseTelemetryData(raw: unknown): TelemetryData | string {
  if (typeof raw !== 'object' || raw === null) return 'data is not an object';
  const d = raw as Record<string, unknown>;

  if (typeof d.timestamp !== 'string' || Number.isNaN(Date.parse(d.timestamp))) {
    return 'timestamp is missing or not ISO-8601';
  }
  for (const field of ['latitudeDeg', 'longitudeDeg', 'relativeAltitudeM', 'groundSpeedMps'] as const) {
    if (!isFiniteNumber(d[field])) return `${field} is missing or not a finite number`;
  }
  if (d.headingDeg !== null && !isFiniteNumber(d.headingDeg)) {
    return 'headingDeg must be a finite number or null';
  }
  if (Math.abs(d.latitudeDeg as number) > 90) return 'latitudeDeg is out of range';
  if (Math.abs(d.longitudeDeg as number) > 180) return 'longitudeDeg is out of range';

  return {
    timestamp: d.timestamp,
    latitudeDeg: d.latitudeDeg as number,
    longitudeDeg: d.longitudeDeg as number,
    relativeAltitudeM: d.relativeAltitudeM as number,
    headingDeg: d.headingDeg as number | null,
    groundSpeedMps: d.groundSpeedMps as number,
    // PHASE 3. Optional, and deliberately NOT derived from relativeAltitudeM when
    // absent: height above takeoff and height above ground differ by the terrain
    // under the aircraft, so a fallback would be a fabricated altitude. A negative
    // value is impossible above ground and is treated as unavailable.
    altitudeAglM:
      isFiniteNumber(d.altitudeAglM) && d.altitudeAglM >= 0 ? d.altitudeAglM : null,
  };
}

function parseActiveTarget(raw: unknown): ActiveTarget | string {
  if (!isObj(raw)) return 'activeTarget is not an object';
  for (const field of ['latitudeDeg', 'longitudeDeg', 'altitudeM'] as const) {
    if (!isFiniteNumber(raw[field])) return `activeTarget.${field} is missing or not a number`;
  }
  // Only HOME_RELATIVE exists today. Rejecting anything else stops an altitude being
  // silently read against the wrong datum.
  if (raw.altitudeReference !== 'HOME_RELATIVE') {
    return 'activeTarget.altitudeReference must be HOME_RELATIVE';
  }
  return {
    latitudeDeg: raw.latitudeDeg as number,
    longitudeDeg: raw.longitudeDeg as number,
    altitudeM: raw.altitudeM as number,
    altitudeReference: 'HOME_RELATIVE',
  };
}

function parseRuntimeError(raw: unknown): MissionRuntimeError | string {
  if (!isObj(raw)) return 'runtimeError is not an object';
  if (typeof raw.code !== 'string') return 'runtimeError.code is missing';
  if (typeof raw.message !== 'string') return 'runtimeError.message is missing';
  return {
    code: raw.code,
    message: raw.message,
    details: isObj(raw.details) ? raw.details : {},
  };
}

function parseMissionData(raw: unknown): MissionUpdateData | string {
  if (!isObj(raw)) return 'data is not an object';
  const d = raw;

  for (const field of ['executionId', 'planId'] as const) {
    if (typeof d[field] !== 'string') return `${field} is missing or not a string`;
  }
  if (typeof d.timestamp !== 'string' || Number.isNaN(Date.parse(d.timestamp))) {
    return 'timestamp is missing or not ISO-8601';
  }
  if (typeof d.missionState !== 'string' || !MISSION_STATES.includes(d.missionState as MissionState)) {
    return `missionState is missing or unrecognized: ${String(d.missionState)}`;
  }

  // The backend serializes with exclude_none, so these arrive absent rather than null.
  let activeTarget: ActiveTarget | null = null;
  if (d.activeTarget !== undefined && d.activeTarget !== null) {
    const parsed = parseActiveTarget(d.activeTarget);
    if (typeof parsed === 'string') return parsed;
    activeTarget = parsed;
  }

  let runtimeError: MissionRuntimeError | null = null;
  if (d.runtimeError !== undefined && d.runtimeError !== null) {
    const parsed = parseRuntimeError(d.runtimeError);
    if (typeof parsed === 'string') return parsed;
    runtimeError = parsed;
  }

  // The backend's own account of why it interrupted or returned. Discarding it
  // would leave the console guessing at a reason it was already told.
  let interruptionReason: InterruptionReason | null = null;
  if (d.interruptionReason !== undefined && d.interruptionReason !== null) {
    if (
      typeof d.interruptionReason !== 'string' ||
      !INTERRUPTION_REASONS.includes(d.interruptionReason as InterruptionReason)
    ) {
      return `interruptionReason is unrecognized: ${String(d.interruptionReason)}`;
    }
    interruptionReason = d.interruptionReason as InterruptionReason;
  }

  return {
    executionId: d.executionId as string,
    planId: d.planId as string,
    missionState: d.missionState as MissionState,
    activeTarget,
    runtimeError,
    interruptionReason,
    timestamp: d.timestamp,
    // PHASE 2. Unlike the fields above, an unrecognized value here is NOT a parse
    // failure. These arrive on the same socket the whole console depends on, and a
    // backend that adds an activity this build has not seen must not be able to stop
    // telemetry, state and errors from reaching the operator.
    flightActivity: parseFlightActivity(d.flightActivity),
    holdReason: parseHoldReason(d.holdReason),
    activeRevisitCandidateId:
      typeof d.activeRevisitCandidateId === 'string' && d.activeRevisitCandidateId !== ''
        ? d.activeRevisitCandidateId
        : null,
    manualControlReady: d.manualControlReady === true,
    // PHASE 3. Absent on any backend without the coverage slice, in which case the
    // route is drawn exactly as it always was.
    routeProgress: parseRouteProgress(d.routeProgress),
  };
}

function parseHealth(raw: unknown, name: 'camera' | 'detector', timeField: string):
  | { state: HealthState; at: string | null }
  | string {
  if (!isObj(raw)) return `${name} is missing or not an object`;
  if (typeof raw.state !== 'string' || !HEALTH_STATES.includes(raw.state as HealthState)) {
    return `${name}.state is missing or unrecognized: ${String(raw.state)}`;
  }

  // Null before the first frame or inference. Absent is tolerated too, in case the
  // backend ever switches this event to exclude_none like the other two.
  const rawAt = raw[timeField];
  let at: string | null = null;
  if (rawAt !== undefined && rawAt !== null) {
    if (typeof rawAt !== 'string' || Number.isNaN(Date.parse(rawAt))) {
      return `${name}.${timeField} must be ISO-8601 or null`;
    }
    at = rawAt;
  }

  return { state: raw.state as HealthState, at };
}

function parseVisionStatus(raw: unknown): VisionStatus | string {
  if (!isObj(raw)) return 'data is not an object';
  const d = raw;

  if (typeof d.sessionId !== 'string') return 'sessionId is missing or not a string';
  if (!isFiniteNumber(d.revision) || d.revision < 0) return 'revision is missing or negative';
  if (typeof d.timestamp !== 'string' || Number.isNaN(Date.parse(d.timestamp))) {
    return 'timestamp is missing or not ISO-8601';
  }
  if (typeof d.automaticRtlTriggered !== 'boolean') {
    return 'automaticRtlTriggered is missing or not a boolean';
  }

  const camera = parseHealth(d.camera, 'camera', 'lastFrameAt');
  if (typeof camera === 'string') return camera;
  const detector = parseHealth(d.detector, 'detector', 'lastInferenceAt');
  if (typeof detector === 'string') return detector;

  // Null while the camera is healthy; a number only during an outage.
  let cameraOutageSeconds: number | null = null;
  if (d.cameraOutageSeconds !== undefined && d.cameraOutageSeconds !== null) {
    if (!isFiniteNumber(d.cameraOutageSeconds)) return 'cameraOutageSeconds must be a number or null';
    cameraOutageSeconds = d.cameraOutageSeconds;
  }

  return {
    sessionId: d.sessionId,
    revision: d.revision,
    timestamp: d.timestamp,
    camera: { state: camera.state, lastFrameAt: camera.at } satisfies CameraHealth,
    detector: { state: detector.state, lastInferenceAt: detector.at } satisfies DetectorHealth,
    cameraOutageSeconds,
    automaticRtlTriggered: d.automaticRtlTriggered,
  };
}

function parseDetectionData(raw: unknown): DetectionUpdateData | string {
  if (!isObj(raw)) return 'data is not an object';
  if (typeof raw.sessionId !== 'string') return 'sessionId is missing or not a string';
  if (!isFiniteNumber(raw.revision) || raw.revision < 0) return 'revision is missing or negative';
  const candidate = parseCandidate(raw.candidate);
  if (candidate === null) return 'candidate is missing or does not match the contract';
  return { sessionId: raw.sessionId, revision: raw.revision, candidate };
}

function parseTileUpdate(raw: unknown): CoverageTileUpdate | string {
  if (!isObj(raw)) return 'tileUpdates entry is not an object';
  if (!Number.isInteger(raw.tileRow) || !Number.isInteger(raw.tileCol)) {
    return 'tileRow and tileCol must be integers';
  }
  const cornersLonLat = parseCorners(raw.cornersLonLat);
  if (cornersLonLat === null) {
    return 'cornersLonLat must be four [longitude, latitude] pairs';
  }
  if (!Array.isArray(raw.addedCells)) return 'addedCells is missing or not an array';
  // An index outside the tile cannot be drawn, and silently keeping it would leave
  // the observed set disagreeing with what is on screen.
  if (!raw.addedCells.every(isValidCellIndex)) {
    return 'addedCells contains an index outside the tile';
  }
  return {
    tileRow: raw.tileRow as number,
    tileCol: raw.tileCol as number,
    cornersLonLat,
    addedCells: raw.addedCells as number[],
  };
}

function parseCoverageData(raw: unknown): CoverageUpdateData | string {
  if (!isObj(raw)) return 'data is not an object';
  if (typeof raw.sessionId !== 'string' || raw.sessionId === '') {
    return 'sessionId is missing or not a string';
  }
  if (!isFiniteNumber(raw.revision) || raw.revision < 0) return 'revision is missing or negative';

  // Absent means no tiles changed, which is a valid status-only update and is
  // explicitly NOT a clear.
  const rawTiles = raw.tileUpdates === undefined ? [] : raw.tileUpdates;
  if (!Array.isArray(rawTiles)) return 'tileUpdates is not an array';
  const tileUpdates: CoverageTileUpdate[] = [];
  for (const entry of rawTiles) {
    const tile = parseTileUpdate(entry);
    if (typeof tile === 'string') return tile;
    tileUpdates.push(tile);
  }

  return {
    sessionId: raw.sessionId,
    revision: raw.revision,
    reset: raw.reset === true,
    tileUpdates,
    ...parseCoverageStatus(raw),
  };
}

function parseTerrainStatus(raw: unknown): TerrainStatus | string {
  if (!isObj(raw)) return 'data is not an object';
  // An unrecognized state resolves to null rather than failing, and null is treated
  // as not ready everywhere it is used. A newer backend must be able to add a state
  // without this build granting flight authority on a word it does not know.
  const state =
    typeof raw.state === 'string' && TERRAIN_STATES.includes(raw.state as TerrainState)
      ? (raw.state as TerrainState)
      : null;
  return {
    state,
    message: typeof raw.message === 'string' && raw.message !== '' ? raw.message : null,
  };
}

/** Parse one raw WebSocket frame. Never throws. */
export function parseEvent(raw: string): ParseResult {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { kind: 'invalid', reason: 'frame is not valid JSON' };
  }
  if (typeof json !== 'object' || json === null) {
    return { kind: 'invalid', reason: 'frame is not a JSON object' };
  }
  const msg = json as Record<string, unknown>;
  if (typeof msg.type !== 'string') {
    return { kind: 'invalid', reason: 'message has no string "type" discriminator' };
  }

  switch (msg.type) {
    case 'telemetry_update': {
      const data = parseTelemetryData(msg.data);
      if (typeof data === 'string') return { kind: 'invalid', reason: `telemetry_update: ${data}` };
      return { kind: 'ok', message: { type: 'telemetry_update', data } };
    }
    case 'mission_update': {
      const data = parseMissionData(msg.data);
      if (typeof data === 'string') return { kind: 'invalid', reason: `mission_update: ${data}` };
      return { kind: 'ok', message: { type: 'mission_update', data } };
    }
    case 'vision_status': {
      const data = parseVisionStatus(msg.data);
      if (typeof data === 'string') return { kind: 'invalid', reason: `vision_status: ${data}` };
      return { kind: 'ok', message: { type: 'vision_status', data } };
    }
    case 'detection_update': {
      const data = parseDetectionData(msg.data);
      if (typeof data === 'string') return { kind: 'invalid', reason: `detection_update: ${data}` };
      return { kind: 'ok', message: { type: 'detection_update', data } };
    }
    case 'coverage_update': {
      const data = parseCoverageData(msg.data);
      if (typeof data === 'string') return { kind: 'invalid', reason: `coverage_update: ${data}` };
      return { kind: 'ok', message: { type: 'coverage_update', data } };
    }
    case 'terrain_status': {
      const data = parseTerrainStatus(msg.data);
      if (typeof data === 'string') return { kind: 'invalid', reason: `terrain_status: ${data}` };
      return { kind: 'ok', message: { type: 'terrain_status', data } };
    }
    default:
      return { kind: 'unknown_type', type: msg.type };
  }
}
