import { describe, expect, it } from 'vitest';
import { parseEvent } from './parseEvent';

const valid = {
  type: 'telemetry_update',
  data: {
    timestamp: '2026-09-30T18:00:00.000Z',
    latitudeDeg: 30.2291,
    longitudeDeg: -97.7555,
    relativeAltitudeM: 25,
    headingDeg: 90,
    groundSpeedMps: 2,
    altitudeAglM: 18,
  },
};

const frame = (overrides: Record<string, unknown>) =>
  JSON.stringify({ ...valid, data: { ...valid.data, ...overrides } });

describe('parseEvent', () => {
  it('accepts a contract-shaped telemetry_update', () => {
    const result = parseEvent(JSON.stringify(valid));
    expect(result).toEqual({ kind: 'ok', message: valid });
  });

  it('accepts null heading (unknown sentinel from the aircraft)', () => {
    const result = parseEvent(frame({ headingDeg: null }));
    expect(result.kind).toBe('ok');
  });

  it('ignores message types not handled yet instead of failing', () => {
    expect(parseEvent(JSON.stringify({ type: 'weather_update', data: {} }))).toEqual({
      kind: 'unknown_type',
      type: 'weather_update',
    });
  });

  it.each([
    ['not JSON', 'nope'],
    ['no type', JSON.stringify({ data: valid.data })],
    ['missing latitude', frame({ latitudeDeg: undefined })],
    ['string number', frame({ groundSpeedMps: '2' })],
    ['NaN-like heading', frame({ headingDeg: 'unknown' })],
    ['bad timestamp', frame({ timestamp: 'yesterday' })],
    ['latitude out of range', frame({ latitudeDeg: 91 })],
    ['snake_case backend field leaked', JSON.stringify({ type: 'telemetry_update', data: { latitude_deg: 1 } })],
  ])('rejects %s', (_label, raw) => {
    expect(parseEvent(raw).kind).toBe('invalid');
  });
});

describe('parseEvent: mission_update', () => {
  const data = {
    executionId: 'exec-1',
    planId: 'plan-1',
    missionState: 'RUNNING',
    timestamp: '2026-10-26T20:00:00Z',
    activeTarget: {
      latitudeDeg: 30.2291,
      longitudeDeg: -97.7555,
      altitudeM: 25,
      altitudeReference: 'HOME_RELATIVE',
    },
  };
  const frame = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ type: 'mission_update', data: { ...data, ...over } });

  it('accepts a full update', () => {
    const result = parseEvent(frame());
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok' && result.message.type === 'mission_update') {
      expect(result.message.data.missionState).toBe('RUNNING');
      expect(result.message.data.activeTarget?.altitudeM).toBe(25);
      expect(result.message.data.runtimeError).toBeNull();
    }
  });

  it('normalizes an omitted activeTarget to null', () => {
    // exclude_none on the backend means the key is absent, not null.
    const { activeTarget: _omitted, ...rest } = data;
    const result = parseEvent(JSON.stringify({ type: 'mission_update', data: rest }));
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok' && result.message.type === 'mission_update') {
      expect(result.message.data.activeTarget).toBeNull();
    }
  });

  it('reads a runtime error when the backend reports one', () => {
    const result = parseEvent(
      frame({ runtimeError: { code: 'VEHICLE_NOT_READY', message: 'disarmed', details: { armed: false } } }),
    );
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok' && result.message.type === 'mission_update') {
      expect(result.message.data.runtimeError?.code).toBe('VEHICLE_NOT_READY');
    }
  });

  it('rejects a mission state this build does not know', () => {
    const result = parseEvent(frame({ missionState: 'LANDING' }));
    expect(result.kind).toBe('invalid');
  });

  it('rejects a missing timestamp', () => {
    const { timestamp: _omitted, ...rest } = data;
    const result = parseEvent(JSON.stringify({ type: 'mission_update', data: rest }));
    expect(result.kind).toBe('invalid');
  });

  it('rejects a target measured against another datum', () => {
    const result = parseEvent(
      frame({ activeTarget: { ...data.activeTarget, altitudeReference: 'AMSL' } }),
    );
    expect(result.kind).toBe('invalid');
  });

  it('still ignores types this build does not handle', () => {
    const result = parseEvent(JSON.stringify({ type: 'weather_update', data: {} }));
    expect(result).toEqual({ kind: 'unknown_type', type: 'weather_update' });
  });
});

