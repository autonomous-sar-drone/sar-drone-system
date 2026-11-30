#!/usr/bin/env node
/**
 * Stand-in for the FastAPI backend so the frontend can be developed and demoed alone.
 *
 * Covers the whole operator flow with no Webots, no SITL and no YOLO:
 *   - /ws/events          telemetry_update, mission_update, vision_status, detection_update
 *   - /ws/manual-control  PHASE 2 manual_ready / manual_input / manual_ack
 *   - /api/routes/preview, /api/missions/*, /api/detections/*
 *   - /api/camera/stream.mjpg and candidate snapshots (placeholder imagery)
 *
 * Manual flight really moves the aircraft on the map, so WASD / QE / Shift-Ctrl can
 * be demonstrated end to end. None of this is flight code: it holds the same state
 * the backend holds and speaks the same payloads, and nothing is ever decided in
 * the browser.
 *
 *   npm run mock:events                      # normal feed at 4 Hz
 *   npm run mock:events -- --stall-every 20  # go silent 6s every 20s (tests "Telemetry stopped")
 *   npm run mock:events -- --null-heading    # heading reported as unknown
 *   npm run mock:events -- --port 8000 --hz 10
 *   npm run mock:events -- --reject ROUTE_TOO_LONG   # every preview fails with that code
 */
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { CAMERA_FRAME_JPEG, SNAPSHOT_JPEG } from './mock-media.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? Number(args[i + 1]) : fallback;
};

const PORT = opt('port', 8000);
const HZ = opt('hz', 4);
const STALL_EVERY_S = opt('stall-every', 0);
const STALL_FOR_S = opt('stall-for', 6);
const NULL_HEADING = flag('null-heading');
const REJECT_IDX = args.indexOf('--reject');
const FORCED_ERROR = REJECT_IDX >= 0 ? args[REJECT_IDX + 1] : null;

// Lawnmower over a ~200 m x 150 m box. Origin is arbitrary; replace with the Webots GPS origin.
const ORIGIN = { lat: 30.2291, lon: -97.7555 };
const M_PER_DEG_LAT = 111_320;
const M_PER_DEG_LON = 111_320 * Math.cos((ORIGIN.lat * Math.PI) / 180);
const LANE_SPACING_M = 30;
const LANE_LENGTH_M = 200;
const LANES = 6;
const SPEED_MPS = 2; // matches WP_SPD 2 in the known-good SITL config
const ALT_M = 25;

const waypoints = [];
for (let i = 0; i < LANES; i++) {
  const y = i * LANE_SPACING_M;
  const [x0, x1] = i % 2 === 0 ? [0, LANE_LENGTH_M] : [LANE_LENGTH_M, 0];
  waypoints.push({ x: x0, y }, { x: x1, y });
}

// ---------------------------------------------------------------------------
// PHASE 3 coverage (contract reply of 25 November, C-01 to C-09).
// 128 x 128 cell tiles at 2 m, so a tile is 256 m square. Cells are row-major with
// row 0 north and column 0 west, and tile ids are signed.
const CELL_M = 2;
const TILE_CELLS = 128;
const TILE_M = CELL_M * TILE_CELLS;
const CAMERA_SWATH_M = 17; // half-width of the ground the camera is taken to see
const COVERAGE_HZ = 2;

/** Observed cells per tile key, plus the corners each tile was created with. */
let coverageTiles = new Map();
let coverageRevision = 0;
let coveragePending = new Map();
let coverageDirty = false;
let coverageReset = false;

const floorDiv = (a, b) => Math.floor(a / b);

/** Tile corners as [lon, lat] in NW, NE, SE, SW order, from the tile's metre bounds. */
function tileCorners(tileRow, tileCol) {
  const northM = -(tileRow * TILE_M);
  const southM = -((tileRow + 1) * TILE_M);
  const westM = tileCol * TILE_M;
  const eastM = (tileCol + 1) * TILE_M;
  const lat = (m) => ORIGIN.lat + m / M_PER_DEG_LAT;
  const lon = (m) => ORIGIN.lon + m / M_PER_DEG_LON;
  return [
    [lon(westM), lat(northM)],
    [lon(eastM), lat(northM)],
    [lon(eastM), lat(southM)],
    [lon(westM), lat(southM)],
  ];
}

/** Mark one ground point as observed. northM/eastM are metres from the origin. */
function observe(northM, eastM) {
  const globalRow = floorDiv(-northM, CELL_M);
  const globalCol = floorDiv(eastM, CELL_M);
  const tileRow = floorDiv(globalRow, TILE_CELLS);
  const tileCol = floorDiv(globalCol, TILE_CELLS);
  const index = (globalRow - tileRow * TILE_CELLS) * TILE_CELLS + (globalCol - tileCol * TILE_CELLS);
  const key = `${tileRow},${tileCol}`;

  let tile = coverageTiles.get(key);
  if (!tile) {
    tile = { tileRow, tileCol, corners: tileCorners(tileRow, tileCol), cells: new Set() };
    coverageTiles.set(key, tile);
  }
  if (tile.cells.has(index)) return; // already observed; never re-sent
  tile.cells.add(index);

  let pending = coveragePending.get(key);
  if (!pending) {
    pending = [];
    coveragePending.set(key, pending);
  }
  pending.push(index);
  coverageDirty = true;
}

