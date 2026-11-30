/** Every message type /ws/events can deliver that this build understands. */
import type { CoverageUpdateMessage, TerrainStatusMessage } from './coverage';
import type { DetectionUpdateMessage } from './detections';
import type { MissionUpdateMessage } from './mission';
import type { TelemetryUpdateMessage } from './telemetry';
import type { VisionStatusMessage } from './vision';

/** parseEvent reports anything else as unknown_type rather than failing. */
export type EventMessage =
  | TelemetryUpdateMessage
  | MissionUpdateMessage
  | VisionStatusMessage
  | DetectionUpdateMessage
  | CoverageUpdateMessage
  | TerrainStatusMessage;