describe('parseEvent: vision_status', () => {
  const data = {
    sessionId: 'vision-session-abc123',
    revision: 3,
    timestamp: '2026-11-02T20:00:00.000Z',
    camera: { state: 'LIVE', lastFrameAt: '2026-11-02T20:00:00.000Z' },
    detector: { state: 'UNAVAILABLE', lastInferenceAt: null },
    cameraOutageSeconds: null,
    automaticRtlTriggered: false,
  };
  const frame = (d: unknown) => parseEvent(JSON.stringify({ type: 'vision_status', data: d }));

  it('reads a healthy status', () => {
    const result = frame(data);
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok' && result.message.type === 'vision_status') {
      expect(result.message.data.camera.state).toBe('LIVE');
      expect(result.message.data.detector.lastInferenceAt).toBeNull();
      expect(result.message.data.revision).toBe(3);
    }
  });

  it('accepts the explicit nulls this event sends', () => {
    // vision_status is serialized WITHOUT exclude_none, unlike the other two events.
    const result = frame({ ...data, cameraOutageSeconds: null, camera: { state: 'STARTING', lastFrameAt: null } });
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok' && result.message.type === 'vision_status') {
      expect(result.message.data.cameraOutageSeconds).toBeNull();
      expect(result.message.data.camera.lastFrameAt).toBeNull();
    }
  });

  it('reads an outage with the automatic return home', () => {
    const result = frame({
      ...data,
      camera: { state: 'UNAVAILABLE', lastFrameAt: '2026-11-02T19:59:00.000Z' },
      cameraOutageSeconds: 61.5,
      automaticRtlTriggered: true,
    });
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok' && result.message.type === 'vision_status') {
      expect(result.message.data.cameraOutageSeconds).toBeCloseTo(61.5);
      expect(result.message.data.automaticRtlTriggered).toBe(true);
    }
  });

  it('rejects a health state the frontend does not know', () => {
    const result = frame({ ...data, camera: { state: 'DEGRADED', lastFrameAt: null } });
    expect(result).toEqual({
      kind: 'invalid',
      reason: 'vision_status: camera.state is missing or unrecognized: DEGRADED',
    });
  });

  it('rejects a missing automaticRtlTriggered rather than assuming false', () => {
    const { automaticRtlTriggered: _omitted, ...rest } = data;
    expect(frame(rest).kind).toBe('invalid');
  });

  it('rejects a non-numeric outage', () => {
    expect(frame({ ...data, cameraOutageSeconds: 'a while' }).kind).toBe('invalid');
  });
});

describe('parseEvent: detection_update', () => {
  const candidate = {
    candidateId: 'cand-1',
    candidateNumber: 1,
    executionId: null,
    status: 'PENDING',
    firstObservedAt: '2026-11-04T15:00:00.000Z',
    capturedAt: '2026-11-04T15:00:01.000Z',
    publishedAt: '2026-11-04T15:00:02.000Z',
    reviewedAt: null,
    confidence: 0.91,
    boundingBox: {
      xPx: 10, yPx: 20, widthPx: 30, heightPx: 40, frameWidthPx: 1280, frameHeightPx: 720,
    },
    estimatedLocation: null,
    snapshotUrl: '/api/detections/cand-1/snapshot',
  };
  const frame = (d: unknown) => parseEvent(JSON.stringify({ type: 'detection_update', data: d }));

  it('reads a candidate update', () => {
    const result = frame({ sessionId: 's1', revision: 7, candidate });
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok' && result.message.type === 'detection_update') {
      expect(result.message.data.revision).toBe(7);
      expect(result.message.data.candidate.candidateId).toBe('cand-1');
      expect(result.message.data.candidate.estimatedLocation).toBeNull();
    }
  });

  it('rejects an update whose candidate does not match the contract', () => {
    const result = frame({ sessionId: 's1', revision: 7, candidate: { candidateId: 'x' } });
    expect(result).toEqual({
      kind: 'invalid',
      reason: 'detection_update: candidate is missing or does not match the contract',
    });
  });

  it('rejects a missing revision', () => {
    expect(frame({ sessionId: 's1', candidate }).kind).toBe('invalid');
  });
});