/** Sweep the camera footprint under the aircraft. */
function accumulateCoverage() {
  const r = CAMERA_SWATH_M;
  for (let dy = -r; dy <= r; dy += CELL_M) {
    for (let dx = -r; dx <= r; dx += CELL_M) {
      if (dx * dx + dy * dy > r * r) continue;
      observe(pos.y + dy, pos.x + dx);
    }
  }
}

function observedCellTotal() {
  let total = 0;
  for (const tile of coverageTiles.values()) total += tile.cells.size;
  return total;
}

/** Whether the backend is adding to coverage right now (C-08). */
function accumulating() {
  return (
    execution !== null &&
    execution.missionState === 'RUNNING' &&
    execution.flightActivity === 'SEARCHING'
  );
}

/** Clear availability, exactly as the contract's server-side table states it. */
function clearAvailability() {
  if (observedCellTotal() === 0) {
    return { canClear: false, reason: 'There is no coverage to clear.' };
  }
  const state = execution?.missionState ?? 'IDLE';
  if (state === 'RUNNING') {
    return { canClear: false, reason: 'Stop or pause the search before clearing coverage.' };
  }
  if (state === 'PREFLIGHT_CHECK' || state === 'RETURNING_HOME') {
    return {
      canClear: false,
      reason: 'Not available while the aircraft is taking off or returning home.',
    };
  }
  return { canClear: true, reason: null };
}

/** A rough percentage so the panel has something real to show. */
function coveragePercent() {
  if (!execution) return null;
  const target = 4000; // cells the mock treats as a full search area
  return Math.round(Math.min(100, (observedCellTotal() / target) * 100) * 10) / 10;
}

function coverageStatusFields() {
  const { canClear, reason } = clearAvailability();
  return {
    planId: execution?.planId ?? null,
    coveragePercent: coveragePercent(),
    accumulating: accumulating(),
    canClear,
    clearUnavailableReason: reason,
  };
}

/**
 * PHASE 3. Terrain readiness. READY by default; --terrain=PREPARING or
 * --terrain=UNAVAILABLE exercises the gating and the operator banner.
 */
const TERRAIN_IDX = args.indexOf('--terrain');
const TERRAIN_STATE = TERRAIN_IDX >= 0 ? args[TERRAIN_IDX + 1] : 'READY';

function terrainFrame() {
  return {
    type: 'terrain_status',
    data: {
      state: TERRAIN_STATE,
      message:
        TERRAIN_STATE === 'UNAVAILABLE'
          ? 'Terrain data is unavailable for this operating area. Flight cannot start.'
          : null,
    },
  };
}

/** Route progress, counted off the mock's own lawnmower legs. */
function routeProgressFor() {
  if (!execution) return null;
  const totalSegments = waypoints.length - 1;
  // target is the waypoint being flown to, so everything before it is behind us.
  const completed = [];
  for (let i = 0; i < Math.max(0, target - 1); i++) completed.push(i);
  const onRoute = execution.missionState === 'RUNNING' && execution.flightActivity === 'SEARCHING';
  return {
    completedSegmentIndices: completed,
    activeSegmentIndex: onRoute && target - 1 < totalSegments ? Math.max(0, target - 1) : null,
    totalSegments,
  };
}

function coverageSnapshotBody() {
  const tiles = [];
  for (const tile of coverageTiles.values()) {
    const bytes = Buffer.alloc((TILE_CELLS * TILE_CELLS) / 8);
    for (const index of tile.cells) bytes[index >> 3] |= 1 << (index & 7);
    tiles.push({
      tileRow: tile.tileRow,
      tileCol: tile.tileCol,
      cornersLonLat: tile.corners,
      observedBitmap: bytes.toString('base64'),
    });
  }
  return {
    sessionId: SESSION_ID,
    revision: coverageRevision,
    tiles,
    ...coverageStatusFields(),
  };
}

/** One coverage_update, carrying only what changed since the last revision. */
function coverageFrame() {
  coverageRevision += 1;
  const tileUpdates = [];
  for (const [key, addedCells] of coveragePending) {
    const tile = coverageTiles.get(key);
    if (!tile) continue;
    tileUpdates.push({
      tileRow: tile.tileRow,
      tileCol: tile.tileCol,
      // Every touched tile carries its corners, including its first appearance.
      cornersLonLat: tile.corners,
      addedCells,
    });
  }
  coveragePending = new Map();
  const frame = {
    type: 'coverage_update',
    data: {
      sessionId: SESSION_ID,
      revision: coverageRevision,
      reset: coverageReset,
      tileUpdates,
      ...coverageStatusFields(),
    },
  };
  coverageReset = false;
  return frame;
}

let pos = { ...waypoints[0] };
let target = 1;
let headingDeg = 90;
let latest = null;
let tick = 0;

