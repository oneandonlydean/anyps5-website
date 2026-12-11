import { describe, expect, it } from "vitest";
import { isHidden } from "../src/lib/hidden";

describe("isHidden", () => {
  it("hides a game when any of its title IDs is on the list, in any case", () => {
    expect(isHidden(["PPSA38500"])).toBe(true);
    expect(isHidden(["PPSA99999", "ppsa01547"])).toBe(true);
    // Grand Theft Auto V stays.
    expect(isHidden(["PPSA04263", "PPSA04264"])).toBe(false);
  });
});
