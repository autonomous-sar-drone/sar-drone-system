import { describe, expect, it, vi } from 'vitest';
import {
  clearCoverage,
  fetchCoverage,
  parseCorners,
  parseCoverageError,
  parseCoverageSnapshot,
  parseCoverageStatus,
} from './coverageClient';
import { BITMAP_BYTES } from '../features/coverage/coverageTiles';

const CORNERS = [
  [-98.452180000, 31.005840000],
  [-98.449499328, 31.005839972],
  [-98.449499393, 31.003530952],
  [-98.452180000, 31.003530980],
];

function bitmapOf(indices: number[]): string {
  const bytes = new Uint8Array(BITMAP_BYTES);
  for (const i of indices) bytes[i >> 3] |= 1 << (i & 7);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

const body = (over: Record<string, unknown> = {}) => ({
  sessionId: 'run-7f3a',
  revision: 412,
  tiles: [{ tileRow: 0, tileCol: 0, cornersLonLat: CORNERS, observedBitmap: bitmapOf([1, 2]) }],
  planId: 'plan-abc',
  coveragePercent: 21.8,
  accumulating: true,
  canClear: true,
  clearUnavailableReason: null,
  ...over,
});

function fetchReturning(status: number, payload: unknown) {
  return vi.fn(async () =>
    ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
    }) as unknown as Response,
  );
}

describe('parseCorners', () => {
  it('accepts four [longitude, latitude] pairs', () => {
    expect(parseCorners(CORNERS)).toEqual(CORNERS);
  });

  it('rejects the wrong number of corners', () => {
    expect(parseCorners(CORNERS.slice(0, 3))).toBeNull();
    expect(parseCorners([...CORNERS, CORNERS[0]])).toBeNull();
  });

  it('rejects an out-of-range coordinate', () => {
    // Catches a [lat, lon] pair wherever the latitude exceeds 90, which is the
    // only part of a transposition this check can see.
    expect(parseCorners([[200, 31], ...CORNERS.slice(1)])).toBeNull();
    expect(parseCorners([[-98, 95], ...CORNERS.slice(1)])).toBeNull();
  });

  it('rejects a non-numeric coordinate', () => {
    expect(parseCorners([['-98', 31], ...CORNERS.slice(1)])).toBeNull();
    expect(parseCorners('nope')).toBeNull();
  });
});

describe('parseCoverageStatus', () => {
  it('reads the contract fields', () => {
    expect(parseCoverageStatus(body())).toEqual({
      planId: 'plan-abc',
      coveragePercent: 21.8,
      accumulating: true,
      canClear: true,
      clearUnavailableReason: null,
    });
  });

  it('defaults to the cautious reading when fields are absent', () => {
    // Nothing accumulating, nothing clearable, no percentage, until the backend
    // actually says otherwise.
    expect(parseCoverageStatus({})).toEqual({
      planId: null,
      coveragePercent: null,
      accumulating: false,
      canClear: false,
      clearUnavailableReason: null,
    });
  });

  it('keeps the reason the backend gave for a disabled clear', () => {
    const status = parseCoverageStatus({
      canClear: false,
      clearUnavailableReason: 'Stop or pause the search before clearing coverage.',
    });
    expect(status.clearUnavailableReason).toMatch(/stop or pause/i);
  });

  it('treats an empty string as absent', () => {
    expect(parseCoverageStatus({ planId: '', clearUnavailableReason: '' }).planId).toBeNull();
  });
});