function step(dt) {
  const wp = waypoints[target];
  const dx = wp.x - pos.x;
  const dy = wp.y - pos.y;
  const dist = Math.hypot(dx, dy);
  const move = SPEED_MPS * dt;
  if (dist <= move) {
    pos = { ...wp };
    target = (target + 1) % waypoints.length;
  } else {
    pos.x += (dx / dist) * move;
    pos.y += (dy / dist) * move;
    // x = east, y = north; compass heading measured clockwise from north
    headingDeg = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
  }
  latest = {
    type: 'telemetry_update',
    data: {
      timestamp: new Date().toISOString(),
      latitudeDeg: ORIGIN.lat + pos.y / M_PER_DEG_LAT,
      longitudeDeg: ORIGIN.lon + pos.x / M_PER_DEG_LON,
      relativeAltitudeM: ALT_M + Math.sin(tick / 10) * 0.3,
      headingDeg: NULL_HEADING ? null : Math.round(headingDeg * 100) / 100,
      groundSpeedMps: SPEED_MPS + Math.sin(tick / 7) * 0.1,
      // PHASE 3. The backend computes this from terrain; the mock pretends the
      // ground rises gently eastward so the two altitudes visibly differ.
      altitudeAglM: Math.max(0, ALT_M - pos.x * 0.01 + Math.sin(tick / 10) * 0.3),
    },
  };
  tick++;
}

function stalled() {
  if (!STALL_EVERY_S) return false;
  const t = (tick / HZ) % STALL_EVERY_S;
  return t > STALL_EVERY_S - STALL_FOR_S;
}

// ---------------------------------------------------------------------------
// POST /api/routes/preview (mock of the backend Geospatial planner)
// ---------------------------------------------------------------------------
const DEFAULT_PLANNING = { searchAltitudeM: 25, laneSpacingM: 20 };
const MAX_TRANSIT_M = 2000;
const MAX_ROUTE_M = 20000;
const MAX_AREA_M2 = 2_000_000;
let planCounter = 0;

function toLocal(v, ref) {
  return {
    x: (v.longitudeDeg - ref.lon) * 111_320 * Math.cos((ref.lat * Math.PI) / 180),
    y: (v.latitudeDeg - ref.lat) * 111_320,
  };
}
function toLatLon(p, ref) {
  return {
    latitudeDeg: ref.lat + p.y / 111_320,
    longitudeDeg: ref.lon + p.x / (111_320 * Math.cos((ref.lat * Math.PI) / 180)),
  };
}
function cross(o, a, b) {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}
function segsCross(a, b, c, d) {
  const d1 = cross(c, d, a), d2 = cross(c, d, b), d3 = cross(a, b, c), d4 = cross(a, b, d);
  return d1 * d2 < 0 && d3 * d4 < 0;
}
function selfIntersects(pts) {
  const n = pts.length;
  for (let i = 0; i < n; i++)
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segsCross(pts[i], pts[(i + 1) % n], pts[j], pts[(j + 1) % n])) return true;
    }
  return false;
}
function area(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) s += cross({ x: 0, y: 0 }, pts[i], pts[(i + 1) % pts.length]);
  return Math.abs(s) / 2;
}
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function planRoute(body) {
  const vertices = body?.searchArea?.vertices;
  const planning = { ...DEFAULT_PLANNING, ...(body?.planning ?? {}) };
  const fail = (status, code, message, details = {}) => ({ status, body: { detail: { code, message, details } } });

  if (FORCED_ERROR) {
    const details = FORCED_ERROR === 'SEARCH_AREA_OUT_OF_RANGE'
      ? { distanceToStartM: 4820.0, maxTransitDistanceM: MAX_TRANSIT_M }
      : FORCED_ERROR === 'INVALID_SEARCH_AREA' ? { reason: 'AREA_TOO_LARGE' } : {};
    return fail(422, FORCED_ERROR, `Forced by --reject ${FORCED_ERROR}`, details);
  }
  if (!Array.isArray(vertices) || vertices.length < 3)
    return fail(422, 'INVALID_SEARCH_AREA', 'A search area needs at least three vertices.', { reason: 'TOO_FEW_VERTICES' });
  if (!latest)
    return fail(409, 'VEHICLE_POSITION_UNAVAILABLE', 'No current vehicle position.');

  const ref = { lat: vertices[0].latitudeDeg, lon: vertices[0].longitudeDeg };
  const pts = vertices.map((v) => toLocal(v, ref));
  if (selfIntersects(pts))
    return fail(422, 'INVALID_SEARCH_AREA', 'Search area edges cross.', { reason: 'SELF_INTERSECTION' });
  const a = area(pts);
  if (a < 1) return fail(422, 'INVALID_SEARCH_AREA', 'Search area has no area.', { reason: 'DEGENERATE_AREA' });
  if (a > MAX_AREA_M2) return fail(422, 'INVALID_SEARCH_AREA', 'Search area too large.', { reason: 'AREA_TOO_LARGE' });

  // Back-and-forth east-west passes, clipped to the polygon with a scanline.
  const ys = pts.map((p) => p.y);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const lanes = [];
  for (let y = minY + planning.laneSpacingM / 2; y < maxY; y += planning.laneSpacingM) {
    const xs = [];
    for (let i = 0; i < pts.length; i++) {
      const p1 = pts[i], p2 = pts[(i + 1) % pts.length];
      if ((p1.y <= y && p2.y > y) || (p2.y <= y && p1.y > y)) {
        xs.push(p1.x + ((y - p1.y) / (p2.y - p1.y)) * (p2.x - p1.x));
      }
    }
    if (xs.length >= 2) lanes.push({ y, x0: Math.min(...xs), x1: Math.max(...xs) });
  }
  if (lanes.length === 0) {
    // Area thinner than one lane: fly through the centroid instead.
    const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
    lanes.push({ y: cy, x0: cx, x1: cx });
  }
  const path = [];
  lanes.forEach((lane, i) => {
    const [a1, b1] = i % 2 === 0 ? [lane.x0, lane.x1] : [lane.x1, lane.x0];
    path.push({ x: a1, y: lane.y }, { x: b1, y: lane.y });
  });

  const drone = toLocal(latest.data, ref);
  const distanceToStartM = dist(drone, path[0]);
  let routeDistanceM = 0;
  for (let i = 1; i < path.length; i++) routeDistanceM += dist(path[i - 1], path[i]);

  if (distanceToStartM > MAX_TRANSIT_M)
    return fail(422, 'SEARCH_AREA_OUT_OF_RANGE', 'The search area is too far from the current vehicle position.', {
      distanceToStartM: Math.round(distanceToStartM * 10) / 10,
      maxTransitDistanceM: MAX_TRANSIT_M,
    });
  if (routeDistanceM > MAX_ROUTE_M)
    return fail(422, 'ROUTE_TOO_LONG', 'The generated route exceeds the route-length policy.', {
      routeDistanceM: Math.round(routeDistanceM), maxRouteDistanceM: MAX_ROUTE_M,
    });

  planCounter += 1;
  return {
    status: 200,
    body: {
      planId: `mock-plan-${planCounter}`,
      route: {
        waypoints: path.map((p) => ({
          ...toLatLon(p, ref),
          altitudeM: planning.searchAltitudeM,
          altitudeReference: 'HOME_RELATIVE',
        })),
      },
      metrics: {
        distanceToStartM: Math.round(distanceToStartM * 10) / 10,
        routeDistanceM: Math.round(routeDistanceM * 10) / 10,
      },
      planningUsed: planning,
    },
  };
}

