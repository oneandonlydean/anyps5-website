import type { ModifierFamily, Modifiers } from "./upstream";

/** The encodings that carry operand modifiers, in the order the page shows them. */
export const MODIFIER_ENCODINGS: Record<string, string> = {
  VOP3: "Vector ALU, three operands",
  VOP3P: "Packed vector math",
  SDWA: "Byte and word selects",
  DPP: "Lane swizzles",
};

/** What each modifier does, in a few words. */
export const MODIFIER_MEANING: Record<string, string> = {
  abs: "absolute value of a source",
  neg: "negate a source",
  clamp: "clamp the result",
  omod: "multiply the result by 2 or 4, or halve it",
  op_sel: "pick 16-bit halves",
  op_sel_hi: "pick the high halves",
  neg_lo: "negate the low halves",
  neg_hi: "negate the high halves",
  dst_sel: "write one byte or word",
  dst_unused: "what happens to the rest",
  src0_sel: "read one byte or word of source 0",
  src1_sel: "read one byte or word of source 1",
  src0_sext: "sign-extend source 0",
  src1_sext: "sign-extend source 1",
};

export interface ModifierGroup {
  encoding: string;
  /** Instructions in the encoding that decode with no modifier set: the ones the modifiers were tried on. */
  instructions: number;
  /** Over the single modifiers; pairs try the same words again. */
  accepted: number;
  total: number;
  singles: ModifierFamily[];
  pairs: ModifierFamily[];
  /** Why words were refused, over the single modifiers, most words first. */
  reasons: { message: string; count: number }[];
}

const sum = (families: ModifierFamily[], key: "accepted" | "total") => families.reduce((n, f) => n + f[key], 0);

function reasons(families: ModifierFamily[]) {
  const counts = new Map<string, number>();
  for (const f of families) for (const r of f.refusals) counts.set(r.message, (counts.get(r.message) ?? 0) + r.count);
  return [...counts].map(([message, count]) => ({ message, count })).sort((a, b) => b.count - a.count || a.message.localeCompare(b.message));
}

/** The test's families by encoding, single modifiers before pairs, with what they add up to. */
export function modifierGroups(m: Modifiers): { accepted: number; total: number; reasons: ModifierGroup["reasons"]; groups: ModifierGroup[] } {
  const known = Object.keys(MODIFIER_ENCODINGS);
  const encodings = [...new Set(m.families.map((f) => f.encoding))].sort((a, b) => (known.indexOf(a) + 1 || 99) - (known.indexOf(b) + 1 || 99) || a.localeCompare(b));
  const groups = encodings.map((encoding) => {
    const families = m.families.filter((f) => f.encoding === encoding);
    const singles = families.filter((f) => !f.pair).sort((a, b) => a.modifier.localeCompare(b.modifier));
    const pairs = families.filter((f) => f.pair).sort((a, b) => a.modifier.localeCompare(b.modifier));
    const instructions = m.baseline.filter((b) => b.encoding === encoding).reduce((n, b) => n + b.accepted, 0);
    return { encoding, instructions, accepted: sum(singles, "accepted"), total: sum(singles, "total"), singles, pairs, reasons: reasons(singles) };
  });
  const singles = m.families.filter((f) => !f.pair);
  return { accepted: sum(singles, "accepted"), total: sum(singles, "total"), reasons: reasons(singles), groups };
}
