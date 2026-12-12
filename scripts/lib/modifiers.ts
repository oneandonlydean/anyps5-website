/**
 * Which operand modifiers the shader decoder accepts, measured by running it. A source scan can't follow the code that
 * accepts or refuses a modifier, so upstream keeps a test that feeds the real decoder every instruction with each
 * modifier set (core/libs/prx/libSceAgcDriver/tests/DecoderModifiers.cpp, test agc_decoder_modifiers). Here it is built
 * the way its CMake file builds it (the test and the decoder's sources, nothing else), run, and summarised.
 *
 * Building can fail when upstream moves the test or gives the decoder a new dependency. Then the numbers are left out
 * with a warning, rather than stopping the site: the page says they couldn't be measured, and shows nothing stale.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Modifiers } from "../../src/lib/upstream";
import type { Files } from "./coverage";

const run = promisify(execFile);

const RECOMPILER = "core/shader/recompiler/";
export const MODIFIER_TEST = "core/libs/prx/libSceAgcDriver/tests/DecoderModifiers.cpp";
/** As agc_decoder_modifiers_tests.cmake: the decoder's sources, and these include directories. */
const SOURCES = new RegExp(`^${RECOMPILER}RdnaDecoder/src/[^/]+\\.cpp$`);
const INCLUDES = ["", "RdnaDecoder/include", "IntermediateRepresentation/include", "ControlFlow/include"].map((d) => RECOMPILER + d);

export interface TestOutput {
  format: string;
  version: number;
  baseline: { encoding: string; format: string; opcodes: number; accepted: number }[];
  families: { encoding: string; modifier: string; combination: string; total: number; accepted: number; refused: number; rejected: { message: string; count: number }[] }[];
}

const warn = (message: string) => console.warn(process.env.GITHUB_ACTIONS ? `::warning title=Operand modifiers::${message}` : `modifiers: ${message}`);

/** Reads the test's output; anything but version 1 of its format is refused. */
export function summarise(output: TestOutput): Modifiers {
  if (output.format !== "anyps5-decoder-modifiers" || output.version !== 1) throw new Error(`unexpected output: ${output.format} version ${output.version}`);
  const families = output.families.map((f) => {
    const pair = f.combination.startsWith("pair:");
    if (f.accepted + f.refused !== f.total) throw new Error(`${f.encoding} ${f.combination}: accepted and refused don't add up to the total`);
    return {
      encoding: f.encoding,
      modifier: pair ? f.combination.slice(5).replace("+", " + ") : f.modifier,
      pair,
      total: f.total,
      accepted: f.accepted,
      refusals: f.rejected.map(({ message, count }) => ({ message, count })).sort((a, b) => b.count - a.count),
    };
  });
  return { baseline: output.baseline, families };
}

/**
 * Builds and runs the test from the files of one commit: the recompiler sources the coverage scan already read, plus
 * the test itself. Null, with a warning, when it can't be built or run.
 */
export async function measureModifiers(files: Files, compiler = process.env.CXX || "g++"): Promise<Modifiers | null> {
  const sources = [...files.keys()].filter((path) => SOURCES.test(path));
  if (!files.has(MODIFIER_TEST) || !sources.length) {
    warn(`${files.has(MODIFIER_TEST) ? "the decoder's sources" : MODIFIER_TEST} not found upstream; scripts/lib/modifiers.ts needs updating.`);
    return null;
  }
  const dir = await mkdtemp(join(tmpdir(), "anyps5-modifiers-"));
  try {
    for (const [path, text] of files) {
      if (path !== MODIFIER_TEST && !path.startsWith(RECOMPILER)) continue;
      await mkdir(join(dir, dirname(path)), { recursive: true });
      await writeFile(join(dir, path), text);
    }
    const binary = join(dir, "decoder-modifiers");
    const args = ["-std=c++20", "-O1", "-w", ...INCLUDES.map((i) => `-I${join(dir, i)}`), join(dir, MODIFIER_TEST), ...sources.map((s) => join(dir, s)), "-o", binary];
    await run(compiler, args, { maxBuffer: 16 << 20, timeout: 300_000 });
    const out = join(dir, "modifiers.json");
    await run(binary, [out], { maxBuffer: 64 << 20, timeout: 120_000 });
    return summarise(JSON.parse(await readFile(out, "utf8")) as TestOutput);
  } catch (error) {
    const detail = (error as { stderr?: string }).stderr?.trim().split("\n").slice(0, 8).join(" | ") || (error as Error).message;
    warn(`couldn't build or run upstream's modifier test: ${detail}`);
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
