import asyncio
import os
from contextlib import asynccontextmanager
from collections.abc import AsyncIterator

from fastapi import FastAPI

from app.core.config import (
    DEFAULT_LANE_SPACING_M,
    DEFAULT_SEARCH_ALTITUDE_M,
    LANDING_ALTITUDE_TOLERANCE_M,
    LANDING_SPEED_TOLERANCE_MPS,
    MAVLINK_ENDPOINT,
    CAMERA_RECEIVER_HOST,
    CAMERA_RECEIVER_PORT,
    CAMERA_STALE_AFTER_S,
    CAMERA_STARTUP_GRACE_S,
    CAMERA_RTL_OUTAGE_S,
    CAMERA_WATCHDOG_POLL_S,
    CAMERA_STREAM_MAX_FPS,
    CAMERA_STREAM_WIDTH_PX,
    CAMERA_STREAM_JPEG_QUALITY,
    VISION_DETECTOR_ENABLED, VISION_YOLO_MODEL, VISION_YOLO_TRACKER,
    VISION_YOLO_CONFIDENCE, VISION_YOLO_IMAGE_SIZE, VISION_YOLO_DEVICE,
    VISION_INFERENCE_MAX_FPS, VISION_OVERLAY_MAX_AGE_S,
    VISION_DETECTOR_STALE_AFTER_S,
    VISION_CANDIDATE_CONFIRMATION_S, VISION_CANDIDATE_GRACE_S,
    VISION_CANDIDATE_MIN_OBSERVATIONS,
    MAX_ROUTE_DISTANCE_M,
    MAX_TELEMETRY_AGE_S,
    MAX_TRANSIT_DISTANCE_M,
    TAKEOFF_ALTITUDE_TOLERANCE_M,
    TAKEOFF_TIMEOUT_S,
    TARGET_ALTITUDE_TOLERANCE_M,
    TARGET_REACHED_TOLERANCE_M,
    SAR_TERRAIN_JSON,
    SAR_COVERAGE_CELL_SIZE_M,
    SAR_TERRAIN_CATALOG,
    SAR_TERRAIN_HOME_DATUM,
    SAR_TERRAIN_WAYPOINT_SPACING_M,
    SAR_TERRAIN_LOOKAHEAD_M,
    SAR_RTL_MIN_HOME_ALTITUDE_M,
    SAR_RTL_MIN_CLEARANCE_M,
    SAR_RTL_TERRAIN_MARGIN_M,
)
from app.runtime.terrain_readiness import TerrainReadiness
from app.domain.models.mission_state import MissionState
from app.domain.models.route import PlanningSettings
from app.mission.mission_service import MissionService
from app.runtime.mission_hub import MissionHub
from app.runtime.telemetry_hub import TelemetryHub
from app.vehicle.mavlink_telemetry import create_mavlink_connection
from app.vehicle.mavlink_vehicle import MavlinkVehicle
from app.vision.camera_receiver import CameraReceiver
from app.vision.vision_runtime import VisionRuntime
from app.vision.camera_safety import CameraSafetyWatchdog
from app.vision.candidate_store import CandidateStore
from app.vision.person_detector import YoloPersonTracker
from app.vision.candidate_publisher import CandidatePublisher, CandidatePublicationWorker
from app.vehicle.pose_history import PoseHistory
from app.vision.camera_geometry import load_camera_geometry
from app.vision.person_localization import PersonLocalizer
from app.vision.camera_footprint import log_live_footprints
from app.coverage.store import CoverageStore
from app.coverage.worker import CoverageWorker
from app.coverage.publication import CoveragePublication


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    telemetry_hub = TelemetryHub()
    mission_hub = MissionHub()
    connection = create_mavlink_connection(MAVLINK_ENDPOINT)
    pose_history = PoseHistory()
    vehicle = MavlinkVehicle(connection=connection, telemetry_hub=telemetry_hub,
                             pose_history=pose_history)
    camera_geometry = load_camera_geometry()

    camera_receiver = CameraReceiver(host=CAMERA_RECEIVER_HOST, port=CAMERA_RECEIVER_PORT)
    person_detector = YoloPersonTracker(
        model_path=VISION_YOLO_MODEL, tracker=VISION_YOLO_TRACKER,
        confidence=VISION_YOLO_CONFIDENCE, image_size=VISION_YOLO_IMAGE_SIZE,
        device=VISION_YOLO_DEVICE,
    ) if VISION_DETECTOR_ENABLED else None
    vision_runtime = VisionRuntime(
        camera_receiver, stale_after_s=CAMERA_STALE_AFTER_S,
        startup_grace_s=CAMERA_STARTUP_GRACE_S, max_stream_fps=CAMERA_STREAM_MAX_FPS,
        stream_width_px=CAMERA_STREAM_WIDTH_PX, stream_jpeg_quality=CAMERA_STREAM_JPEG_QUALITY,
        detector=person_detector, max_inference_fps=VISION_INFERENCE_MAX_FPS,
        overlay_max_age_s=VISION_OVERLAY_MAX_AGE_S,
        detector_stale_after_s=VISION_DETECTOR_STALE_AFTER_S,
    )

    terrain_readiness = TerrainReadiness(
        telemetry_hub, get_home=vehicle.get_home_position,
        get_vehicle_status=vehicle.get_status, request_home=vehicle.request_home_position,
        gps_fix_valid=vehicle.gps_fix_valid,
        can_prepare=lambda: mission_service.state in {
            MissionState.IDLE, MissionState.PLANNING, MissionState.COMPLETED,
        },
        simulator_path=SAR_TERRAIN_JSON, catalog_path=SAR_TERRAIN_CATALOG,
        home_datum=SAR_TERRAIN_HOME_DATUM, max_age_s=MAX_TELEMETRY_AGE_S,
        rtl_limits=(SAR_RTL_MIN_HOME_ALTITUDE_M, SAR_RTL_MIN_CLEARANCE_M, SAR_RTL_TERRAIN_MARGIN_M),
    )
    localizer = PersonLocalizer(
        pose_history, camera_geometry, terrain_readiness.ready_grid,
        debug=os.getenv("SAR_PERSON_LOCALIZATION_DEBUG") == "1",
    )
    candidate_store = CandidateStore(session_id=vision_runtime.session_id)
    candidate_publisher = CandidatePublisher(
        candidate_store, confirmation_s=VISION_CANDIDATE_CONFIRMATION_S,
        grace_s=VISION_CANDIDATE_GRACE_S,
        min_observations=VISION_CANDIDATE_MIN_OBSERVATIONS,
        localizer=localizer,
    )
    candidate_worker = CandidatePublicationWorker(vision_runtime, candidate_publisher)

    mission_service = MissionService(
        telemetry_hub=telemetry_hub,
        mission_hub=mission_hub,
        vehicle=vehicle,
        default_planning_settings=PlanningSettings(
            search_altitude_m=DEFAULT_SEARCH_ALTITUDE_M,
            lane_spacing_m=DEFAULT_LANE_SPACING_M,
        ),
        max_telemetry_age_s=MAX_TELEMETRY_AGE_S,
        max_transit_distance_m=MAX_TRANSIT_DISTANCE_M,
        max_route_distance_m=MAX_ROUTE_DISTANCE_M,
        target_reached_tolerance_m=TARGET_REACHED_TOLERANCE_M,
        target_altitude_tolerance_m=TARGET_ALTITUDE_TOLERANCE_M,
        takeoff_altitude_tolerance_m=TAKEOFF_ALTITUDE_TOLERANCE_M,
        takeoff_timeout_s=TAKEOFF_TIMEOUT_S,
        landing_altitude_tolerance_m=LANDING_ALTITUDE_TOLERANCE_M,
        landing_speed_tolerance_mps=LANDING_SPEED_TOLERANCE_MPS,
        camera_available=vision_runtime.camera_ready,
        candidate_store=candidate_store,
        terrain_readiness=terrain_readiness,
        terrain_step_m=SAR_TERRAIN_WAYPOINT_SPACING_M,
        terrain_lookahead_m=SAR_TERRAIN_LOOKAHEAD_M,
    )
    candidate_publisher.execution_at_capture = mission_service.execution_id_at_capture
    camera_watchdog = CameraSafetyWatchdog(
        vision_runtime, mission_service,
        outage_after_s=CAMERA_RTL_OUTAGE_S,
        poll_period_s=CAMERA_WATCHDOG_POLL_S,
    )

    # share these instances between the HTTP routes, WebSocket, and mission monitor
    app.state.terrain_readiness = terrain_readiness
    app.state.telemetry_hub = telemetry_hub
    app.state.mission_hub = mission_hub
    app.state.mission_service = mission_service
    app.state.vehicle = vehicle
    app.state.camera_receiver = camera_receiver
    app.state.vision_runtime = vision_runtime
    app.state.candidate_store = candidate_store
    app.state.pose_history = pose_history
    app.state.candidate_publisher = candidate_publisher
    app.state.candidate_worker = candidate_worker
    app.state.camera_watchdog = camera_watchdog

    coverage_store = CoverageStore(SAR_COVERAGE_CELL_SIZE_M)
    coverage_worker = CoverageWorker(
        coverage_store, mission_service, camera_receiver, pose_history, camera_geometry,
        terrain_readiness.valid_home, terrain_readiness.ready_grid, vision_runtime.camera_ready,
        debug=os.getenv("SAR_FOOTPRINT_DEBUG") == "1",
    )
    app.state.coverage_store = coverage_store
    app.state.coverage_worker = coverage_worker
    coverage_publication = CoveragePublication(
        coverage_store, mission_service,
        observation_ready=lambda: vision_runtime.camera_ready() and terrain_readiness.ready_grid() is not None,
    )
    app.state.coverage_publication = coverage_publication
    footprint_debug_task = None
    try:
        # one MAVLink reader handles aircraft messages and forwards position samples
        # to TelemetryHub, separate receivers could consume each other's messages
        await vehicle.start()
        terrain_readiness.start()
        camera_receiver.start()
        candidate_worker.start()  # subscribe before first inference can be emitted
        await vision_runtime.start()
        camera_watchdog.start()
        coverage_worker.start()
        coverage_publication.start()
        if os.getenv("SAR_FOOTPRINT_DEBUG") == "1":
            footprint_debug_task = asyncio.create_task(log_live_footprints(
                camera_receiver, pose_history, camera_geometry,
                terrain_readiness.ready_grid, vision_runtime.camera_ready,
            ))
        yield
    finally:
        await coverage_publication.stop()
        await coverage_worker.stop()
        if footprint_debug_task is not None:
            footprint_debug_task.cancel()
            await asyncio.gather(footprint_debug_task, return_exceptions=True)
        # stop the safety observer before stopping mission/vehicle control
        await camera_watchdog.stop()
        await terrain_readiness.stop()
        await mission_service.shutdown()
        await vision_runtime.stop()
        await candidate_worker.stop()
        camera_receiver.stop()
        await vehicle.stop()
