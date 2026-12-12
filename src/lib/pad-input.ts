/**
 * The controller input a run can be uploaded with, so someone else can press the same buttons at the same times:
 *
 * - a recording, written by AnyPS5 with `APS5_PAD_RECORD=<file>`: every change of the buttons, sticks and analog
 *   triggers the game read from controller port 0, whatever they came from (a controller, the keyboard, a pad script
 *   or commands sent with `APS5_PAD_INPUT_FILE`). `APS5_PAD_REPLAY=<file>` plays it back.
 * - a pad script, run with `APS5_PAD_SCRIPT=<file>`: timed presses written by hand.
 *
 * The commands file of `APS5_PAD_INPUT_FILE` itself can't be replayed: the runtime reads it while the game runs and
 * acts on lines as they are appended. A recording of that run holds what they did.
 *
 * Both readers follow upstream's (core/libs/prx/libScePad/include/PadRecording.hpp and InputScript.hpp), so a file
 * the site takes is one AnyPS5 plays. Both time from the game's first read of the pad, not from frames: a replay on a
 * machine that loads faster or slower can press a button on a different screen.
 */

export type PadInputKind = "recording" | "script";

/** What the site keeps and shows of an input file; the file itself is kept to download. */
export interface PadInputSummary {
  kind: PadInputKind;
  /** When the last change or press ends, in seconds from the game's first pad read. */
  seconds: number;
  /** State changes of a recording, or presses of a script (each repeat counted). */
  events: number;
  /** The buttons it presses, by name, in a fixed order. */
  buttons: string[];
  /** It moves a stick, or an analog trigger part way. */
  analog: boolean;
}

/** The file as sent, gzip or plain text: recordings of long sessions run to megabytes, and compress well. */
export const MAX_PAD_INPUT_BYTES = 4 * 1024 * 1024;
/** Its text once unpacked. */
export const MAX_PAD_INPUT_TEXT = 16 * 1024 * 1024;
/** Kept compressed, in a D1 row of its own (2 MB at most). */
export const MAX_PAD_INPUT_STORED = 1_500_000;

/** The variable that plays the file back. */
export const REPLAY_VARIABLE: Record<PadInputKind, string> = { recording: "APS5_PAD_REPLAY", script: "APS5_PAD_SCRIPT" };

/** upstream InputScript::names(): the button names scripts use, and the bits recordings write. */
const BUTTONS: [string, number][] = [
  ["cross", 0x4000],
  ["circle", 0x2000],
  ["square", 0x8000],
  ["triangle", 0x1000],
  ["options", 0x8],
  ["touchpad", 0x100000],
  ["l1", 0x400],
  ["r1", 0x800],
  ["l2", 0x100],
  ["r2", 0x200],
  ["l3", 0x2],
  ["r3", 0x4],
  ["up", 0x10],
  ["down", 0x40],
  ["left", 0x80],
  ["right", 0x20],
];
const names = (mask: number) => BUTTONS.filter(([, bit]) => (mask & bit) !== 0).map(([name]) => name);

const RECORDING_HEADER = "APS5_PAD_RECORDING 1";
/** InputScript::kMaxTimeMs and kMaxEntries. */
const MAX_TIME_MS = 86_400_000;
const MAX_ENTRIES = 20_000;
const DEFAULT_HOLD_MS = 150;

type Read = { summary: PadInputSummary; issues: [] } | { summary: null; issues: string[] };
const failed = (...issues: string[]): Read => ({ summary: null, issues });

/** Reads an input file's text: a recording when it starts with the recording header, otherwise a pad script. */
export function readPadInput(text: string): Read {
  const first = text.slice(0, 64).split("\n", 1)[0]!.replace(/\r$/, "");
  if (first.startsWith("APS5_PAD_RECORDING")) return readRecording(text);
  return readScript(text);
}

