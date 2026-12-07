import { describe, expect, it } from 'vitest';
import {
  createStabilityTracker, createWeighingGate, gramsToKgText, parseScaleLine, splitScaleFrames
} from '../scale/scaleParser';

describe('scale frame parsing', () => {
  it.each([
    ['ST,GS,+  25.40kg', 25400, true],
    ['US,GS,+  25.38kg', 25380, false],
    ['ST,NT,-   0.12kg', -120, true],
    ['S S      25.40 kg', 25400, true],
    ['S D      25.10 kg', 25100, false],
    ['    25.40 kg ?', 25400, false],
    ['    25.40 kg', 25400, null],
    ['+025.40 kg', 25400, null],
    ['25,4', 25400, null],
    ['25400 g', 25400, null],
    ['WT:  18.255kg', 18255, null]
  ])('reads %j', (line, grams, stable) => {
    expect(parseScaleLine(line)).toEqual({ grams, stable });
  });

  it.each(['', 'OL', 'ST,OL,+ ----kg', 'ERR 3', '12.5 lb', 'hello'])('ignores %j', (line) => {
    expect(parseScaleLine(line)).toBeNull();
  });

  it('reads reversed "=" frames of XK3190-type indicators', () => {
    expect(parseScaleLine('=04.5200', { reversedEquals: true })).toEqual({ grams: 25400, stable: null });
    expect(parseScaleLine('04.5200-', { reversedEquals: true })).toEqual({ grams: -25400, stable: null });
    const { frames, rest } = splitScaleFrames('=04.5200=04.5200=04.5', { reversedEquals: true });
    expect(frames).toEqual(['04.5200', '04.5200']);
    expect(rest).toBe('04.5');
  });

  it('splits a stream into whole lines and keeps the unfinished tail', () => {
    expect(splitScaleFrames('ST,GS,+  25.40kg\r\nST,GS,+  25.4')).toEqual({ frames: ['ST,GS,+  25.40kg'], rest: 'ST,GS,+  25.4' });
    expect(splitScaleFrames('x'.repeat(300)).rest.length).toBe(64);
  });

  it('formats grams for the weight field', () => {
    expect(gramsToKgText(25400)).toBe('25.40');
    expect(gramsToKgText(25405)).toBe('25.405');
  });
});

describe('settling and the one-roll-one-save gate', () => {
  it('trusts a scale that reports stability', () => {
    const tracker = createStabilityTracker();
    expect(tracker.push({ grams: 25400, stable: false }, 0)).toBeNull();
    expect(tracker.push({ grams: 25400, stable: true }, 100)).toBeNull();
    expect(tracker.push({ grams: 25400, stable: true }, 200)).toEqual({ grams: 25400, at: 200 });
  });

  it('waits for a steady weight when the scale does not say', () => {
    const tracker = createStabilityTracker({ minSamples: 4, minMs: 700 });
    expect(tracker.push({ grams: 20000, stable: null }, 0)).toBeNull();
    expect(tracker.push({ grams: 25390, stable: null }, 200)).toBeNull(); // still moving
    expect(tracker.push({ grams: 25400, stable: null }, 400)).toBeNull();
    expect(tracker.push({ grams: 25402, stable: null }, 700)).toBeNull();
    expect(tracker.push({ grams: 25400, stable: null }, 1000)).toBeNull();
    expect(tracker.push({ grams: 25401, stable: null }, 1200)).toEqual({ grams: 25401, at: 1200 });
  });

  it('offers the next weight only after the scale was emptied', () => {
    const gate = createWeighingGate();
    const settled = { grams: 25400, at: 0 };
    expect(gate.offer(settled, { grams: 25400, stable: true })).toBe(25400);
    gate.markSaved();
    expect(gate.offer(settled, { grams: 25400, stable: true })).toBeNull(); // same roll still on the scale
    expect(gate.offer(null, { grams: 10, stable: true })).toBeNull();        // emptied: re-armed
    expect(gate.offer({ grams: 18250, at: 5 }, { grams: 18250, stable: true })).toBe(18250);
    expect(gate.offer({ grams: 40, at: 6 }, { grams: 40, stable: true })).toBeNull(); // too light for a roll
  });
});
