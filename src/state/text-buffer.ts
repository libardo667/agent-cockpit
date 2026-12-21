/**
 * Append-only text with a hard retention bound.
 *
 * Agent transcripts are dominated by a few enormous bodies: a `cargo test`
 * log, a 40k-line file read, a runaway reasoning summary. Keeping them whole
 * is what turns a long session into a heap exhaustion. A buffer keeps the
 * head (where the command and its first errors are) and the tail (where the
 * result is), and reports how much it dropped in between so the UI can say so
 * instead of silently lying about the content.
 */

export interface TextBufferLimits {
  /** Characters retained from the start of the value. */
  head: number;
  /** Characters retained from the end of the value. */
  tail: number;
}

export const DEFAULT_LIMITS: TextBufferLimits = { head: 24_000, tail: 24_000 };

export class TextBuffer {
  readonly #limits: TextBufferLimits;
  #head = "";
  #tail: string[] = [];
  #tailLength = 0;
  #dropped = 0;
  #joined: string | null = "";
  #display: string | null = null;

  constructor(limits: TextBufferLimits = DEFAULT_LIMITS, initial = "") {
    this.#limits = {
      head: Math.max(0, limits.head),
      tail: Math.max(0, limits.tail),
    };
    if (initial) this.append(initial);
  }

  /** Characters currently retained. */
  get retainedLength(): number {
    return this.#head.length + this.#tailLength;
  }

  /** Characters dropped from the middle to stay inside the limits. */
  get droppedLength(): number {
    return this.#dropped;
  }

  /** Every character ever appended, including those since dropped. */
  get sourceLength(): number {
    return this.retainedLength + this.#dropped;
  }

  get isTruncated(): boolean {
    return this.#dropped > 0;
  }

  get isEmpty(): boolean {
    return this.retainedLength === 0;
  }

  append(delta: string): boolean {
    if (!delta) return false;
    this.#joined = null;
    this.#display = null;
    const headRoom = this.#limits.head - this.#head.length;
    if (headRoom > 0) {
      this.#head += delta.slice(0, headRoom);
      const overflow = delta.slice(headRoom);
      if (!overflow) return true;
      delta = overflow;
    }
    this.#tail.push(delta);
    this.#tailLength += delta.length;
    this.#trimTail();
    return true;
  }

  /** Replace the whole value; returns true when anything actually changed. */
  replace(value: string): boolean {
    if (value === this.toString() && this.#dropped === 0) return false;
    this.#head = "";
    this.#tail = [];
    this.#tailLength = 0;
    this.#dropped = 0;
    this.#joined = "";
    this.#display = null;
    this.append(value);
    return true;
  }

  /** Drop the retained body, remembering how much was there. */
  evict(): number {
    const reclaimed = this.retainedLength;
    if (!reclaimed) return 0;
    this.#dropped += reclaimed;
    this.#head = "";
    this.#tail = [];
    this.#tailLength = 0;
    this.#joined = "";
    this.#display = null;
    return reclaimed;
  }

  toString(): string {
    if (this.#joined === null) {
      this.#joined = this.#tail.length ? `${this.#head}${this.#tail.join("")}` : this.#head;
    }
    return this.#joined;
  }

  /** The value with an explicit marker where characters were dropped. */
  toDisplayString(): string {
    if (!this.#dropped) return this.toString();
    if (this.#display === null) {
      const marker = `\n… ${formatCount(this.#dropped)} characters elided to bound memory …\n`;
      const tail = this.#tail.join("");
      this.#display = !this.retainedLength
        ? marker.trim()
        : tail
          ? `${this.#head}${marker}${tail}`
          : `${this.#head}${marker}`;
    }
    return this.#display;
  }

  #trimTail(): void {
    while (this.#tailLength > this.#limits.tail) {
      const excess = this.#tailLength - this.#limits.tail;
      const first = this.#tail[0];
      if (first === undefined) break;
      if (first.length <= excess) {
        this.#tail.shift();
        this.#tailLength -= first.length;
        this.#dropped += first.length;
        continue;
      }
      this.#tail[0] = first.slice(excess);
      this.#tailLength -= excess;
      this.#dropped += excess;
    }
  }
}

const formatCount = (value: number): string =>
  value >= 1_000_000
    ? `${(value / 1_000_000).toFixed(1)}M`
    : value >= 1_000
      ? `${Math.round(value / 1_000)}k`
      : String(value);