// ---------------------------------------------------------------------------
// Mission execution, detections, vision health and the PHASE 2 contract
//
// A stand-in, not flight code. It holds the same state the backend holds and
// speaks the same payloads, so the console can be demonstrated end to end with
// no Webots, no SITL and no YOLO. State only ever moves here, never in the
// browser: a click asks, and the socket is what answers.
// ---------------------------------------------------------------------------
const SESSION_ID = `mock-session-${Date.now().toString(36)}`;
let manualAltitudeM = ALT_M;

/** Report the current pose without advancing the lawnmower. */
function publishTelemetry(altitudeM, groundSpeedMps = 0) {
  latest = {
    type: 'telemetry_update',
    data: {
      timestamp: new Date().toISOString(),
      latitudeDeg: ORIGIN.lat + pos.y / M_PER_DEG_LAT,
      longitudeDeg: ORIGIN.lon + pos.x / M_PER_DEG_LON,
      relativeAltitudeM: altitudeM,
      headingDeg: NULL_HEADING ? null : Math.round(headingDeg * 100) / 100,
      groundSpeedMps,
      // PHASE 3, same pretend slope as the autonomous path above.
      altitudeAglM: Math.max(0, altitudeM - pos.x * 0.01),
    },
  };
  tick++;
}
const ISO = () => new Date().toISOString();

let execution = null;
let visionRevision = 0;
let detectionRevision = 0;
let candidates = [];
let runningSinceMs = null;
let nextCandidateAtMs = null;
const pendingTimers = new Set();

/** A timer that can be cancelled when the mission moves on underneath it. */
function later(ms, fn) {
  const id = setTimeout(() => {
    pendingTimers.delete(id);
    fn();
  }, ms);
  pendingTimers.add(id);
  return id;
}
function cancelPending() {
  for (const id of pendingTimers) clearTimeout(id);
  pendingTimers.clear();
}

function broadcast(message) {
  const frame = JSON.stringify(message);
  for (const client of wss.clients) if (client.readyState === 1) client.send(frame);
}

function missionFrame() {
  return {
    type: 'mission_update',
    data: {
      executionId: execution.executionId,
      planId: execution.planId,
      missionState: execution.missionState,
      activeTarget: execution.activeTarget ?? null,
      interruptionReason: execution.interruptionReason ?? null,
      runtimeError: null,
      timestamp: ISO(),
      // PHASE 2
      flightActivity: execution.flightActivity,
      holdReason: execution.holdReason,
      activeRevisitCandidateId: execution.activeRevisitCandidateId,
      manualControlReady: execution.manualControlReady,
      // PHASE 3 (C-10). Reset per execution, and no active leg unless the
      // aircraft is actually flying the route.
      routeProgress: routeProgressFor(),
    },
  };
}

/** Every mission change goes through here, so the socket is never out of step. */
function setMission(patch, note) {
  execution = { ...execution, ...patch };
  if (execution.missionState === 'RUNNING' && runningSinceMs === null) {
    runningSinceMs = Date.now();
    nextCandidateAtMs = Date.now() + 8000;
  }
  broadcast(missionFrame());
  console.log(
    `mission -> ${execution.missionState}` +
      `${execution.flightActivity ? ` / ${execution.flightActivity}` : ''}` +
      `${execution.holdReason ? ` (${execution.holdReason})` : ''}` +
      `${note ? `  ${note}` : ''}`,
  );
}

