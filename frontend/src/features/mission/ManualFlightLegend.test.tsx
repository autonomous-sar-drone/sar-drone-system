import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ManualFlightLegend } from './ManualFlightLegend';
import { MANUAL_LIMITS, NEUTRAL_AXES, axesFor } from './manualIntent';
import { manualFeedbackCopy } from './manualFeedback';

const base = {
  held: [] as never[],
  axes: NEUTRAL_AXES,
  capturing: true,
  unavailableReason: null,
  feedback: null,
};

const status = () => screen.getByRole('status').textContent;
/** The visible warning, as distinct from the same words in the live region. */
const warning = (view: { container: HTMLElement }) =>
  view.container.querySelector('.manual-legend__warning');

describe('ManualFlightLegend', () => {
  it('states the height limits as above the ground, not above takeoff', () => {
    // The backend enforces AGL (min_agl_m / max_agl_m). With terrain-aware
    // navigation those differ from height above takeoff wherever the ground is
    // not flat, so "above takeoff" would be telling the operator the wrong thing.
    render(<ManualFlightLegend {...base} />);
    const note = screen.getByText(/height is held between/i);
    expect(note.textContent).toMatch(/above the ground/i);
    expect(note.textContent).not.toMatch(/above takeoff/i);
    expect(note.textContent).toContain(String(MANUAL_LIMITS.maxAltitudeM));
  });

  it('shows a latched safety condition with what to do about it', () => {
    const view = render(<ManualFlightLegend {...base} feedback={manualFeedbackCopy('TERRAIN_FLOOR')} />);
    const shown = warning(view);
    expect(shown?.className).toContain('is-blocked');
    expect(shown?.textContent).toMatch(/lowest allowed height/i);
    expect(shown?.textContent).toMatch(/climb/i);
  });

  it('omits the action when there is nothing for the operator to do', () => {
    const view = render(<ManualFlightLegend {...base} feedback={manualFeedbackCopy('RELEASE_REQUIRED')} />);
    const shown = warning(view);
    expect(shown?.className).toContain('is-advisory');
    expect(shown?.textContent).toBe('Let go of the flight keys before moving again.');
  });

  it('announces the condition, not just the key list', () => {
    render(<ManualFlightLegend {...base} feedback={manualFeedbackCopy('TERRAIN_CEILING')} />);
    expect(status()).toMatch(/highest allowed height/i);
  });

  it('lets a dead channel outrank a limit warning', () => {
    // If nothing is reaching the backend, the limit it last reported is no longer
    // the operator's problem; the channel is. Showing both would compete.
    const view = render(
      <ManualFlightLegend
        {...base}
        unavailableReason="Manual input unavailable. The control channel is not connected."
        feedback={manualFeedbackCopy('TERRAIN_FLOOR')}
      />,
    );
    expect(warning(view)).toBeNull();
    expect(status()).toMatch(/not connected/i);
    expect(status()).not.toMatch(/lowest allowed height/i);
  });

  it('lights only the keys actually being captured', () => {
    const { rerender } = render(
      <ManualFlightLegend {...base} held={['W']} axes={axesFor(['W'])} capturing />,
    );
    expect(screen.getByText('W').className).toContain('is-active');

    // Held but not captured: the console has stopped sending, and the legend is
    // how the operator sees that rather than guessing from a motionless aircraft.
    rerender(
      <ManualFlightLegend {...base} held={['W']} axes={axesFor(['W'])} capturing={false} />,
    );
    expect(screen.getByText('W').className).not.toContain('is-active');
  });
});
