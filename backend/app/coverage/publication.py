"""Revisioned coverage publication. All state changes run on the application loop."""
import asyncio
import base64

from app.coverage.store import CoverageStore, TILE_BYTES, TileKey
from app.domain.models.mission_state import MissionState


class CoverageActionNotAllowed(Exception):
    pass


class CoveragePublication:
    def __init__(self, store: CoverageStore, mission, *, observation_ready=lambda: True):
        self.store = store
        self.mission = mission
        self.observation_ready = observation_ready
        self.revision = 0
        self._published_tiles: dict[TileKey, int] = {}
        self._metadata = self._current_metadata()
        self._changed = asyncio.Event()
        self._latest = None
        self._task = None

    def _clear_reason(self):
        if not self.store.tiles:
            return 'There is no coverage to clear.'
        state = self.mission.state
        if state == MissionState.RUNNING:
            return 'Stop or pause the search before clearing coverage.'
        if state in (MissionState.PREFLIGHT_CHECK, MissionState.RETURNING_HOME):
            return 'Not available while the aircraft is taking off or returning home.'
        return None

    def _current_metadata(self):
        store = self.store
        proposed = self.mission.proposed_plan
        plan = store.plan if proposed and store.plan and proposed.plan_id == store.plan.plan_id else None
        reason = self._clear_reason()
        return {
            'sessionId': store.session_id,
            'planId': plan.plan_id if plan else None,
            'coveragePercent': store.coverage_percent if plan else None,
            'accumulating': bool(plan and store.accumulating and self.mission.coverage_window()
                                 and self.observation_ready()),
            'canClear': reason is None,
            'clearUnavailableReason': reason,
        }

    def _tile(self, key):
        return {
            'tileRow': key[0], 'tileCol': key[1],
            'cornersLonLat': [list(pair) for pair in self.store.frame.corners(key)],
        }

    @staticmethod
    def _indices(mask):
        indices = []
        while mask:
            bit = mask & -mask
            indices.append(bit.bit_length() - 1)
            mask ^= bit
        return indices

    def publish(self, *, reset=False):
        metadata = self._current_metadata()
        tiles = self.store.tiles
        if not reset and metadata == self._metadata and tiles == self._published_tiles:
            return
        updates = []
        if not reset:
            for key, mask in sorted(tiles.items()):
                added = mask & ~self._published_tiles.get(key, 0)
                if added:
                    updates.append({**self._tile(key), 'addedCells': self._indices(added)})
        self.revision += 1
        self._metadata = metadata
        self._published_tiles = dict(tiles)
        self._latest = {'type': 'coverage_update', 'data': {
            **metadata, 'revision': self.revision, 'reset': reset, 'tileUpdates': updates,
        }}
        changed, self._changed = self._changed, asyncio.Event()
        changed.set()

    def snapshot(self):
        # Flush unpublished changes so the REST bitmap and revision describe the same state.
        self.publish()
        return {**self._metadata, 'revision': self.revision, 'tiles': [
            {**self._tile(key), 'observedBitmap': base64.b64encode(
                mask.to_bytes(TILE_BYTES, 'little')).decode('ascii')}
            for key, mask in sorted(self._published_tiles.items())
        ]}

    def clear(self):
        # No await between authorization, invalidating in-flight work and publishing reset.
        reason = self._clear_reason()
        if reason is not None:
            raise CoverageActionNotAllowed(reason)
        self.store.clear()
        self.publish(reset=True)
        return self.snapshot()

    async def wait_for_update(self, revision):
        # Latest-only delivery: a slow client detects a gap and fetches a full snapshot.
        # Unlike consuming a queue, cancelling this wait cannot discard an update.
        while self.revision <= revision:
            await self._changed.wait()
        return self._latest

    async def _run(self):
        while True:
            self.publish()
            await asyncio.sleep(.5)

    def start(self):
        self._task = asyncio.create_task(self._run())

    async def stop(self):
        if self._task is not None:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
            self._task = None
