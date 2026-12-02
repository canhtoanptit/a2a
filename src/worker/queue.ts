/** FIFO concurrency limiter where a waiting entry can be withdrawn (task canceled while queued). */
export class Slots {
  private active = new Set<string>();
  private waiting: Array<{ id: string; grant: () => void; reject: (err: Error) => void }> = [];

  constructor(private readonly max: number) {
    if (!Number.isInteger(max) || max < 1) throw new Error('max concurrency must be a positive integer');
  }

  get running(): string[] {
    return [...this.active];
  }

  get queued(): string[] {
    return this.waiting.map((w) => w.id);
  }

  /** Resolves with a release function once `id` may run. Rejects if withdrawn first. */
  acquire(id: string): Promise<() => void> {
    const release = () => {
      if (!this.active.delete(id)) return;
      const next = this.waiting.shift();
      if (next) {
        this.active.add(next.id);
        next.grant();
      }
    };
    if (this.active.size < this.max) {
      this.active.add(id);
      return Promise.resolve(release);
    }
    return new Promise((resolve, reject) => {
      this.waiting.push({ id, grant: () => resolve(release), reject });
    });
  }

  /** Removes `id` from the queue. Returns false if it was not waiting. */
  withdraw(id: string): boolean {
    const idx = this.waiting.findIndex((w) => w.id === id);
    if (idx === -1) return false;
    const [entry] = this.waiting.splice(idx, 1);
    entry.reject(new Error('withdrawn'));
    return true;
  }
}
