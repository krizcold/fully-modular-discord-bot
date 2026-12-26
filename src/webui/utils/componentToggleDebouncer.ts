/**
 * Component Toggle Debouncer
 *
 * Per-key trailing-edge debounce for component toggles.
 * Rapid toggles on the same component collapse into a single execution
 * of the final state after a silence period.
 *
 * Example: off→on→off→on→off in quick succession → single "off" after 1.5s
 * One key's actions run one at a time, in the order they fired.
 */

interface PendingToggle {
  timer: ReturnType<typeof setTimeout>;
  /** Ends the wait of the caller whose switch a later one replaced. */
  replaced: () => void;
  finalEnabled: boolean;
}

export class ComponentToggleDebouncer {
  private pending: Map<string, PendingToggle> = new Map();
  private running: Map<string, Promise<void>> = new Map();
  private delayMs: number;

  constructor(delayMs: number = 1500) {
    this.delayMs = delayMs;
  }

  /**
   * Schedule a toggle. If one is already pending for this key,
   * cancel it and reschedule with the new state.
   * The action callback fires once after the debounce settles.
   * Answers what the action answered; undefined when it threw, or when a later toggle of the key replaced this one.
   */
  debounce<T>(
    key: string,
    enabled: boolean,
    action: (enabled: boolean) => Promise<T>
  ): Promise<T | undefined> {
    const existing = this.pending.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      existing.replaced();
    }

    let answer!: (value: T | undefined) => void;
    const answered = new Promise<T | undefined>(resolve => { answer = resolve; });
    const timer = setTimeout(() => {
      this.pending.delete(key);
      const run = (this.running.get(key) || Promise.resolve()).then(async () => {
        try {
          answer(await action(enabled));
        } catch (err) {
          console.error(`[ToggleDebouncer] Action failed for ${key}:`, err);
          answer(undefined);
        }
      });
      this.running.set(key, run);
      void run.then(() => {
        if (this.running.get(key) === run) this.running.delete(key);
      });
    }, this.delayMs);

    this.pending.set(key, { timer, replaced: () => answer(undefined), finalEnabled: enabled });
    return answered;
  }

  /**
   * Cancel all pending toggles (for shutdown).
   */
  cancelAll(): void {
    for (const { timer, replaced } of this.pending.values()) {
      clearTimeout(timer);
      replaced();
    }
    this.pending.clear();
  }
}
