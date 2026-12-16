// Debounce helper for auto-push after editing: every edit resets the
// timer, the callback fires once after `delayMs` of quiet.
export class Debouncer {
  private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(
    private delayMs: number,
    private fn: () => void,
  ) {}
  setDelay(ms: number): void {
    this.delayMs = ms;
  }
  schedule(): void {
    this.cancel();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.fn();
    }, this.delayMs);
  }
  cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
  get pending(): boolean {
    return this.timer !== null;
  }
}