function executionBody() {
  return {
    executionId: execution.executionId,
    planId: execution.planId,
    missionState: execution.missionState,
    activeTarget: execution.activeTarget ?? null,
    interruptionReason: execution.interruptionReason ?? null,
    flightActivity: execution.flightActivity,
    holdReason: execution.holdReason,
    activeRevisitCandidateId: execution.activeRevisitCandidateId,
    manualControlReady: execution.manualControlReady,
  };
}

const conflict = (message, details = {}) => ({
  status: 409,
  body: { detail: { code: 'MISSION_ACTION_NOT_ALLOWED', message, details } },
});

// --- detections ------------------------------------------------------------

function makeCandidate() {
  const number = candidates.length + 1;
  // Every third sighting has no usable capture pose, so the disabled Revisit
  // control is visible in a demo rather than only in tests.
  const hasViewpoint = number % 3 !== 0;
  return {
    candidateId: `mock-cand-${number}`,
    candidateNumber: number,
    executionId: execution?.executionId ?? null,
    status: 'PENDING',
    firstObservedAt: ISO(),
    capturedAt: ISO(),
    publishedAt: ISO(),
    reviewedAt: null,
    confidence: Math.round((0.62 + Math.random() * 0.33) * 100) / 100,
    boundingBox: {
      xPx: 120, yPx: 60, widthPx: 60, heightPx: 110,
      frameWidthPx: 640, frameHeightPx: 360,
    },
    estimatedLocation: {
      latitudeDeg: ORIGIN.lat + (pos.y + 6) / M_PER_DEG_LAT,
      longitudeDeg: ORIGIN.lon + (pos.x + 6) / M_PER_DEG_LON,
      method: hasViewpoint ? 'TERRAIN_RAYCAST' : 'CAMERA_POSITION_FALLBACK',
      quality: hasViewpoint ? 'TERRAIN_ADJUSTED' : 'CAMERA_POSITION_ONLY',
    },
    snapshotUrl: `/api/detections/mock-cand-${number}/snapshot`,
    // PHASE 2
    revisitAvailable: hasViewpoint,
    revisitUnavailableReason: hasViewpoint ? null : 'No capture pose was recorded for this sighting.',
  };
}

function publishCandidate() {
  const candidate = makeCandidate();
  candidates.push(candidate);
  detectionRevision += 1;
  broadcast({
    type: 'detection_update',
    data: { sessionId: SESSION_ID, revision: detectionRevision, candidate },
  });
  console.log(`detection #${candidate.candidateNumber} published (confidence ${candidate.confidence})`);
}

function reviewCandidate(candidateId, decision) {
  const candidate = candidates.find((c) => c.candidateId === candidateId);
  if (!candidate) return { status: 404, body: { detail: { code: 'NOT_FOUND', message: 'No such candidate.', details: {} } } };
  if (decision !== 'CONFIRM' && decision !== 'DISMISS') {
    return { status: 422, body: { detail: { code: 'INVALID_DECISION', message: 'decision must be CONFIRM or DISMISS.', details: {} } } };
  }
  candidate.status = decision === 'CONFIRM' ? 'CONFIRMED' : 'DISMISSED';
  candidate.reviewedAt = ISO();
  detectionRevision += 1;
  broadcast({
    type: 'detection_update',
    data: { sessionId: SESSION_ID, revision: detectionRevision, candidate },
  });
  console.log(`detection #${candidate.candidateNumber} -> ${candidate.status}`);
  return { status: 200, body: { sessionId: SESSION_ID, revision: detectionRevision, candidate } };
}

// --- vision health ---------------------------------------------------------

function visionFrame() {
  visionRevision += 1;
  return {
    type: 'vision_status',
    data: {
      sessionId: SESSION_ID,
      revision: visionRevision,
      timestamp: ISO(),
      camera: { state: 'LIVE', lastFrameAt: ISO() },
      detector: { state: 'LIVE', lastInferenceAt: ISO() },
      cameraOutageSeconds: null,
      automaticRtlTriggered: false,
    },
  };
}

// --- mission commands ------------------------------------------------------

function commence(body) {
  const planId = body?.planId;
  if (typeof planId !== 'string' || planId === '') {
    return { status: 422, body: { detail: { code: 'INVALID_REQUEST', message: 'planId is required.', details: {} } } };
  }
  if (execution && ['RUNNING', 'PAUSED', 'PREFLIGHT_CHECK', 'RETURNING_HOME'].includes(execution.missionState)) {
    return conflict('A search is already running.', { missionState: execution.missionState });
  }
  cancelPending();
  candidates = [];
  runningSinceMs = null;
  execution = {
    executionId: `mock-exec-${Date.now().toString(36)}`,
    planId,
    missionState: 'PREFLIGHT_CHECK',
    activeTarget: null,
    interruptionReason: null,
    flightActivity: null,
    holdReason: null,
    activeRevisitCandidateId: null,
    manualControlReady: false,
  };
  broadcast(missionFrame());
  console.log('mission -> PREFLIGHT_CHECK  (arming, 2.5s)');
  later(2500, () => setMission({ missionState: 'RUNNING', flightActivity: 'SEARCHING' }));
  return { status: 200, body: executionBody() };
}

