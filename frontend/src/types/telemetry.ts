/**
 * Frontend copy of the frozen /ws/events contract.
 * Source of truth: docs "Technical Design and Initial Implementation Plan", section 2.3.
 * If the backend schema changes, change it here in the same PR.
 */

/** Payload of a telemetry_update message. All units are explicit in the field names. */
export interface TelemetryData {
  /** ISO-8601 UTC time the backend produced this sample. */
  timestamp: string;
  latitudeDeg: number;
  longitudeDeg: number;
  /** Meters above the home / takeoff point, not above sea level. */
  relativeAltitudeM: number;
  /** Degrees 0-360. null when the vehicle reports heading as unknown. */
  headingDeg: number | null;
  groundSpeedMps: number;
  /**
   * PHASE 3. Estimated metres above the ground directly beneath the aircraft,
   * computed by the backend from terrain and telemetry.
   *
   * Null when the backend cannot supply it, including on any backend without the
   * coverage slice. The readout then shows unavailable rather than falling back to
   * relativeAltitudeM, which measures from the takeoff point and is a different
   * number wherever the ground is not flat.
   */
  altitudeAglM: number | null;
}

export interface TelemetryUpdateMessage {
  type: 'telemetry_update';
  data: TelemetryData;
}

/** A telemetry sample plus what the browser knows about when it arrived. */
export interface TelemetryReading {
  data: TelemetryData;
  /** Browser clock (ms since epoch) when the message was received. */
  receivedAtMs: number;
  /**
   * receivedAtMs minus the backend timestamp. Measures backend-to-browser delay,
   * not drone-to-browser delay. null if the timestamp could not be parsed.
   */
  latencyMs: number | null;
}
