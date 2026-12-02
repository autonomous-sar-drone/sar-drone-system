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
  // Serialize state transitions immediately, not on the next React commit. A
  // snapshot, a clear response and a delta can resolve in the same render batch.
  const latest = useRef<CoverageState>(EMPTY_COVERAGE);
  const publish = useCallback((next: CoverageState) => {
    latest.current = next;
    setState(next);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = useCallback(() => {
    // Invalidate the older request now, even before React runs its cleanup.
    ++reloadToken.current;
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
        if (!mounted.current || controller.signal.aborted || token !== reloadToken.current) return;
        if (result.ok) {
          // Even the newest request can finish behind a socket update it started
          // before, so the revision decides, not the arrival order.
          if (snapshotIsNewer(latest.current, result.value)) {
            publish(applySnapshot(result.value));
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
  }, [reloadCount, reconnectGeneration, publish]);

  useEffect(() => {
    if (update === null) return;
    // A first delta is not a full history. Fetch a snapshot taken after the
    // update, rather than installing partial history at a high revision and
    // then rejecting the complete but older initial HTTP response.
    if (latest.current.sessionId === null) {
      reload();
      return;
    }
    // Coalesced or missed socket messages become revision gaps and use the
    // same authoritative snapshot recovery path.
    const action = applyUpdate(latest.current, update);
    if (action.kind === 'apply') publish(action.state);
    else if (action.kind === 'refetch') reload();
  }, [update, reload, publish]);

  const clear = useCallback(async () => {
    setClearing(true);
    setClearError(null);
    const requestedSession = latest.current.sessionId;
    try {
      const result = await clearCoverage();
      if (!mounted.current) return;
      if (result.ok) {
        // The response is the new authoritative state with a bumped revision, so
        // there is nothing to fetch afterwards. It is still checked against what
        // we hold, in case a socket update overtook it.
        if (latest.current.sessionId !== requestedSession &&
            result.value.sessionId !== latest.current.sessionId) return;
        if (snapshotIsNewer(latest.current, result.value)) {
          publish(applySnapshot(result.value));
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
  }, [publish]);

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