describe('parseCoverageSnapshot', () => {
  it('accepts a contract-shaped snapshot', () => {
    const snapshot = parseCoverageSnapshot(body());
    expect(snapshot?.sessionId).toBe('run-7f3a');
    expect(snapshot?.tiles).toHaveLength(1);
    expect(snapshot?.revision).toBe(412);
  });

  it('accepts an empty tile list, which is a cleared state', () => {
    expect(parseCoverageSnapshot(body({ tiles: [] }))?.tiles).toEqual([]);
  });

  it('rejects the whole snapshot when one tile is malformed', () => {
    // Unlike a socket delta, this response is the authoritative whole. Dropping a
    // bad tile would leave a hole the operator reads as unflown ground.
    for (const bad of [
      { tileRow: 0, tileCol: 0, cornersLonLat: CORNERS, observedBitmap: btoa('short') },
      { tileRow: 0, tileCol: 0, cornersLonLat: CORNERS.slice(0, 2), observedBitmap: bitmapOf([]) },
      { tileRow: 0.5, tileCol: 0, cornersLonLat: CORNERS, observedBitmap: bitmapOf([]) },
      { tileRow: 0, tileCol: 0, cornersLonLat: CORNERS },
    ]) {
      expect(parseCoverageSnapshot(body({ tiles: [bad] })), JSON.stringify(bad)).toBeNull();
    }
  });

  it('rejects a bitmap that is not exactly one tile', () => {
    const short = body({
      tiles: [{ tileRow: 0, tileCol: 0, cornersLonLat: CORNERS, observedBitmap: btoa('x') }],
    });
    expect(parseCoverageSnapshot(short)).toBeNull();
  });

  it('rejects a missing session or revision', () => {
    expect(parseCoverageSnapshot(body({ sessionId: '' }))).toBeNull();
    expect(parseCoverageSnapshot(body({ revision: -1 }))).toBeNull();
    expect(parseCoverageSnapshot(body({ tiles: 'none' }))).toBeNull();
    expect(parseCoverageSnapshot(null)).toBeNull();
  });
});

describe('parseCoverageError', () => {
  it('reads the shared FastAPI envelope', () => {
    const error = parseCoverageError(409, {
      detail: {
        code: 'COVERAGE_ACTION_NOT_ALLOWED',
        message: 'There is no coverage to clear.',
        details: {},
      },
    });
    expect(error.code).toBe('COVERAGE_ACTION_NOT_ALLOWED');
    expect(error.message).toBe('There is no coverage to clear.');
  });

  it('falls back when the body is not the envelope', () => {
    expect(parseCoverageError(500, 'boom').code).toBe('UNEXPECTED_RESPONSE');
    expect(parseCoverageError(500, { detail: 'boom' }).message).toContain('500');
  });
});

describe('fetchCoverage', () => {
  it('GETs /api/coverage and returns the snapshot', async () => {
    const fetchImpl = fetchReturning(200, body());
    const result = await fetchCoverage({ fetchImpl });
    expect(fetchImpl).toHaveBeenCalledWith('/api/coverage', expect.objectContaining({ method: 'GET' }));
    expect(result.ok && result.value.revision).toBe(412);
  });

  it('reports a response that does not match the contract', async () => {
    const result = await fetchCoverage({ fetchImpl: fetchReturning(200, { nope: true }) });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('UNEXPECTED_RESPONSE');
  });

  it('reports an unreachable backend rather than throwing', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('network');
    });
    const result = await fetchCoverage({ fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(!result.ok && result.error.code).toBe('NETWORK_ERROR');
  });

  it('lets an abort through, so an unmount is not reported as a failure', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new DOMException('aborted', 'AbortError');
    });
    await expect(
      fetchCoverage({ fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow('aborted');
  });
});

describe('clearCoverage', () => {
  it('POSTs and returns the new authoritative state', async () => {
    const cleared = body({ tiles: [], revision: 413, canClear: false });
    const fetchImpl = fetchReturning(200, cleared);
    const result = await clearCoverage({ fetchImpl });
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/coverage/clear',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(result.ok && result.value.tiles).toEqual([]);
    expect(result.ok && result.value.revision).toBe(413);
  });

  it('surfaces a rejected clear with the backend reason', async () => {
    const fetchImpl = fetchReturning(409, {
      detail: {
        code: 'COVERAGE_ACTION_NOT_ALLOWED',
        message: 'Stop or pause the search before clearing coverage.',
        details: {},
      },
    });
    const result = await clearCoverage({ fetchImpl });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toMatch(/stop or pause/i);
  });
});