function command(name, body) {
  if (!execution) return conflict('No search is running.');
  const state = execution.missionState;
  const activity = execution.flightActivity;

  switch (name) {
    case 'pause':
      if (state !== 'RUNNING') return conflict('The search is not running.', { missionState: state });
      setMission({ missionState: 'PAUSED', flightActivity: 'HOLDING', holdReason: 'OPERATOR_PAUSE' });
      break;

    case 'resume':
      if (state !== 'PAUSED' || activity !== 'HOLDING') {
        return conflict('The search is not holding.', { missionState: state, flightActivity: activity });
      }
      cancelPending();
      setMission({ missionState: 'RUNNING', flightActivity: 'SEARCHING', holdReason: null, manualControlReady: false });
      break;

    case 'stop':
      if (state !== 'RUNNING' && state !== 'PAUSED') {
        return conflict('There is nothing to stop.', { missionState: state });
      }
      cancelPending();
      setMission({
        missionState: 'RETURNING_HOME', flightActivity: null, holdReason: null,
        activeRevisitCandidateId: null, manualControlReady: false,
        interruptionReason: 'OPERATOR_STOP',
      });
      later(5000, () => setMission({ missionState: 'COMPLETED' }));
      break;

    case 'continue':
      if (state !== 'INTERRUPTED') return conflict('The search was not interrupted.', { missionState: state });
      setMission({ missionState: 'RUNNING', flightActivity: 'SEARCHING', interruptionReason: null });
      break;

    // --- PHASE 2 ---
    case 'take-controls':
      if (state === 'RETURNING_HOME' || state === 'PREFLIGHT_CHECK' || state === 'COMPLETED') {
        return conflict('Not while the aircraft is taking off or returning home.', { missionState: state });
      }
      if (activity === 'MANUAL_CONTROL') return conflict('You already have control.');
      cancelPending();
      // Readiness is deliberately a beat behind the state change: the console must
      // wait for the aircraft to say it will accept input, not assume it.
      setMission({
        missionState: 'PAUSED', flightActivity: 'MANUAL_CONTROL',
        holdReason: null, activeRevisitCandidateId: null, manualControlReady: false,
      }, '(waiting on the vehicle)');
      later(700, () => {
        if (execution?.flightActivity !== 'MANUAL_CONTROL') return;
        setMission({ manualControlReady: true }, '(ready for input)');
        for (const socket of manualClients) sendManualReady(socket);
      });
      break;

    case 'give-controls':
      if (activity !== 'MANUAL_CONTROL') return conflict('Manual control is not active.', { flightActivity: activity });
      manualAxes = { forward: 0, right: 0, up: 0, yaw: 0 };
      setMission({
        missionState: 'PAUSED', flightActivity: 'HOLDING',
        holdReason: 'MANUAL_RELEASE', manualControlReady: false,
      });
      break;

    case 'revisit': {
      const candidateId = body?.candidateId;
      if (typeof candidateId !== 'string' || candidateId === '') {
        return { status: 422, body: { detail: { code: 'INVALID_REQUEST', message: 'candidateId is required.', details: {} } } };
      }
      const candidate = candidates.find((c) => c.candidateId === candidateId);
      if (!candidate) return conflict('No such sighting.', { candidateId });
      if (!candidate.revisitAvailable) {
        return conflict('No stored viewpoint for that sighting.', { candidateId });
      }
      const canRevisit =
        (state === 'RUNNING' && activity === 'SEARCHING') ||
        (state === 'PAUSED' && activity === 'HOLDING' && execution.holdReason !== 'REVISIT_ARRIVAL');
      if (!canRevisit) return conflict('The aircraft cannot start a revisit right now.', { missionState: state, flightActivity: activity });
      cancelPending();
      setMission({
        missionState: 'PAUSED', flightActivity: 'REVISITING',
        holdReason: null, activeRevisitCandidateId: candidateId, manualControlReady: false,
      });
      later(7000, () => {
        if (execution?.flightActivity !== 'REVISITING') return;
        // Arrived. The id is cleared so Cancel revisit stops being offered, and
        // the hold reason is what tells the console this is a viewpoint hold.
        setMission({
          flightActivity: 'HOLDING', holdReason: 'REVISIT_ARRIVAL',
          activeRevisitCandidateId: null,
        });
      });
      break;
    }

    case 'cancel-revisit':
      if (activity !== 'REVISITING') return conflict('No revisit is in progress.', { flightActivity: activity });
      cancelPending();
      setMission({
        flightActivity: 'HOLDING', holdReason: 'OPERATOR_PAUSE', activeRevisitCandidateId: null,
      });
      break;

    default:
      return { status: 404, body: { detail: { code: 'UNKNOWN_COMMAND', message: name, details: {} } } };
  }
  return { status: 200, body: executionBody() };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      try {
        resolve(raw === '' ? {} : JSON.parse(raw));
      } catch {
        resolve(null);
      }
    });
  });
}