/** upstream ParseRecording: the header, then `<ms> <buttons hex> <lx> <ly> <rx> <ry> <l2> <r2>` lines in time order. */
function readRecording(text: string): Read {
  const lines = text.split("\n");
  if (lines[0]!.replace(/\r$/, "") !== RECORDING_HEADER) return failed(`A recording starts with the line "${RECORDING_HEADER}"; this one is another version.`);
  let last = 0;
  let events = 0;
  let pressed = 0;
  let analog = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r$/, "");
    if (line === "") continue;
    // Fields are separated by spaces, with any number before the first; nothing may follow the last.
    const fields = line.replace(/^ +/, "").split(/ +/);
    const bad = (why: string) => failed(`Line ${i + 1}: ${why}. Each line is "<ms> <buttons in hex> <lx> <ly> <rx> <ry> <l2> <r2>".`);
    if (fields.length !== 8 || fields.at(-1) === "") return bad("expected 8 fields");
    if (!/^\d{1,15}$/.test(fields[0]!)) return bad("the time isn't a whole number of milliseconds");
    if (!/^[0-9a-fA-F]{1,8}$/.test(fields[1]!)) return bad("the buttons aren't a hexadecimal mask");
    if (!fields.slice(2).every((f) => /^\d{1,3}$/.test(f) && Number(f) <= 255)) return bad("sticks and triggers go from 0 to 255");
    const ms = Number(fields[0]);
    if (ms < last) return bad("it goes back in time");
    last = ms;
    events++;
    pressed |= parseInt(fields[1]!, 16);
    const [lx, ly, rx, ry, l2, r2] = fields.slice(2).map(Number) as [number, number, number, number, number, number];
    // Centred sticks are 128; a trigger at 0 or 255 is the button.
    if ([lx, ly, rx, ry].some((v) => v !== 128) || [l2, r2].some((v) => v !== 0 && v !== 255)) analog = true;
  }
  return { summary: { kind: "recording", seconds: last / 1000, events, buttons: names(pressed), analog }, issues: [] };
}

