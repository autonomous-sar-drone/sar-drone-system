"""Sample actual camera frames without blocking mission control or inference."""
import asyncio
import logging
import time
from collections import Counter

from app.coverage.store import CoverageStore, build_plan, observed_cells
from app.vision.camera_footprint import capture_pose, project_frame

LOG = logging.getLogger('uvicorn.error')


def _project_cells(frame, pose, geometry, grid, coverage_frame, plan, history):
    footprint, reason = project_frame(frame, grid, pose, geometry)
    if footprint is None:
        return {}, reason
    return observed_cells(coverage_frame, plan, history, footprint), None


class CoverageWorker:
    def __init__(self, store: CoverageStore, mission, receiver, history, geometry,
                 valid_home, ready_grid, camera_ready, *, debug=False):
        self.store = store
        self.mission = mission
        self.receiver = receiver
        self.history = history
        self.geometry = geometry
        self.valid_home = valid_home
        self.ready_grid = ready_grid
        self.camera_ready = camera_ready
        self.debug = debug
        self._plan_lock = asyncio.Lock()
        self._selected = None
        self._pending = None
        self._last_frame = None
        self._task = None
        self._last_report = 0.
        self._rejected = Counter()
        self._accepted = 0
        self._last_rejection = None

    def _reject(self, reason):
        self.store.accumulating = False
        category = reason.split('=')[0]
        self._rejected[category] += 1
        if self.debug and self._last_rejection != category:
            LOG.info('Coverage observation rejected: %s', reason)
        self._last_rejection = category

    async def prepare_plan(self):
        # REST readers and the observation worker share a single plan preparation.
        async with self._plan_lock:
            store = self.store
            if store.frame is None:
                home = self.valid_home()
                if home is not None:
                    store.anchor(home.latitude_deg, home.longitude_deg)
            while True:
                plan = self.mission.proposed_plan
                if plan is not self._selected:
                    store.select(None)
                    self._pending = None
                    self._selected = None
                if store.frame is None:
                    return None
                if plan is not None and store.plan is None:
                    prepared = await asyncio.to_thread(build_plan, store.frame, plan)
                    if self.mission.proposed_plan is not plan:
                        continue
                    store.select(prepared)
                    self._selected = plan
                return plan

    async def tick(self):
        store = self.store
        plan = await self.prepare_plan()
        if plan is None or self.mission.proposed_plan is not plan:
            store.accumulating = False
            return
        window = self.mission.coverage_window()
        grid = self.ready_grid()
        if (window is None or store.plan is None or window[1] != store.plan.plan_id or
                grid is None or not self.camera_ready()):
            self._pending = None
            store.accumulating = False
            if window is not None:
                self._reject('terrain_unavailable' if grid is None else 'camera_or_plan_unavailable')
            return
        frame = self.receiver.latest()
        previous, self._pending = self._pending, None
        generation = store.generation
        if frame is not None:
            key = (frame.source_id, frame.frame_id, frame.capture_unix_ms)
            if key != self._last_frame and frame.capture_unix_ms >= window[2]:
                # Delay one sampling interval so nearby position telemetry can arrive.
                self._pending = (frame, window, generation, grid)
                self._last_frame = key
        if previous is None:
            store.accumulating = False
            return
        old, captured_window, captured_generation, captured_grid = previous
        if (captured_window != window or captured_generation != generation or captured_grid is not grid):
            self._reject('search_interval_changed')
            return
        pose, reason = capture_pose(old, self.history, self.geometry, grid,
                                    now_unix_ms=time.time_ns() // 1_000_000)
        if pose is None:
            self._reject(reason or 'pose_invalid')
            return
        updates, reason = await asyncio.to_thread(
            _project_cells, old, pose, self.geometry, grid, store.frame, store.plan, dict(store.tiles),
        )
        # The thread owns only immutable inputs. A completed calculation must not
        # add observations after a pause, rejoin, new plan, clear or terrain loss.
        if (self.mission.coverage_window() != window or self.mission.proposed_plan is not plan or
                store.generation != generation or self.ready_grid() is not grid or
                not self.camera_ready() or time.time_ns() // 1_000_000 - old.capture_unix_ms > 1000):
            self._reject('observation_expired_or_context_changed')
            return
        if reason is not None:
            self._reject(reason)
            return
        store.merge(updates, generation)
        store.accumulating = True
        self._accepted += 1
        self._last_rejection = None

    def _report(self):
        if not self.debug or time.monotonic() - self._last_report < 2:
            return
        self._last_report = time.monotonic()
        store = self.store
        LOG.info('Coverage plan=%s percent=%s cells=%s accumulating=%s accepted=%s rejected=%s',
                 store.plan.plan_id if store.plan else None, store.coverage_percent,
                 store.observed_count, store.accumulating, self._accepted, dict(self._rejected))

    async def _run(self):
        while True:
            start = time.monotonic()
            try:
                await self.tick()
            except Exception:
                self._pending = None
                self.store.accumulating = False
                LOG.exception('Coverage calculation failed; retaining existing coverage')
            self._report()
            await asyncio.sleep(max(.01, .2 - (time.monotonic() - start)))

    def start(self):
        self._task = asyncio.create_task(self._run())

    async def stop(self):
        if self._task is not None:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
            self._task = None
        self.store.accumulating = False
