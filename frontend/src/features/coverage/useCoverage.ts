import { useCallback, useEffect, useRef, useState } from 'react';
import { clearCoverage, fetchCoverage } from '../../api/coverageClient';
import type { CoverageError, CoverageUpdateData } from '../../types/coverage';
import {
  EMPTY_COVERAGE,
  applySnapshot,
  applyUpdate,
  isEmpty,
  observedCellCount,
  snapshotIsNewer,
  type CoverageState,
} from './coverageState';

export interface Coverage {
  state: CoverageState;
  loading: boolean;
  error: CoverageError | null;
  /** True while a clear is in flight, so the control can show it is working. */
  clearing: boolean;
  clearError: CoverageError | null;
  /** Backend-owned availability, with the frontend's only addition: an empty history. */
  canClear: boolean;
  clearUnavailableReason: string | null;
  clear: () => Promise<void>;
  dismissClearError: () => void;
}

interface Options {
  /** Increments on every socket reconnect, which forces one reconcile. */
  reconnectGeneration?: number;
}

const NOTHING_TO_CLEAR = 'There is no coverage to clear.';

/**
 * Holds the coverage collection.
 *
 * Deltas arrive on the socket, the authoritative whole comes from HTTP, and four
 * things force a refetch: first mount, a socket reconnect, a revision gap, and a
 * session change. That is the same shape as the detection collection, for the same
 * reason: the socket streams changes, never the whole.
 */
export function useCoverage(
  update: CoverageUpdateData | null,
  { reconnectGeneration = 0 }: Options = {},
): Coverage {
  const [state, setState] = useState<CoverageState>(EMPTY_COVERAGE);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<CoverageError | null>(null);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<CoverageError | null>(null);
  const [reloadCount, setReloadCount] = useState(0);

  const mounted = useRef(true);
  const reloadToken = useRef(0);
  /**
   * The committed state, for the async callbacks: a fetch or a clear resolves long
   * after the render that started it, and the state its closure captured may be
   * several updates out of date by then.
   *
   * Kept in an effect rather than assigned during render. Writing a ref while
   * rendering is the thing that makes a component miss an update, and here it would
   * also let a double-invoked render publish state that was never committed.
   */
  const latest = useRef<CoverageState>(EMPTY_COVERAGE);
  useEffect(() => {
    latest.current = state;
  }, [state]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = useCallback(() => {
    setLoading(true);
    setReloadCount((n) => n + 1);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    // Only the newest load may write, so a slow earlier response cannot land on
    // top of fresher state.
    const token = ++reloadToken.current;

    fetchCoverage({ signal: controller.signal })
      .then((result) => {
        if (!mounted.current || token !== reloadToken.current) return;
        if (result.ok) {
          // Even the newest request can finish behind a socket update it started
          // before, so the revision decides, not the arrival order.
          if (snapshotIsNewer(latest.current, result.value)) {
            setState(applySnapshot(result.value));
          }
          setError(null);
        } else {
          setError(result.error);
        }
        setLoading(false);
      })
      .catch(() => {
        // Aborted on unmount or superseded by a newer reload; nothing to report.
      });

    return () => controller.abort();
  }, [reloadCount, reconnectGeneration]);

  useEffect(() => {
    if (update === null) return;
    // Folded against the last committed state. If React ever coalesced two socket
    // messages into one render, the earlier delta would be missed, and that shows
    // up as a revision gap on the next update, which refetches the whole. So the
    // worst case is one extra GET, never a hole in the overlay.
    const action = applyUpdate(latest.current, update);
    if (action.kind === 'apply') setState(action.state);
    else if (action.kind === 'refetch') reload();
  }, [update, reload]);

  const clear = useCallback(async () => {
    setClearing(true);
    setClearError(null);
    try {
      const result = await clearCoverage();
      if (!mounted.current) return;
      if (result.ok) {
        // The response is the new authoritative state with a bumped revision, so
        // there is nothing to fetch afterwards. It is still checked against what
        // we hold, in case a socket update overtook it.
        if (snapshotIsNewer(latest.current, result.value)) {
          setState(applySnapshot(result.value));
        }
      } else {
        // A rejected clear leaves the history exactly as it was.
        setClearError(result.error);
      }
    } catch {
      // Aborted; nothing to update.
    } finally {
      if (mounted.current) setClearing(false);
    }
  }, []);

  // The backend owns this. The one thing added here is the empty case, which the
  // backend also reports, so the two agree and this is belt and braces for the
  // moment between a successful clear and the next payload.
  const empty = isEmpty(state);
  const canClear = state.canClear && !empty;
  const clearUnavailableReason = canClear
    ? null
    : empty
      ? NOTHING_TO_CLEAR
      : (state.clearUnavailableReason ?? NOTHING_TO_CLEAR);

  return {
    state,
    loading,
    error,
    clearing,
    clearError,
    canClear,
    clearUnavailableReason,
    clear,
    dismissClearError: useCallback(() => setClearError(null), []),
  };
}

/** Exported for the panel, which shows the count when there is nothing to clear. */
export { observedCellCount };
