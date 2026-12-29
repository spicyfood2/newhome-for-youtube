export interface Clock {
  now(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
};

export interface FakeClock extends Clock {
  set(ms: number): void;
  advance(deltaMs: number): void;
}

export function createFakeClock(initialMs: number): FakeClock {
  let current = initialMs;
  return {
    now: () => current,
    set: (ms: number) => {
      current = ms;
    },
    advance: (deltaMs: number) => {
      current += deltaMs;
    },
  };
}

/**
 * Formats a timestamp (ms) into local calendar date key "YYYY-MM-DD".
 */
export function toLocalDateKey(ms: number): string {
  const d = new Date(ms);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
