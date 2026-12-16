import { afterEach, expect, it, vi } from "vitest";
import { analyticsEnabled, analyticsKey, canMeasure } from "../src/lib/analytics";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("requires an explicit choice and fails closed when storage is unavailable", () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) });
  expect(analyticsEnabled()).toBe(false);
  values.set(analyticsKey, "no");
  expect(analyticsEnabled()).toBe(false);
  values.set(analyticsKey, "yes");
  expect(analyticsEnabled()).toBe(true);
  vi.stubGlobal("localStorage", { getItem() { throw new Error("Unavailable"); } });
  expect(analyticsEnabled()).toBe(false);
});

it("limits measurement to selected public pages without queries", () => {
  for (const page of ["/", "/community", "/download", "/progress", "/updates"]) {
    expect(canMeasure(page, "")).toBe(true);
    expect(canMeasure(page, "?q=sample")).toBe(false);
  }
  for (const page of ["/report", "/convert", "/convert/app", "/moderate", "/privacy", "/compatibility", "/unlisted"]) {
    expect(canMeasure(page, "")).toBe(false);
  }
});
