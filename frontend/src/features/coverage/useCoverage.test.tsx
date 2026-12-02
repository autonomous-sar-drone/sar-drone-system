import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoverageUpdateData } from '../../types/coverage';
import { BITMAP_BYTES } from './coverageTiles';
import { observedCellCount } from './coverageState';
import { useCoverage } from './useCoverage';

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

const snapshotBody = (over: Record<string, unknown> = {}) => ({
  sessionId: 'run-1',
  revision: 10,
  tiles: [{ tileRow: 0, tileCol: 0, cornersLonLat: CORNERS, observedBitmap: bitmapOf([1, 2, 3]) }],
  planId: 'plan-1',
  coveragePercent: 12.5,
  accumulating: true,
  canClear: true,
  clearUnavailableReason: null,
  ...over,
});

const update = (over: Partial<CoverageUpdateData> = {}): CoverageUpdateData => ({
  sessionId: 'run-1',
  revision: 11,
  reset: false,
  tileUpdates: [{ tileRow: 0, tileCol: 0, cornersLonLat: CORNERS as never, addedCells: [4] }],
  planId: 'plan-1',
  coveragePercent: 13,
  accumulating: true,
  canClear: true,
  clearUnavailableReason: null,
  ...over,
});

let fetchMock: ReturnType<typeof vi.fn>;

function respondWith(status: number, payload: unknown) {
  fetchMock.mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as unknown as Response);
}

function Harness({
  data, reconnectGeneration = 0,
}: {
  data: CoverageUpdateData | null;
  reconnectGeneration?: number;
}) {
  const coverage = useCoverage(data, { reconnectGeneration });
  return (
    <div>
      <output data-testid="cells">{observedCellCount(coverage.state)}</output>
      <output data-testid="tiles">{coverage.state.tiles.size}</output>
      <output data-testid="revision">{coverage.state.revision}</output>
      <output data-testid="percent">{coverage.state.coveragePercent ?? 'none'}</output>
      <output data-testid="can-clear">{String(coverage.canClear)}</output>
      <output data-testid="reason">{coverage.clearUnavailableReason ?? ''}</output>
      <output data-testid="clear-error">{coverage.clearError?.message ?? ''}</output>
      <button type="button" onClick={() => void coverage.clear()}>Clear</button>
    </div>
  );
}

const cells = () => Number(screen.getByTestId('cells').textContent);
const tiles = () => Number(screen.getByTestId('tiles').textContent);
const revision = () => Number(screen.getByTestId('revision').textContent);
const canClear = () => screen.getByTestId('can-clear').textContent === 'true';
const reason = () => screen.getByTestId('reason').textContent;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  respondWith(200, snapshotBody());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('loading', () => {
  it('fetches the authoritative whole on mount', async () => {
    render(<Harness data={null} />);
    await waitFor(() => expect(cells()).toBe(3));
    expect(fetchMock).toHaveBeenCalledWith('/api/coverage', expect.objectContaining({ method: 'GET' }));
  });

  it('refetches on every socket reconnect', async () => {
    // Anything observed while disconnected produced updates nobody received.
    const view = render(<Harness data={null} reconnectGeneration={0} />);
    await waitFor(() => expect(cells()).toBe(3));

    respondWith(200, snapshotBody({ revision: 20, tiles: [
      { tileRow: 0, tileCol: 0, cornersLonLat: CORNERS, observedBitmap: bitmapOf([1, 2, 3, 4, 5]) },
    ] }));
    view.rerender(<Harness data={null} reconnectGeneration={1} />);
    await waitFor(() => expect(cells()).toBe(5));
  });
});

describe('applying socket updates', () => {
  it('merges a delta into the loaded state', async () => {
    const view = render(<Harness data={null} />);
    await waitFor(() => expect(cells()).toBe(3));

    view.rerender(<Harness data={update()} />);
    await waitFor(() => expect(cells()).toBe(4));
    expect(revision()).toBe(11);
  });

  it('refetches on a revision gap instead of leaving a hole', async () => {
    const view = render(<Harness data={null} />);
    await waitFor(() => expect(cells()).toBe(3));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    respondWith(200, snapshotBody({ revision: 40, tiles: [
      { tileRow: 0, tileCol: 0, cornersLonLat: CORNERS, observedBitmap: bitmapOf([1, 2, 3, 4, 5, 6]) },
    ] }));
    view.rerender(<Harness data={update({ revision: 30 })} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(cells()).toBe(6));
  });

  it('refetches when the backend restarts under a new session', async () => {
    const view = render(<Harness data={null} />);
    await waitFor(() => expect(cells()).toBe(3));

    respondWith(200, snapshotBody({ sessionId: 'run-2', revision: 0, tiles: [] }));
    view.rerender(<Harness data={update({ sessionId: 'run-2', revision: 1 })} />);
    await waitFor(() => expect(tiles()).toBe(0));
  });

  it('keeps history when an update carries no tiles', async () => {
    const view = render(<Harness data={null} />);
    await waitFor(() => expect(cells()).toBe(3));

    view.rerender(<Harness data={update({ tileUpdates: [], accumulating: false })} />);
    await waitFor(() => expect(revision()).toBe(11));
    expect(cells()).toBe(3);
  });

  it('drops every tile on a reset', async () => {
    const view = render(<Harness data={null} />);
    await waitFor(() => expect(cells()).toBe(3));

    view.rerender(<Harness data={update({ reset: true, tileUpdates: [] })} />);
    await waitFor(() => expect(tiles()).toBe(0));
  });
});

