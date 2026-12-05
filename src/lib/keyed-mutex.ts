/**
 * Runs jobs for the same key one at a time, in arrival order, within this process (D-015). Used so that a flood on
 * one key (a login email) occupies at most one DB connection instead of filling the pool while waiting on a
 * database lock. Coordination only: the database remains the source of truth across processes.
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  async run<T>(key: string, job: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(job, job);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    try {
      return await result;
    } finally {
      // Last in line: drop the key so the map does not grow with every email ever seen.
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