describe('parseEvent: mission interruptionReason', () => {
  const base = {
    executionId: 'exec-1',
    planId: 'plan-1',
    missionState: 'RETURNING_HOME',
    timestamp: '2026-11-07T15:00:00.000Z',
  };
  const frame = (d: unknown) => parseEvent(JSON.stringify({ type: 'mission_update', data: d }));

  it('keeps the backend reason for a return', () => {
    const result = frame({ ...base, interruptionReason: 'CAMERA_UNAVAILABLE' });
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok' && result.message.type === 'mission_update') {
      expect(result.message.data.interruptionReason).toBe('CAMERA_UNAVAILABLE');
    }
  });

  it('treats an absent reason as none, since the event uses exclude_none', () => {
    const result = frame(base);
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok' && result.message.type === 'mission_update') {
      expect(result.message.data.interruptionReason).toBeNull();
    }
  });

  it('rejects a reason the frontend does not know rather than dropping it', () => {
    // Silently discarding it is what hid the reason from the operator before.
    const result = frame({ ...base, interruptionReason: 'BATTERY_LOW' });
    expect(result).toEqual({
      kind: 'invalid',
      reason: 'mission_update: interruptionReason is unrecognized: BATTERY_LOW',
    });
  });
});

/* ------------------------------------------------------------------ PHASE 2 */

describe('mission_update with the Phase 2 fields', () => {
  const base = {
    executionId: 'exec-1',
    planId: 'plan-1',
    missionState: 'PAUSED',
    timestamp: '2026-11-17T15:00:00.000Z',
  };
  const frame = (data: Record<string, unknown>) =>
    parseEvent(JSON.stringify({ type: 'mission_update', data: { ...base, ...data } }));

  it('carries activity, hold reason, revisit target and readiness', () => {
    const result = frame({
      flightActivity: 'MANUAL_CONTROL',
      holdReason: 'MANUAL_RELEASE',
      activeRevisitCandidateId: 'cand-2',
      manualControlReady: true,
    routeProgress: null,
    });
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok' || result.message.type !== 'mission_update') return;
    expect(result.message.data.flightActivity).toBe('MANUAL_CONTROL');
    expect(result.message.data.holdReason).toBe('MANUAL_RELEASE');
    expect(result.message.data.activeRevisitCandidateId).toBe('cand-2');
    expect(result.message.data.manualControlReady).toBe(true);
  });

  it('accepts a frame from a backend that sends none of them', () => {
    const result = frame({});
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok' || result.message.type !== 'mission_update') return;
    expect(result.message.data.flightActivity).toBeNull();
    expect(result.message.data.manualControlReady).toBe(false);
  });

  it('keeps delivering the frame when an activity is newer than this build', () => {
    // This socket carries telemetry, state and errors. A single unrecognized value
    // must not be able to stop all of that reaching the operator.
    const result = frame({ flightActivity: 'ORBITING', holdReason: 'WEATHER' });
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok' || result.message.type !== 'mission_update') return;
    expect(result.message.data.missionState).toBe('PAUSED');
    expect(result.message.data.flightActivity).toBeNull();
    expect(result.message.data.holdReason).toBeNull();
  });
});