/** Repeating single-frame MJPEG, so the camera panel has something to show. */
function streamCamera(res) {
  const boundary = 'mockframe';
  res.writeHead(200, {
    'Content-Type': `multipart/x-mixed-replace; boundary=${boundary}`,
    'Cache-Control': 'no-store',
    Connection: 'close',
  });
  const push = () => {
    if (res.writableEnded) return;
    res.write(`--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${CAMERA_FRAME_JPEG.length}\r\n\r\n`);
    res.write(CAMERA_FRAME_JPEG);
    res.write('\r\n');
  };
  push();
  const timer = setInterval(push, 200);
  res.on('close', () => clearInterval(timer));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;

  if (req.method === 'GET' && path === '/api/camera/stream.mjpg') return streamCamera(res);

  if (req.method === 'GET' && /^\/api\/detections\/[^/]+\/snapshot$/.test(path)) {
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': SNAPSHOT_JPEG.length });
    return res.end(SNAPSHOT_JPEG);
  }

  if (req.method === 'GET' && path === '/api/coverage') {
    return sendJson(res, 200, coverageSnapshotBody());
  }

  if (req.method === 'POST' && path === '/api/coverage/clear') {
    const { canClear, reason } = clearAvailability();
    if (!canClear) {
      console.log(`POST /api/coverage/clear -> 409 ${reason}`);
      return sendJson(res, 409, {
        detail: { code: 'COVERAGE_ACTION_NOT_ALLOWED', message: reason, details: {} },
      });
    }
    coverageTiles = new Map();
    coveragePending = new Map();
    coverageReset = true;
    // Broadcast first, so the revision this response reports is one the socket has
    // actually delivered. Bumping the revision here and letting the next heartbeat
    // bump it again would leave a hole in the socket's sequence, and every client
    // watching it would see a gap and refetch for no reason.
    broadcast(coverageFrame());
    coverageDirty = false;
    console.log('POST /api/coverage/clear -> 200 (history cleared)');
    // The response IS the new authoritative state, so the console needs no refetch.
    return sendJson(res, 200, coverageSnapshotBody());
  }

  if (req.method === 'GET' && path === '/api/terrain/status') {
    return sendJson(res, 200, terrainFrame().data);
  }

  if (req.method === 'GET' && path === '/api/detections') {
    return sendJson(res, 200, { sessionId: SESSION_ID, revision: detectionRevision, candidates });
  }

  if (req.method === 'POST' && path === '/api/routes/preview') {
    const body = await readBody(req);
    if (body === null) return sendJson(res, 422, { detail: [{ msg: 'body is not valid JSON' }] });
    const result = planRoute(body);
    console.log(`POST /api/routes/preview -> ${result.status}${result.status === 200 ? '' : ` ${result.body.detail.code}`}`);
    // Short delay so the UI's "generating" state is visible.
    return setTimeout(() => sendJson(res, result.status, result.body), 500);
  }

  if (req.method === 'POST' && path === '/api/missions/commence') {
    const body = await readBody(req);
    const result = commence(body);
    console.log(`POST ${path} -> ${result.status}`);
    return sendJson(res, result.status, result.body);
  }

  const missionCommand = path.match(/^\/api\/missions\/([^/]+)\/([a-z-]+)$/);
  if (req.method === 'POST' && missionCommand) {
    const body = await readBody(req);
    const requestedId = decodeURIComponent(missionCommand[1]);
    // A stale browser tab must not be able to drive the current execution.
    if (execution && requestedId !== execution.executionId) {
      console.log(`POST ${path} -> 404 (stale execution id)`);
      return sendJson(res, 404, { detail: { code: 'EXECUTION_NOT_FOUND', message: 'No such execution.', details: { requestedId } } });
    }
    const result = command(missionCommand[2], body);
    console.log(`POST ${path} -> ${result.status}${result.status === 200 ? '' : ` ${result.body.detail.code}`}`);
    return sendJson(res, result.status, result.body);
  }

  const review = path.match(/^\/api\/detections\/([^/]+)\/review$/);
  if (req.method === 'POST' && review) {
    const body = await readBody(req);
    const result = reviewCandidate(decodeURIComponent(review[1]), body?.decision);
    return sendJson(res, result.status, result.body);
  }

  sendJson(res, 404, { detail: 'Not found' });
});

// ---------------------------------------------------------------------------
// WebSockets
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ noServer: true });
const manualWss = new WebSocketServer({ noServer: true });
const manualClients = new Set();
let manualAxes = { forward: 0, right: 0, up: 0, yaw: 0 };
let controlEpoch = 0;

server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname === '/ws/events') {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  } else if (pathname === '/ws/manual-control') {
    manualWss.handleUpgrade(req, socket, head, (ws) => manualWss.emit('connection', ws, req));
  } else {
    socket.destroy();
  }
});

wss.on('connection', (socket) => {
  console.log(`events client connected (${wss.clients.size} total)`);
  // Contract rule: a newly connected browser gets the current state immediately.
  if (latest) socket.send(JSON.stringify(latest));
  if (execution) socket.send(JSON.stringify(missionFrame()));
  socket.send(JSON.stringify(visionFrame()));
  // PHASE 3. The contract says the latest terrain status goes out on every
  // connect and reconnect, before any change events.
  socket.send(JSON.stringify(terrainFrame()));
  socket.on('close', () => console.log(`events client disconnected (${wss.clients.size} total)`));
});

