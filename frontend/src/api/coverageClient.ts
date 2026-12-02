/**
 * HTTP client for the coverage slice.
 * Source of truth: contract reply of 25 November 2026, C-03 and C-05.
 *
 * GET /api/coverage is the authoritative full state and is what every recovery
 * path uses: first load, a socket reconnect, a revision gap, and a session change.
 * POST /api/coverage/clear returns the same body, so a clear needs no second fetch.
 */
import type {
  CoverageError,
  CoverageSnapshot,
  CoverageStatus,
  CoverageTileSnapshot,
  LonLat,
  TileCorners,
} from '../types/coverage';
import { BITMAP_BYTES, decodeObservedBitmap } from '../features/coverage/coverageTiles';

export type CoverageResult<T> = { ok: true; value: T } | { ok: false; error: CoverageError };

interface Options {
  signal?: AbortSignal;
  /** Injected in tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
}

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** One [lon, lat] pair, range-checked so a transposed pair cannot slip through. */
function parseLonLat(raw: unknown): LonLat | null {
  if (!Array.isArray(raw) || raw.length !== 2) return null;
  const [lon, lat] = raw;
  if (!isFiniteNumber(lon) || !isFiniteNumber(lat)) return null;
  if (Math.abs(lon) > 180 || Math.abs(lat) > 90) return null;
  return [lon, lat];
}

/**
 * The four corners, NW NE SE SW.
 *
 * A latitude of 31 and a longitude of -98 are both valid numbers, so a [lat, lon]
 * pair would often parse happily and put the overlay in the wrong hemisphere. The
 * range check above catches it only when the latitude exceeds 90, which is why the
 * order is also asserted against the contract's fixture in the tile tests.
 */
export function parseCorners(raw: unknown): TileCorners | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const corners = raw.map(parseLonLat);
  if (corners.some((c) => c === null)) return null;
  return corners as unknown as TileCorners;
}

/**
 * The run-level fields both the socket update and the HTTP snapshot carry.
 *
 * Every one of them is optional in the sense that an older backend may omit it.
 * None of them may fail the payload, because they ride on the same socket the whole
 * console depends on. The defaults are the cautious reading: nothing is being
 * accumulated and nothing may be cleared until the backend says otherwise.
 */
export function parseCoverageStatus(raw: Record<string, unknown>): CoverageStatus {
  return {
    planId: typeof raw.planId === 'string' && raw.planId !== '' ? raw.planId : null,
    // A percentage outside 0 to 100 is a backend bug, and showing it would be worse
    // than showing nothing, so it reads as No data.
    coveragePercent:
      isFiniteNumber(raw.coveragePercent) &&
      raw.coveragePercent >= 0 &&
      raw.coveragePercent <= 100
        ? raw.coveragePercent
        : null,
    accumulating: raw.accumulating === true,
    canClear: raw.canClear === true,
    clearUnavailableReason:
      typeof raw.clearUnavailableReason === 'string' && raw.clearUnavailableReason !== ''
        ? raw.clearUnavailableReason
        : null,
  };
}

function parseSnapshotTile(raw: unknown): CoverageTileSnapshot | null {
  if (!isObj(raw)) return null;
  if (!Number.isInteger(raw.tileRow) || !Number.isInteger(raw.tileCol)) return null;
  const cornersLonLat = parseCorners(raw.cornersLonLat);
  if (cornersLonLat === null) return null;
  if (typeof raw.observedBitmap !== 'string') return null;
  // Decoded here rather than at render time so a malformed bitmap is caught while
  // there is still a well-defined thing to do about it.
  if (decodeObservedBitmap(raw.observedBitmap) === null) return null;
  return {
    tileRow: raw.tileRow as number,
    tileCol: raw.tileCol as number,
    cornersLonLat,
    observedBitmap: raw.observedBitmap,
  };
}

export function parseCoverageSnapshot(body: unknown): CoverageSnapshot | null {
  if (!isObj(body)) return null;
  if (typeof body.sessionId !== 'string' || body.sessionId === '') return null;
  if (!isFiniteNumber(body.revision) || body.revision < 0) return null;
  if (!Array.isArray(body.tiles)) return null;

  const tiles: CoverageTileSnapshot[] = [];
  for (const raw of body.tiles) {
    const tile = parseSnapshotTile(raw);
    // One bad tile fails the snapshot. Unlike a socket update, this response is the
    // authoritative full state, so quietly dropping part of it would leave a hole
    // the operator reads as unflown ground.
    if (tile === null) return null;
    tiles.push(tile);
  }

  return {
    sessionId: body.sessionId,
    revision: body.revision,
    tiles,
    ...parseCoverageStatus(body),
  };
}

export function parseCoverageError(status: number, body: unknown): CoverageError {
  if (isObj(body) && isObj(body.detail)) {
    const detail = body.detail;
    if (typeof detail.code === 'string' && typeof detail.message === 'string') {
      return {
        code: detail.code,
        message: detail.message,
        details: isObj(detail.details) ? detail.details : {},
      };
    }
  }
  return {
    code: 'UNEXPECTED_RESPONSE',
    message: `The backend returned an unexpected ${status} response.`,
    details: {},
  };
}

async function request(
  path: string,
  init: RequestInit,
  { signal, fetchImpl = fetch }: Options,
): Promise<CoverageResult<CoverageSnapshot>> {
  let response: Response;
  try {
    response = await fetchImpl(path, { ...init, signal });
  } catch (error) {
    // An abort is the caller unmounting; it must not be reported as a failure.
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    return {
      ok: false,
      error: { code: 'NETWORK_ERROR', message: 'Could not reach the backend.', details: {} },
    };
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (!response.ok) return { ok: false, error: parseCoverageError(response.status, body) };

  const value = parseCoverageSnapshot(body);
  if (value === null) {
    return {
      ok: false,
      error: {
        code: 'UNEXPECTED_RESPONSE',
        message: 'The backend response did not match the coverage contract.',
        details: {},
      },
    };
  }
  return { ok: true, value };
}

export function fetchCoverage(options: Options = {}): Promise<CoverageResult<CoverageSnapshot>> {
  return request('/api/coverage', { method: 'GET' }, options);
}

/**
 * Clear the accumulated coverage.
 *
 * The response is the new authoritative state, with an empty tile list and a bumped
 * revision, so the caller applies it directly. A rejected clear comes back as 409
 * with COVERAGE_ACTION_NOT_ALLOWED and leaves the history untouched.
 */
export function clearCoverage(options: Options = {}): Promise<CoverageResult<CoverageSnapshot>> {
  return request('/api/coverage/clear', { method: 'POST' }, options);
}

/** Bytes a tile bitmap must decode to. Re-exported so callers need one import. */
export { BITMAP_BYTES };