describe('detection_update with the revisit fields', () => {
  const CANDIDATE = {
    candidateId: 'cand-1',
    candidateNumber: 1,
    executionId: null,
    status: 'PENDING',
    firstObservedAt: '2026-11-17T15:00:00.000Z',
    capturedAt: '2026-11-17T15:00:01.000Z',
    publishedAt: '2026-11-17T15:00:02.000Z',
    reviewedAt: null,
    confidence: 0.91,
    boundingBox: {
      xPx: 10, yPx: 20, widthPx: 30, heightPx: 40, frameWidthPx: 1280, frameHeightPx: 720,
    },
    estimatedLocation: null,
    snapshotUrl: '/api/detections/cand-1/snapshot',
  };

  it('reads revisit availability and its reason', () => {
    const result = parseEvent(
      JSON.stringify({
        type: 'detection_update',
        data: {
          sessionId: 's1',
          revision: 2,
          candidate: {
            ...CANDIDATE,
            revisitAvailable: true,
            revisitUnavailableReason: null,
          },
        },
      }),
    );
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok' || result.message.type !== 'detection_update') return;
    expect(result.message.data.candidate.revisitAvailable).toBe(true);
  });

  it('defaults to no revisit when the backend does not mention it', () => {
    const result = parseEvent(
      JSON.stringify({
        type: 'detection_update',
        data: { sessionId: 's1', revision: 2, candidate: CANDIDATE },
      }),
    );
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok' || result.message.type !== 'detection_update') return;
    expect(result.message.data.candidate.revisitAvailable).toBe(false);
    expect(result.message.data.candidate.revisitUnavailableReason).toBeNull();
  });
});

describe('parseEvent: coverage_update (PHASE 3)', () => {
  const CORNERS = [
    [-98.452180000, 31.005840000],
    [-98.449499328, 31.005839972],
    [-98.449499393, 31.003530952],
    [-98.452180000, 31.003530980],
  ];
  const coverage = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      type: 'coverage_update',
      data: {
        sessionId: 'run-7f3a',
        revision: 412,
        reset: false,
        tileUpdates: [{ tileRow: 0, tileCol: 0, cornersLonLat: CORNERS, addedCells: [643, 644] }],
        planId: 'plan-abc',
        coveragePercent: 21.8,
        accumulating: true,
        canClear: false,
        clearUnavailableReason: 'Stop or pause the search before clearing coverage.',
        ...over,
      },
    });

  const dataOf = (raw: string) => {
    const result = parseEvent(raw);
    if (result.kind !== 'ok' || result.message.type !== 'coverage_update') {
      throw new Error(`expected a coverage_update, got ${JSON.stringify(result)}`);
    }
    return result.message.data;
  };

  it('accepts a contract-shaped update', () => {
    const data = dataOf(coverage());
    expect(data.sessionId).toBe('run-7f3a');
    expect(data.revision).toBe(412);
    expect(data.tileUpdates[0].addedCells).toEqual([643, 644]);
    expect(data.coveragePercent).toBe(21.8);
    expect(data.accumulating).toBe(true);
  });

  it('keeps the corners in the order they arrived', () => {
    // NW, NE, SE, SW. Reordering here would rotate every tile on the map.
    expect(dataOf(coverage()).tileUpdates[0].cornersLonLat).toEqual(CORNERS);
  });

  it('treats an empty or absent tileUpdates as a status-only heartbeat', () => {
    expect(dataOf(coverage({ tileUpdates: [] })).tileUpdates).toEqual([]);
    const { tileUpdates, ...withoutTiles } = JSON.parse(coverage()).data;
    void tileUpdates;
    const result = parseEvent(JSON.stringify({ type: 'coverage_update', data: withoutTiles }));
    expect(result.kind).toBe('ok');
  });

  it('carries the reset flag', () => {
    expect(dataOf(coverage({ reset: true })).reset).toBe(true);
    expect(dataOf(coverage({})).reset).toBe(false);
  });

  it('defaults the status fields the cautious way when they are absent', () => {
    // Nothing is accumulating and nothing may be cleared until the backend says so.
    const bare = JSON.stringify({
      type: 'coverage_update',
      data: { sessionId: 'run-7f3a', revision: 1 },
    });
    const data = dataOf(bare);
    expect(data.accumulating).toBe(false);
    expect(data.canClear).toBe(false);
    expect(data.coveragePercent).toBeNull();
    expect(data.planId).toBeNull();
  });

  it('reads a percentage outside 0 to 100 as no data', () => {
    // Showing 140% would be worse than showing nothing.
    expect(dataOf(coverage({ coveragePercent: 140 })).coveragePercent).toBeNull();
    expect(dataOf(coverage({ coveragePercent: -1 })).coveragePercent).toBeNull();
    expect(dataOf(coverage({ coveragePercent: 0 })).coveragePercent).toBe(0);
    expect(dataOf(coverage({ coveragePercent: 100 })).coveragePercent).toBe(100);
  });

  it('rejects a cell index outside the tile rather than keeping an undrawable cell', () => {
    const bad = coverage({
      tileUpdates: [{ tileRow: 0, tileCol: 0, cornersLonLat: CORNERS, addedCells: [16384] }],
    });
    expect(parseEvent(bad).kind).toBe('invalid');
  });

  it('rejects corners that are not four coordinate pairs', () => {
    for (const cornersLonLat of [CORNERS.slice(0, 3), 'nope', [[1], [2], [3], [4]]]) {
      const bad = coverage({
        tileUpdates: [{ tileRow: 0, tileCol: 0, cornersLonLat, addedCells: [1] }],
      });
      expect(parseEvent(bad).kind, JSON.stringify(cornersLonLat)).toBe('invalid');
    }
  });

  it('rejects a latitude and longitude the wrong way round when it is out of range', () => {
    const swapped = CORNERS.map(([lon, lat]) => [lat, lon]);
    const bad = coverage({
      tileUpdates: [{ tileRow: 0, tileCol: 0, cornersLonLat: swapped, addedCells: [1] }],
    });
    expect(parseEvent(bad).kind).toBe('invalid');
  });

  it('rejects non-integer tile ids but accepts negative ones', () => {
    const withTile = (tileRow: unknown, tileCol: unknown) =>
      parseEvent(coverage({
        tileUpdates: [{ tileRow, tileCol, cornersLonLat: CORNERS, addedCells: [1] }],
      }));
    expect(withTile(-1, -1).kind).toBe('ok');
    expect(withTile(0.5, 0).kind).toBe('invalid');
    expect(withTile('0', 0).kind).toBe('invalid');
  });
});