function sendManualReady(socket) {
  if (socket.readyState !== 1 || !execution) return;
  controlEpoch += 1;
  socket.send(
    JSON.stringify({
      type: 'manual_ready',
      data: {
        executionId: execution.executionId,
        controlEpoch: `mock-epoch-${controlEpoch}`,
        inputMaxAgeMs: 500,
        watchdogMs: 350,
        sendIntervalMs: 100,
      },
    }),
  );
  console.log(`manual_ready sent (epoch mock-epoch-${controlEpoch})`);
}

let lastLoggedAxes = '';

manualWss.on('connection', (socket) => {
  manualClients.add(socket);
  console.log('manual-control client connected');
  // Clearance only once the aircraft actually reports ready.
  if (execution?.manualControlReady) sendManualReady(socket);

  socket.on('message', (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (message?.type !== 'manual_input') return;
    const d = message.data ?? {};
    if (execution?.flightActivity !== 'MANUAL_CONTROL' || !execution.manualControlReady) return;
    manualAxes = {
      forward: Number(d.forward) || 0,
      right: Number(d.right) || 0,
      up: Number(d.up) || 0,
      yaw: Number(d.yaw) || 0,
    };
    const signature = `${manualAxes.forward}${manualAxes.right}${manualAxes.up}${manualAxes.yaw}`;
    if (signature !== lastLoggedAxes) {
      lastLoggedAxes = signature;
      console.log(
        `manual input  forward=${manualAxes.forward} right=${manualAxes.right} ` +
          `up=${manualAxes.up} yaw=${manualAxes.yaw}`,
      );
    }
    socket.send(JSON.stringify({ type: 'manual_ack', data: { sequence: d.sequence, accepted: true } }));
  });

  socket.on('close', () => {
    manualClients.delete(socket);
    manualAxes = { forward: 0, right: 0, up: 0, yaw: 0 };
    console.log('manual-control client disconnected');
  });
});

// ---------------------------------------------------------------------------
// Simulation tick
// ---------------------------------------------------------------------------
setInterval(() => {
  const activity = execution?.flightActivity ?? null;
  const state = execution?.missionState ?? null;

  if (activity === 'MANUAL_CONTROL') {
    // Drone-heading relative, same as the real contract. Diagonals are normalized,
    // which is the backend's job in the real system and is done here for the same
    // reason: so the aircraft does not fly faster sideways than forwards.
    const { forward, right, up, yaw } = manualAxes;
    headingDeg = (headingDeg + yaw * (20 / HZ) + 360) % 360;
    const magnitude = Math.hypot(forward, right);
    if (magnitude > 0) {
      const speed = 2.0 / HZ;
      const rad = (headingDeg * Math.PI) / 180;
      const fx = Math.sin(rad), fy = Math.cos(rad);
      pos.x += ((forward * fx + right * fy) / magnitude) * speed;
      pos.y += ((forward * fy - right * fx) / magnitude) * speed;
    }
    manualAltitudeM = Math.min(40, Math.max(5, manualAltitudeM + up * (0.75 / HZ)));
    publishTelemetry(manualAltitudeM, magnitude > 0 ? 2.0 : 0);
  } else if (state === 'RUNNING' || activity === 'REVISITING') {
    step(1 / HZ);
    manualAltitudeM = ALT_M;
  } else {
    // Holding, returning, or nothing started: keep reporting, do not move.
    publishTelemetry(manualAltitudeM);
  }

  // PHASE 3. Coverage grows only during the autonomous search, per C-08, so a
  // manual excursion or a revisit leaves the percentage where it was.
  if (accumulating()) accumulateCoverage();

  if (stalled() || !latest) return;
  broadcast(latest);

  if (runningSinceMs !== null && nextCandidateAtMs !== null && candidates.length < 4 && Date.now() >= nextCandidateAtMs) {
    nextCandidateAtMs = Date.now() + 14000;
    publishCandidate();
  }
}, 1000 / HZ);

setInterval(() => broadcast(visionFrame()), 2000);

// PHASE 3. Batched coverage at roughly 2 Hz. A status-only frame still goes out
// when nothing new was observed, so the console sees accumulating and canClear
// change without waiting for the aircraft to move.
setInterval(() => {
  if (!coverageDirty && coverageTiles.size === 0 && !execution) return;
  broadcast(coverageFrame());
  coverageDirty = false;
}, 1000 / COVERAGE_HZ);

server.listen(PORT);
console.log(`mock backend on http://localhost:${PORT}`);
console.log(`  ws   /ws/events            telemetry, mission, vision, detections,`);
console.log(`                             PHASE 3 coverage and terrain status`);
console.log(`  ws   /ws/manual-control    PHASE 2 manual flight`);
console.log(`  http /api/routes/preview, /api/missions/*, /api/detections/*`);
console.log(`  http /api/coverage, /api/coverage/clear, /api/terrain/status  PHASE 3`);
console.log(`  http /api/camera/stream.mjpg (placeholder imagery)`);
console.log(`  terrain ${TERRAIN_STATE}  (--terrain PREPARING | UNAVAILABLE to try the gating)`);
if (FORCED_ERROR) console.log(`every preview will fail with ${FORCED_ERROR}`);
if (STALL_EVERY_S) console.log(`stalling ${STALL_FOR_S}s every ${STALL_EVERY_S}s`);
if (NULL_HEADING) console.log('heading reported as null');
