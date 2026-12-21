import { describe, expect, it } from "vitest";

import { TextBuffer } from "../src/state/text-buffer.js";

const limits = { head: 40, tail: 20 };

describe("TextBuffer", () => {
  it("never retains more than its head and tail budget, whatever the append pattern", () => {
    for (const chunk of [1, 3, 7, 64, 999]) {
      const buffer = new TextBuffer(limits);
      let written = 0;
      for (let index = 0; index < 200; index += 1) {
        const value = String(index % 10).repeat(chunk);
        buffer.append(value);
        written += value.length;
        expect(buffer.retainedLength).toBeLessThanOrEqual(limits.head + limits.tail);
        expect(buffer.sourceLength).toBe(written);
      }
    }
  });

  it("keeps the true head and the true tail of the source", () => {
    const source = Array.from({ length: 500 }, (_, index) => `line-${index}`).join("\n");
    const buffer = new TextBuffer(limits);
    for (const character of source) buffer.append(character);
    const value = buffer.toString();
    expect(source.startsWith(value.slice(0, limits.head))).toBe(true);
    expect(source.endsWith(value.slice(-limits.tail))).toBe(true);
    expect(buffer.droppedLength).toBe(source.length - value.length);
  });

  it("says out loud how much it elided rather than silently truncating", () => {
    const buffer = new TextBuffer(limits);
    buffer.append("A".repeat(500));
    expect(buffer.isTruncated).toBe(true);
    expect(buffer.toDisplayString()).toMatch(/characters elided to bound memory/u);
    expect(buffer.toDisplayString()).not.toBe(buffer.toString());
  });

  it("leaves short values completely untouched", () => {
    const buffer = new TextBuffer(limits);
    buffer.append("hello\nworld");
    expect(buffer.toString()).toBe("hello\nworld");
    expect(buffer.toDisplayString()).toBe("hello\nworld");
    expect(buffer.isTruncated).toBe(false);
  });

  it("replaces wholesale and reports no change when the value is identical", () => {
    const buffer = new TextBuffer(limits);
    expect(buffer.replace("first")).toBe(true);
    expect(buffer.replace("first")).toBe(false);
    expect(buffer.replace("second")).toBe(true);
    expect(buffer.toString()).toBe("second");
    expect(buffer.droppedLength).toBe(0);
  });

  it("reclaims its body on eviction while remembering the size it had", () => {
    const buffer = new TextBuffer(limits);
    buffer.append("payload");
    expect(buffer.evict()).toBe(7);
    expect(buffer.retainedLength).toBe(0);
    expect(buffer.sourceLength).toBe(7);
    expect(buffer.toDisplayString()).toMatch(/elided/u);
    expect(buffer.evict()).toBe(0);
  });

  it("caches its joined value without going stale after an append", () => {
    const buffer = new TextBuffer({ head: 1_000, tail: 1_000 });
    buffer.append("one");
    expect(buffer.toString()).toBe("one");
    buffer.append("-two");
    expect(buffer.toString()).toBe("one-two");
  });
});