/** upstream InputScript::ParseText: presses, repeats and stick moves, one a line, `#` to the end of a line a comment. */
function readScript(text: string): Read {
  let end = 0;
  let events = 0;
  let pressed = 0;
  let analog = false;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    let raw = lines[i]!;
    if (i === 0 && raw.startsWith("\ufeff")) raw = raw.slice(1);
    const tokens = raw.split("#", 1)[0]!.split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const bad = (why: string) =>
      failed(
        i === 0 && events === 0
          ? `This isn't a controller recording (it would start with "${RECORDING_HEADER}") or a pad script: line 1, ${why}.`
          : `Line ${i + 1}: ${why}.`,
      );
    const whole = (t: string | undefined) => (t !== undefined && /^\d{1,15}$/.test(t) ? Number(t) : null);
    const time = (t: string | undefined, what: string, positive: boolean) => {
      const v = whole(t);
      return v === null || v > MAX_TIME_MS || (positive && v === 0) ? `${what} must be a whole number from ${positive ? 1 : 0} to ${MAX_TIME_MS} ms` : v;
    };
    const buttons = (t: string | undefined) => {
      let mask = 0;
      for (const part of (t ?? "").split("+")) {
        const bit = BUTTONS.find(([name]) => name === part)?.[1];
        if (bit === undefined) return `unknown button "${part.slice(0, 20)}"`;
        mask |= bit;
      }
      return mask;
    };
    const add = (count: number, startMs: number, holdMs: number) => {
      events += count;
      end = Math.max(end, startMs + holdMs);
      return events <= MAX_ENTRIES;
    };

    if (tokens[0] === "stick") {
      if (tokens.length !== 6) return bad("expected: stick <left|right> <x> <y> <start_ms> <hold_ms>");
      if (tokens[1] !== "left" && tokens[1] !== "right") return bad("the stick is left or right");
      if (![tokens[2], tokens[3]].every((t) => (whole(t) ?? 256) <= 255)) return bad("stick x and y go from 0 to 255");
      const start = time(tokens[4], "start_ms", false);
      const hold = time(tokens[5], "hold_ms", true);
      if (typeof start === "string") return bad(start);
      if (typeof hold === "string") return bad(hold);
      analog = true;
      if (!add(1, start, hold)) return bad(`more than ${MAX_ENTRIES} presses`);
      continue;
    }
    const repeatAt = tokens[0] === "repeat" ? 0 : tokens[1] === "repeat" ? 1 : -1;
    if (repeatAt >= 0) {
      const at = repeatAt + 1;
      if (tokens.length < at + 3 || tokens.length > at + 4) return bad("expected: [<start_ms>] repeat <every_ms> <count> <button>[+<button>...] [<hold_ms>]");
      const start = repeatAt ? time(tokens[0], "start_ms", false) : 0;
      const every = time(tokens[at], "every_ms", true);
      const count = whole(tokens[at + 1]);
      const mask = buttons(tokens[at + 2]);
      const hold = tokens.length === at + 4 ? time(tokens[at + 3], "hold_ms", true) : DEFAULT_HOLD_MS;
      for (const v of [start, every, mask, hold]) if (typeof v === "string") return bad(v);
      if (count === null || count === 0 || count > MAX_ENTRIES) return bad(`count must be from 1 to ${MAX_ENTRIES}`);
      const last = (start as number) + (count - 1) * (every as number);
      if (last > MAX_TIME_MS) return bad(`the repeat runs past ${MAX_TIME_MS} ms`);
      pressed |= mask as number;
      if (!add(count, last, hold as number)) return bad(`more than ${MAX_ENTRIES} presses`);
      continue;
    }
    if (tokens.length < 2 || tokens.length > 3) return bad("expected: <start_ms> <button>[+<button>...] [<hold_ms>]");
    const start = time(tokens[0], "start_ms", false);
    const mask = buttons(tokens[1]);
    const hold = tokens.length === 3 ? time(tokens[2], "hold_ms", true) : DEFAULT_HOLD_MS;
    for (const v of [start, mask, hold]) if (typeof v === "string") return bad(v);
    pressed |= mask as number;
    if (!add(1, start as number, hold as number)) return bad(`more than ${MAX_ENTRIES} presses`);
  }
  if (!events) return failed("The file has no presses in it: it isn't a controller recording or a pad script.");
  return { summary: { kind: "script", seconds: end / 1000, events, buttons: names(pressed), analog }, issues: [] };
}

/** Contradictions between an input file and the report it was sent with. */
export function checkPadInput(runSeconds: number, input: PadInputSummary): string[] {
  // A recording starts at the game's first pad read, so it can't outlast the run; a script can (it just stops).
  if (input.kind === "recording" && input.seconds > runSeconds + 1)
    return [`The recording runs ${Math.round(input.seconds)} s, but the run lasted ${Math.round(runSeconds)} s: it's from another run.`];
  return [];
}

/** How the file is named when downloaded, and in the command that repeats the run. */
export const padInputFileName = (uploadId: number | string, kind: PadInputKind) => `anyps5-${kind === "recording" ? "pad" : "pad-script"}-u${uploadId}.txt`;

/** One line describing the file: "Controller recording · 3 min 12 s · 418 changes · cross, circle, up, sticks". */
export function padInputLine(s: PadInputSummary, span: (seconds: number) => string): string {
  const what = s.kind === "recording" ? "Controller recording" : "Pad script";
  const count = `${s.events.toLocaleString("en")} ${s.kind === "recording" ? (s.events === 1 ? "change" : "changes") : s.events === 1 ? "press" : "presses"}`;
  const used = [...s.buttons, ...(s.analog ? ["sticks"] : [])];
  return [what, span(s.seconds), count, used.length ? used.join(", ") : "nothing pressed"].join(" · ");
}
