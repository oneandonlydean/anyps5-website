import { describe, expect, it } from "vitest";
import { spanText } from "../src/lib/bench";
import { checkPadInput, padInputFileName, padInputLine, readPadInput } from "../src/lib/pad-input";

// The cases follow upstream's own tests (core/libs/prx/libScePad/tests/PadRecording.cpp and InputScript.cpp), so the
// site takes what AnyPS5 plays and refuses what it refuses.
describe("a controller recording", () => {
  const written = "APS5_PAD_RECORDING 1\n0 0 128 128 128 128 0 0\n250 4000 128 128 128 128 0 0\n400 0 255 128 128 128 0 200\n1000 0 128 128 128 128 0 0\n";

  it("is read as AnyPS5 writes it", () => {
    expect(readPadInput(written)).toEqual({ summary: { kind: "recording", seconds: 1, events: 4, buttons: ["cross"], analog: true }, issues: [] });
    expect(readPadInput("APS5_PAD_RECORDING 1\r\n0 4000 128 128 128 128 0 0\r\n").summary?.events).toBe(1);
    expect(readPadInput("APS5_PAD_RECORDING 1\n  0   4000  128 128 128 128  0 0\n").summary?.buttons).toEqual(["cross"]);
    // An empty recording replays the idle state.
    expect(readPadInput("APS5_PAD_RECORDING 1\n").summary).toMatchObject({ events: 0, buttons: [], analog: false });
  });

  it("is refused where AnyPS5 would refuse it", () => {
    for (const bad of [
      "APS5_PAD_RECORDING 2\n0 0 128 128 128 128 0 0\n",
      "APS5_PAD_RECORDING 1\n0a 128 128 128 128 0 0\n",
      "APS5_PAD_RECORDING 1\n12F 128 128 128 128 0 0\n",
      "APS5_PAD_RECORDING 1\n5 0 128 128 128 128 0\n",
      "APS5_PAD_RECORDING 1\n5 0 128 128 128 300 0 0\n",
      "APS5_PAD_RECORDING 1\n5 0 128 128 128 128 0 0 7\n",
      "APS5_PAD_RECORDING 1\n5 0 128 128 128 128 0 0 \n",
      "APS5_PAD_RECORDING 1\n9 0 128 128 128 128 0 0\n5 0 128 128 128 128 0 0\n",
      "APS5_PAD_RECORDING 1\n-5 0 128 128 128 128 0 0\n",
    ]) {
      expect(readPadInput(bad).summary, bad).toBeNull();
    }
  });

  it("can't outlast the run it's sent with", () => {
    const summary = readPadInput("APS5_PAD_RECORDING 1\n0 0 128 128 128 128 0 0\n30000 4000 128 128 128 128 0 0\n").summary!;
    expect(checkPadInput(20, summary)).toEqual(["The recording runs 30 s, but the run lasted 20 s: it's from another run."]);
    // A second's slack, for a run that ended as the last change was written.
    expect(checkPadInput(29.5, summary)).toEqual([]);
  });
});

describe("a pad script", () => {
  it("is read with presses, repeats, sticks and comments", () => {
    const script = "\ufeff# comment\n\n1000 cross\n2000 circle+r1 300 # trailing\n3000 l2+left 50\r\nstick left 255 0 4000 200\n5000 repeat 100 3 up 20\nrepeat 10 2 touchpad\n";
    expect(readPadInput(script)).toMatchObject({ summary: { kind: "script", seconds: 5.22, events: 9, analog: true }, issues: [] });
    expect(readPadInput(script).summary!.buttons).toEqual(["cross", "circle", "touchpad", "r1", "l2", "up", "left"]);
  });

  it("is refused where AnyPS5 would refuse it", () => {
    for (const bad of [
      "1000 jump\n",
      "1000\n",
      "1000 cross 0\n",
      "stick up 1 2 3 4\n",
      "stick left 300 0 0 10\n",
      "repeat 0 3 cross\n",
      "repeat 10 0 cross\n",
      "90000000 cross\n",
      "repeat 1 20001 cross\n",
      "# only a comment\n",
      "",
    ]) {
      expect(readPadInput(bad).summary, JSON.stringify(bad)).toBeNull();
    }
    // A file that's neither says so.
    expect(readPadInput('{"format":"anyps5-report"}').issues[0]).toMatch(/isn't a controller recording .* or a pad script/);
  });

  it("can run past the run's end", () => {
    expect(checkPadInput(5, readPadInput("60000 cross\n").summary!)).toEqual([]);
  });
});

it("describes the file in a line, and names it for download", () => {
  const recording = readPadInput("APS5_PAD_RECORDING 1\n0 0 128 128 128 128 0 0\n192000 4000 128 128 128 128 0 0\n").summary!;
  expect(padInputLine(recording, spanText)).toBe("Controller recording · 3 min 12 s · 2 changes · cross");
  expect(padInputLine(readPadInput("1000 options\n").summary!, spanText)).toBe("Pad script · 1 s · 1 press · options");
  expect(padInputFileName(167, "recording")).toBe("anyps5-pad-u167.txt");
  expect(padInputFileName(167, "script")).toBe("anyps5-pad-script-u167.txt");
});