describe('a delayed snapshot', () => {
  it('does not treat the first delta as complete history when the initial GET is slow', async () => {
    let release: (value: unknown) => void = () => {};
    const pending = new Promise((resolve) => { release = resolve; });
    fetchMock.mockReturnValueOnce(pending.then(() => ({
      ok: true, status: 200,
      json: async () => snapshotBody({ revision: 10 }),
    }) as unknown as Response));
    respondWith(200, snapshotBody({ revision: 11, tiles: [
      { tileRow: 0, tileCol: 0, cornersLonLat: CORNERS, observedBitmap: bitmapOf([1, 2, 3, 4]) },
    ] }));

    const view = render(<Harness data={null} />);
    view.rerender(<Harness data={update()} />);
    await waitFor(() => expect(revision()).toBe(11));
    expect(cells()).toBe(4);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => { release(null); await pending; });
    expect(revision()).toBe(11);
    expect(cells()).toBe(4);
  });

  it('keeps newer complete state when a reconnect snapshot arrives late', async () => {
    const view = render(<Harness data={null} />);
    await waitFor(() => expect(cells()).toBe(3));
    let release: (value: unknown) => void = () => {};
    const pending = new Promise((resolve) => { release = resolve; });
    fetchMock.mockReturnValueOnce(pending.then(() => ({
      ok: true, status: 200, json: async () => snapshotBody(),
    }) as unknown as Response));
    view.rerender(<Harness data={null} reconnectGeneration={1} />);
    view.rerender(<Harness data={update()} reconnectGeneration={1} />);
    await waitFor(() => expect(revision()).toBe(11));
    await act(async () => { release(null); await pending; });
    expect(revision()).toBe(11);
    expect(cells()).toBe(4);
  });
});

describe('clearing', () => {
  it('applies the response as the new state without a second fetch', async () => {
    render(<Harness data={null} />);
    await waitFor(() => expect(cells()).toBe(3));

    respondWith(200, snapshotBody({ revision: 11, tiles: [], canClear: false }));
    await act(async () => screen.getByRole('button', { name: 'Clear' }).click());

    await waitFor(() => expect(tiles()).toBe(0));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/coverage/clear',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('ignores a delayed clear response from a retired backend session', async () => {
    const view = render(<Harness data={null} />);
    await waitFor(() => expect(cells()).toBe(3));
    let release: (value: unknown) => void = () => {};
    const pending = new Promise((resolve) => { release = resolve; });
    fetchMock.mockReturnValueOnce(pending.then(() => ({
      ok: true, status: 200, json: async () => snapshotBody({ revision: 11, tiles: [] }),
    }) as unknown as Response));
    act(() => screen.getByRole('button', { name: 'Clear' }).click());
    respondWith(200, snapshotBody({ sessionId: 'run-2', revision: 1 }));
    view.rerender(<Harness data={update({ sessionId: 'run-2', revision: 1 })} />);
    await waitFor(() => expect(revision()).toBe(1));
    await act(async () => { release(null); await pending; });
    expect(revision()).toBe(1);
    expect(cells()).toBe(3);
  });

  it('leaves the history intact when the backend refuses', async () => {
    render(<Harness data={null} />);
    await waitFor(() => expect(cells()).toBe(3));

    respondWith(409, {
      detail: {
        code: 'COVERAGE_ACTION_NOT_ALLOWED',
        message: 'Stop or pause the search before clearing coverage.',
        details: {},
      },
    });
    await act(async () => screen.getByRole('button', { name: 'Clear' }).click());

    expect(cells()).toBe(3);
    await waitFor(() =>
      expect(screen.getByTestId('clear-error').textContent).toMatch(/stop or pause/i),
    );
  });

  it('is unavailable with the backend reason when the backend says so', async () => {
    respondWith(200, snapshotBody({
      canClear: false,
      clearUnavailableReason: 'Stop or pause the search before clearing coverage.',
    }));
    render(<Harness data={null} />);
    await waitFor(() => expect(cells()).toBe(3));
    expect(canClear()).toBe(false);
    expect(reason()).toMatch(/stop or pause/i);
  });

  it('is unavailable when there is nothing to clear, whatever the backend said', async () => {
    // Belt and braces for the moment between a successful clear and the next
    // payload, where canClear may still be true but there is nothing left.
    respondWith(200, snapshotBody({ tiles: [], canClear: true }));
    render(<Harness data={null} />);
    await waitFor(() => expect(tiles()).toBe(0));
    expect(canClear()).toBe(false);
    expect(reason()).toBe('There is no coverage to clear.');
  });

  it('is available when the backend allows it and there is history', async () => {
    render(<Harness data={null} />);
    await waitFor(() => expect(cells()).toBe(3));
    expect(canClear()).toBe(true);
    expect(reason()).toBe('');
  });
});
