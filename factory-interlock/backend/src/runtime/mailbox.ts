/**
 * Per-junction serial executor (a minimal actor mailbox).
 *
 * Every message for a junction - telemetry, operator commands, controller ACKs,
 * timer ticks - runs through `run`, strictly one after another. Two HTTP requests
 * that arrive 1ms apart are therefore applied in order, each seeing the result of
 * the previous one. Different junctions do not block each other.
 */
export class Mailbox {
  private tail: Promise<unknown> = Promise.resolve();
  private depth = 0;

  run<T>(task: () => Promise<T>): Promise<T> {
    this.depth++;
    const result = this.tail.then(task);
    // Keep the chain alive even if a task fails.
    this.tail = result.then(
      () => this.depth--,
      () => this.depth--,
    );
    return result;
  }

  get pending(): number {
    return this.depth;
  }
}
