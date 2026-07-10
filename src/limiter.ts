export type Limiter = <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * Kleiner Parallelitäts-Begrenzer: höchstens `max` gleichzeitig laufende Aufgaben.
 * Ein frei werdender Slot wird direkt an den nächsten Wartenden übergeben.
 */
export function createLimiter(max: number): Limiter {
  let active = 0;
  const queue: Array<() => void> = [];

  const release = (): void => {
    const next = queue.shift();
    if (next) {
      next(); // Slot wird übernommen, active bleibt unverändert
    } else {
      active--;
    }
  };

  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) {
      await new Promise<void>((resolve) => queue.push(resolve));
    } else {
      active++;
    }
    try {
      return await fn();
    } finally {
      release();
    }
  };
}
