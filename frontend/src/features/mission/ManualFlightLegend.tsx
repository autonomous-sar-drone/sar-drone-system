import { MANUAL_LIMITS, type FlightKey, type ManualAxes } from './manualIntent';
import type { ManualFeedbackCopy } from './manualFeedback';

/**
 * Compact in-context key legend, shown only while the aircraft is under manual
 * control (PHASE 2).
 *
 * It lights up the keys actually being captured rather than the keys physically
 * held, so the operator can see at a glance when the console has stopped sending,
 * which is the moment a silently dead control channel would otherwise look normal.
 */

interface Row {
  keys: Array<{ cap: string; key: FlightKey }>;
  action: string;
  limit: string;
}

const ROWS: Row[] = [
  {
    keys: [
      { cap: 'W', key: 'W' },
      { cap: 'S', key: 'S' },
    ],
    action: 'Forward / back',
    limit: `${MANUAL_LIMITS.horizontalMps.toFixed(1)} m/s`,
  },
  {
    keys: [
      { cap: 'A', key: 'A' },
      { cap: 'D', key: 'D' },
    ],
    action: 'Left / right',
    limit: `${MANUAL_LIMITS.horizontalMps.toFixed(1)} m/s`,
  },
  {
    keys: [
      { cap: 'Q', key: 'Q' },
      { cap: 'E', key: 'E' },
    ],
    action: 'Yaw left / right',
    limit: `${MANUAL_LIMITS.yawDegPerSec}°/s`,
  },
  {
    keys: [
      { cap: 'Shift', key: 'UP' },
      { cap: 'Ctrl', key: 'DOWN' },
    ],
    action: 'Climb / descend',
    limit: `${MANUAL_LIMITS.verticalMps} m/s`,
  },
];

interface Props {
  held: FlightKey[];
  axes: ManualAxes;
  capturing: boolean;
  /** Null while manual input is working. */
  unavailableReason: string | null;
  /** The backend's latched safety condition, if any. */
  feedback?: ManualFeedbackCopy | null;
}

export function ManualFlightLegend({
  held, capturing, unavailableReason, feedback = null,
}: Props) {
  const active = new Set(capturing ? held : []);
  // A dead channel outranks a limit warning: if nothing is getting through, the
  // limit the backend last reported is no longer the operator's problem.
  const warning = unavailableReason === null && feedback !== null ? feedback : null;
  const warningText = warning === null
    ? null
    : warning.action === null
      ? warning.message
      : `${warning.message} ${warning.action}`;
  const spoken = unavailableReason ?? warningText ?? (capturing ? 'Manual input active.' : '');

  return (
    <div className="manual-legend" aria-label="Manual flight keys">
      <div className="manual-legend__keys">
        {ROWS.map((row) => (
          <div key={row.action} className="manual-legend__row">
            <span className="manual-legend__caps">
              {row.keys.map(({ cap, key }) => (
                <kbd key={cap} className={active.has(key) ? 'is-active' : undefined}>
                  {cap}
                </kbd>
              ))}
            </span>
            <span className="manual-legend__action">{row.action}</span>
            <span className="manual-legend__limit">{row.limit}</span>
          </div>
        ))}
      </div>
      {warning !== null && (
        <p className={`manual-legend__warning is-${warning.severity}`}>{warningText}</p>
      )}
      <p className="manual-legend__note">
        {/* The backend's limits are above the GROUND, not above takeoff: terrain-aware
            navigation means those differ wherever the ground is not flat. */}
        {unavailableReason ??
          `Escape clears input without giving control back. Height is held between ${MANUAL_LIMITS.minAltitudeM} and ${MANUAL_LIMITS.maxAltitudeM} m above the ground.`}
      </p>
      {/* Spoken only when it changes, so a dropped channel or a refused movement is
          announced rather than left for the operator to notice from a motionless
          aircraft. */}
      <p className="sr-only" role="status">
        {spoken}
      </p>
    </div>
  );
}