describe('parseEvent: terrain_status (PHASE 3)', () => {
  const terrain = (data: unknown) => parseEvent(JSON.stringify({ type: 'terrain_status', data }));
  const stateOf = (data: unknown) => {
    const result = terrain(data);
    if (result.kind !== 'ok' || result.message.type !== 'terrain_status') {
      throw new Error('expected a terrain_status');
    }
    return result.message.data;
  };

  it('reads the three contract states', () => {
    for (const state of ['PREPARING', 'READY', 'UNAVAILABLE'] as const) {
      expect(stateOf({ state, message: null }).state).toBe(state);
    }
  });

  it('keeps the operator message on a failure', () => {
    const data = stateOf({ state: 'UNAVAILABLE', message: 'Terrain data is unavailable.' });
    expect(data.message).toBe('Terrain data is unavailable.');
  });

  it('resolves an unrecognized state to null rather than failing the payload', () => {
    // A newer backend must be able to add a state. Null is read as not ready
    // everywhere, so an unknown word never grants flight authority.
    expect(stateOf({ state: 'DOWNLOADING', message: null }).state).toBeNull();
    expect(stateOf({ message: null }).state).toBeNull();
  });
});

describe('parseEvent: routeProgress on mission_update (PHASE 3)', () => {
  const mission = (over: Record<string, unknown>) =>
    JSON.stringify({
      type: 'mission_update',
      data: {
        executionId: 'exec-1',
        planId: 'plan-1',
        missionState: 'RUNNING',
        timestamp: '2026-10-26T20:00:00Z',
        ...over,
      },
    });

  const withProgress = (routeProgress: unknown) => {
    const result = parseEvent(mission({ routeProgress }));
    if (result.kind !== 'ok' || result.message.type !== 'mission_update') {
      throw new Error(`expected a mission_update, got ${JSON.stringify(result)}`);
    }
    return result.message.data.routeProgress;
  };

  it('reads a contract-shaped report', () => {
    expect(withProgress({
      completedSegmentIndices: [0, 1, 2], activeSegmentIndex: 3, totalSegments: 37,
    })).toEqual({ completedSegmentIndices: [0, 1, 2], activeSegmentIndex: 3, totalSegments: 37 });
  });

  it('is null when the backend does not report it', () => {
    expect(withProgress(undefined)).toBeNull();
    expect(withProgress(null)).toBeNull();
  });

  it('accepts a null active segment, which is every non-route activity', () => {
    expect(withProgress({
      completedSegmentIndices: [0], activeSegmentIndex: null, totalSegments: 5,
    })?.activeSegmentIndex).toBeNull();
  });

  it('sorts and deduplicates, so styling cannot depend on arrival order', () => {
    expect(withProgress({
      completedSegmentIndices: [2, 0, 2, 1], activeSegmentIndex: null, totalSegments: 5,
    })?.completedSegmentIndices).toEqual([0, 1, 2]);
  });

  it('discards a malformed report rather than styling half a route', () => {
    // Half a progress report would mark legs as flown on no evidence. An ordinary
    // route is a much safer failure than a route claiming legs are done.
    for (const bad of [
      { completedSegmentIndices: [0], activeSegmentIndex: 0 },
      { completedSegmentIndices: 'all', activeSegmentIndex: 0, totalSegments: 5 },
      { completedSegmentIndices: [0, 9], activeSegmentIndex: null, totalSegments: 5 },
      { completedSegmentIndices: [0], activeSegmentIndex: 9, totalSegments: 5 },
      { completedSegmentIndices: [-1], activeSegmentIndex: null, totalSegments: 5 },
      { completedSegmentIndices: [0], activeSegmentIndex: null, totalSegments: -1 },
    ]) {
      expect(withProgress(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('does not fail the whole mission payload over bad progress', () => {
    // mission_update carries the state the entire console depends on.
    const result = parseEvent(mission({ routeProgress: 'nonsense' }));
    expect(result.kind).toBe('ok');
  });
});

describe('parseEvent: altitudeAglM (PHASE 3)', () => {
  const aglOf = (raw: string) => {
    const result = parseEvent(raw);
    if (result.kind !== 'ok' || result.message.type !== 'telemetry_update') {
      throw new Error('expected a telemetry_update');
    }
    return result.message.data.altitudeAglM;
  };

  it('reads the value the backend sent', () => {
    expect(aglOf(frame({ altitudeAglM: 18 }))).toBe(18);
    expect(aglOf(frame({ altitudeAglM: 0 }))).toBe(0);
  });

  it('is null when absent, and never derived from relativeAltitudeM', () => {
    // Height above takeoff and height above ground differ by the terrain under
    // the aircraft, so a fallback would be a fabricated altitude.
    expect(aglOf(frame({ altitudeAglM: undefined, relativeAltitudeM: 25 }))).toBeNull();
    expect(aglOf(frame({ altitudeAglM: null }))).toBeNull();
  });

  it('treats a negative or non-numeric value as unavailable', () => {
    // Nothing is a negative distance above the ground.
    expect(aglOf(frame({ altitudeAglM: -7 }))).toBeNull();
    expect(aglOf(frame({ altitudeAglM: '18' }))).toBeNull();
    expect(aglOf(frame({ altitudeAglM: Number.NaN }))).toBeNull();
  });

  it('does not discard an otherwise valid telemetry event over it', () => {
    expect(parseEvent(frame({ altitudeAglM: 'nonsense' })).kind).toBe('ok');
  });
});
