import { describe, expect, it } from 'vitest';
import {
  MANUAL_FEEDBACK_CODES,
  isKnownManualFeedback,
  manualFeedbackCopy,
} from './manualFeedback';

describe('manualFeedbackCopy', () => {
  it('has copy for every code the backend can send', () => {
    // Source of truth: ManualSafetyDecision.code in
    // backend/app/mission/manual_input_safety.py. Listed explicitly rather than
    // derived from the union, so adding a code to the type without copy fails here.
    const backendCodes = [
      'WRONG_AUTHORITY',
      'INPUT_SEQUENCE',
      'INPUT_STALE',
      'INPUT_AXES',
      'VEHICLE_UNAVAILABLE',
      'TERRAIN_UNAVAILABLE',
      'HEADING_UNAVAILABLE',
      'RELEASE_REQUIRED',
      'TERRAIN_FLOOR',
      'TERRAIN_CEILING',
    ];
    expect([...MANUAL_FEEDBACK_CODES].sort()).toEqual([...backendCodes].sort());
    for (const code of backendCodes) {
      expect(isKnownManualFeedback(code), code).toBe(true);
      expect(manualFeedbackCopy(code).message.length, code).toBeGreaterThan(0);
    }
  });

  it('calls the terrain limits blocked, with the way out of each', () => {
    const floor = manualFeedbackCopy('TERRAIN_FLOOR');
    expect(floor.severity).toBe('blocked');
    expect(floor.action).toMatch(/climb/i);
    const ceiling = manualFeedbackCopy('TERRAIN_CEILING');
    expect(ceiling.severity).toBe('blocked');
    expect(ceiling.action).toMatch(/descend/i);
  });

  it('treats a held-key lockout as advisory, because nothing is wrong', () => {
    // The backend accepts this frame (accepted=True) and simply will not move
    // until the keys go neutral, so showing it as a failure would mislead.
    expect(manualFeedbackCopy('RELEASE_REQUIRED').severity).toBe('advisory');
  });

  it('separates channel faults from the aircraft refusing to move', () => {
    for (const code of ['WRONG_AUTHORITY', 'INPUT_SEQUENCE', 'INPUT_STALE', 'INPUT_AXES']) {
      expect(manualFeedbackCopy(code).severity, code).toBe('link');
    }
    for (const code of ['VEHICLE_UNAVAILABLE', 'TERRAIN_UNAVAILABLE', 'HEADING_UNAVAILABLE']) {
      expect(manualFeedbackCopy(code).severity, code).toBe('blocked');
    }
  });

  it('shows an unrecognized code as blocked rather than swallowing it', () => {
    const copy = manualFeedbackCopy('SOME_FUTURE_LIMIT');
    expect(isKnownManualFeedback('SOME_FUTURE_LIMIT')).toBe(false);
    expect(copy.severity).toBe('blocked');
    expect(copy.message.length).toBeGreaterThan(0);
  });

  it('is not fooled by inherited object properties', () => {
    // A code of "constructor" or "toString" must not resolve to something off
    // Object.prototype and be reported as known.
    for (const code of ['constructor', 'toString', '__proto__']) {
      expect(isKnownManualFeedback(code), code).toBe(false);
      expect(manualFeedbackCopy(code).severity, code).toBe('blocked');
    }
  });
});
