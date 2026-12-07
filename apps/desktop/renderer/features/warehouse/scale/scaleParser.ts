// Weight frames from serial scales. Scales differ, but almost all send a line of
// ASCII text with a number, a unit and sometimes a stability flag:
//   CAS-style       "ST,GS,+  25.40kg"   (ST stable, US unstable, OL overload)
//   Mettler SICS    "S S      25.40 kg"  (S S stable, S D dynamic)
//   Ohaus           "    25.40 kg ?"     (? = not stable)
//   plain           "+025.40 kg", "25.40", "25400 g"
//   reversed "="    "=04.5200"           (XK3190-type indicators: digits sent backwards)

export interface ScaleReading {
  grams: number;          // integer grams, may be negative (tare) or zero
  stable: boolean | null; // null when the scale does not say
}

export interface ScaleFormatOptions {
  /** XK3190-type indicators send "=" frames with the digits reversed. */
  reversedEquals?: boolean;
}

const NUMBER = /([+-]?)\s*(\d+(?:[.,]\d+)?)\s*(kg|g|lb|oz)?/i;

/** One text frame → reading, or null when the frame carries no usable weight. */
export function parseScaleLine(raw: string, options: ScaleFormatOptions = {}): ScaleReading | null {
  let line = String(raw || '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim();
  if (!line) return null;

  if (options.reversedEquals) {
    line = line.replace(/^=/, '').trim();
    if (!/^[0-9.\-+ ]+$/.test(line)) return null;
    line = line.split('').reverse().join('').trim();
    // Reversed frames put the sign last ("04.5200-" → "-0025.40").
    const signMatch = line.match(/^([+-]?)(.*)$/);
    line = `${signMatch?.[1] || ''}${(signMatch?.[2] || '').replace(/[+-]/g, '')}`;
  }

  const upper = line.toUpperCase();
  if (/\bOL\b|OVERLOAD|\bERR/.test(upper)) return null;

  let stable: boolean | null = null;
  if (/^ST\b|,ST\b/.test(upper) || /^S\s+S\b/.test(upper)) stable = true;
  if (/^US\b|,US\b|^MO\b/.test(upper) || /^S\s+D\b/.test(upper) || /\?\s*$/.test(upper)) stable = false;

  // Drop the "S S" / "S D" SICS prefix so its letters are not read as units.
  const body = line.replace(/^S\s+[SD]\b/i, ' ');
  const match = body.match(NUMBER);
  if (!match) return null;
  const unit = (match[3] || 'kg').toLowerCase();
  if (unit !== 'kg' && unit !== 'g') return null; // pounds/ounces are not used here
  const value = Number(match[2].replace(',', '.'));
  if (!Number.isFinite(value)) return null;
  const grams = Math.round((unit === 'g' ? value : value * 1000) * (match[1] === '-' ? -1 : 1));
  if (Math.abs(grams) > 2_000_000) return null;
  return { grams, stable };
}

/**
 * Splits a growing serial text buffer into complete frames. Returns the frames and
 * the unfinished tail to keep for the next chunk.
 */
export function splitScaleFrames(buffer: string, options: ScaleFormatOptions = {}): { frames: string[]; rest: string } {
  const separator = options.reversedEquals ? /[\r\n=]/ : /[\r\n]/;
  const parts = buffer.split(separator);
  const rest = parts.pop() ?? '';
  // Guard against a scale that never sends a line end.
  const tail = rest.length > 256 ? rest.slice(-64) : rest;
  return { frames: parts.map((part) => part.trim()).filter(Boolean), rest: tail };
}

export interface SettledWeight { grams: number; at: number }

/**
 * Decides when a weight has settled. A scale that reports stability is trusted;
 * otherwise the weight must stay within ±tolerance for minSamples over minMs.
 */
export function createStabilityTracker({ toleranceGrams = 5, minSamples = 4, minMs = 700 } = {}) {
  let window: { grams: number; at: number }[] = [];
  return {
    push(reading: ScaleReading, at: number): SettledWeight | null {
      if (reading.stable === false) { window = []; return null; }
      window.push({ grams: reading.grams, at });
      window = window.filter((item) => at - item.at <= 3000);
      const recent = window.filter((item) => Math.abs(item.grams - reading.grams) <= toleranceGrams);
      // Only readings that are close to the newest one count; anything else resets the run.
      if (recent.length !== window.length) window = recent;
      if (reading.stable === true && window.length >= 2) return { grams: reading.grams, at };
      if (window.length >= minSamples && at - window[0].at >= minMs) return { grams: reading.grams, at };
      return null;
    },
    reset() { window = []; }
  };
}

/**
 * Prevents saving the same roll twice: after a save the next weight is offered only
 * once the scale has been emptied (reading at or below emptyGrams).
 */
export function createWeighingGate({ emptyGrams = 50, minRollGrams = 100 } = {}) {
  let armed = true;
  return {
    /** Returns grams to put in the weight field, or null to leave it. */
    offer(settled: SettledWeight | null, latest: ScaleReading | null): number | null {
      if (latest && latest.grams <= emptyGrams) armed = true;
      if (!armed || !settled || settled.grams < minRollGrams) return null;
      return settled.grams;
    },
    markSaved() { armed = false; },
    isArmed() { return armed; }
  };
}

/** 25400 → "25.40", 25405 → "25.405" (what the weight field and the server accept). */
export function gramsToKgText(grams: number): string {
  return (grams / 1000).toFixed(Math.abs(grams) % 10 === 0 ? 2 : 3);
}
