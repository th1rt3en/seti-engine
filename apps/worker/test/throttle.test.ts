import { describe, expect, it } from "vitest";
import { Throttle } from "../src/core/throttle.js";

describe("the throttle", () => {
  it("gives each player a burst that fills up again with time", () => {
    const t = new Throttle(3, 2);
    expect([1, 2, 3, 4].map(() => t.take("a", 1000))).toEqual([true, true, true, false]);
    expect(t.take("b", 1000)).toBe(true);
    expect(t.take("a", 1400)).toBe(false);
    expect(t.take("a", 1500)).toBe(true); // half a second: one more
    expect([1, 2, 3, 4].map(() => t.take("a", 60_000))).toEqual([true, true, true, false]);
  });
});
