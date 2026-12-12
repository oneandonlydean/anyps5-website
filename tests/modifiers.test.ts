import { describe, expect, it } from "vitest";
import { modifierGroups } from "../src/lib/modifiers";
import { measureModifiers, MODIFIER_TEST, summarise, type TestOutput } from "../scripts/lib/modifiers";

// Shaped like upstream's agc_decoder_modifiers output (core/libs/prx/libSceAgcDriver/tests/DecoderModifiers.cpp).
const output: TestOutput = {
  format: "anyps5-decoder-modifiers",
  version: 1,
  baseline: [
    { encoding: "VOP3", format: "VOP3", opcodes: 1024, accepted: 426 },
    { encoding: "SDWA", format: "VOP1", opcodes: 256, accepted: 81 },
    { encoding: "SDWA", format: "VOP2", opcodes: 62, accepted: 44 },
  ],
  families: [
    { encoding: "SDWA", modifier: "src0_sext", combination: "single", total: 281, accepted: 281, refused: 0, rejected: [] },
    {
      encoding: "VOP3",
      modifier: "omod",
      combination: "single",
      total: 1278,
      accepted: 342,
      refused: 936,
      rejected: [
        { message: "VOP3 interpolation modifiers are not implemented", count: 36 },
        { message: "VOP3 source modifiers are not implemented", count: 900 },
      ],
    },
    { encoding: "VOP3", modifier: "clamp", combination: "pair:clamp+omod", total: 426, accepted: 114, refused: 312, rejected: [{ message: "VOP3 source modifiers are not implemented", count: 312 }] },
    { encoding: "VOP3", modifier: "abs", combination: "single", total: 1278, accepted: 927, refused: 351, rejected: [{ message: "VOP3 source modifiers are not implemented", count: 351 }] },
  ],
};

describe("the decoder's modifier test", () => {
  it("is summarised by family, pairs named by both modifiers, reasons most words first", () => {
    const m = summarise(output);
    expect(m.baseline).toEqual(output.baseline);
    expect(m.families[1]).toEqual({
      encoding: "VOP3",
      modifier: "omod",
      pair: false,
      total: 1278,
      accepted: 342,
      refusals: [
        { message: "VOP3 source modifiers are not implemented", count: 900 },
        { message: "VOP3 interpolation modifiers are not implemented", count: 36 },
      ],
    });
    expect(m.families[2]).toMatchObject({ modifier: "clamp + omod", pair: true });
  });

  it("refuses output it doesn't know, rather than showing wrong numbers", () => {
    expect(() => summarise({ ...output, version: 2 })).toThrow(/version 2/);
    expect(() => summarise({ ...output, families: [{ ...output.families[0]!, accepted: 200 }] })).toThrow(/don't add up/);
  });

  it("is grouped by encoding, single modifiers counted and pairs kept apart", () => {
    const { accepted, total, reasons, groups } = modifierGroups(summarise(output));
    // Pairs try the same words again, so only single modifiers add up.
    expect([accepted, total]).toEqual([281 + 342 + 927, 281 + 1278 + 1278]);
    expect(groups.map((g) => [g.encoding, g.instructions, g.accepted, g.total])).toEqual([
      ["VOP3", 426, 342 + 927, 1278 + 1278],
      ["SDWA", 125, 281, 281],
    ]);
    expect(groups[0]!.singles.map((f) => f.modifier)).toEqual(["abs", "omod"]);
    expect(groups[0]!.pairs.map((f) => f.modifier)).toEqual(["clamp + omod"]);
    expect(reasons[0]).toEqual({ message: "VOP3 source modifiers are not implemented", count: 1251 });
    expect(groups[1]!.reasons).toEqual([]);
  });

  it("is left out, not guessed, when upstream moved the test", async () => {
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (m: string) => warnings.push(m);
    try {
      expect(await measureModifiers(new Map([["core/shader/recompiler/RdnaDecoder/src/Decoder.cpp", ""]]))).toBeNull();
      expect(await measureModifiers(new Map([[MODIFIER_TEST, "int main() {}"]]))).toBeNull();
      // A compiler that fails stands in for a test that no longer builds.
      expect(await measureModifiers(new Map([[MODIFIER_TEST, ""], ["core/shader/recompiler/RdnaDecoder/src/Decoder.cpp", ""]]), "false")).toBeNull();
    } finally {
      console.warn = warn;
    }
    expect(warnings).toHaveLength(3);
    expect(warnings[2]).toMatch(/couldn't build or run/);
  });
});
