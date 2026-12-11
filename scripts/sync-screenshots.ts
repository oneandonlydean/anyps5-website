import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import sharp from "sharp";
import { generated, readJson, root, writeJson } from "./lib/files";
import { mediaId, SHOT_SIZES } from "../src/lib/screenshots";
import { isHidden } from "../src/lib/hidden";
import type { Shot, Thread } from "../src/lib/schema";

/**
 * Downloads every image posted in the bring-up discussions once and writes WebP copies the site serves itself: the
 * originals are often multi-megabyte PNGs, some behind redirects that expire. The size, dominant colour, or reason an
 * image is left out goes to screenshots.json; the images go to public/community/ (not committed).
 */

const OUT = generated("screenshots.json");
const DIR = resolve(root, "public/community");
const RETRY_DAYS = 7;
const MAX_BYTES = 30 * 1024 * 1024;
// Icons, emoji and inline diagrams rather than screenshots; panoramas and strips that would not tile.
const MIN_WIDTH = 480;
const MIN_HEIGHT = 270;
const MAX_RATIO = 3.2;

const files = (id: string) => SHOT_SIZES.map((size) => resolve(DIR, `${id}-${size.name}.webp`));

async function download(src: string): Promise<Buffer> {
  const response = await fetch(src, { redirect: "follow", signal: AbortSignal.timeout(45_000), headers: { "User-Agent": "anyps5-website" } });
  if (!response.ok) throw new Error(`${response.status}`);
  if (Number(response.headers.get("content-length") ?? 0) > MAX_BYTES) throw new Error("too large");
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > MAX_BYTES) throw new Error("too large");
  return body;
}

async function convert(id: string, src: string): Promise<Shot> {
  const checked = new Date().toISOString();
  let input: Buffer;
  try {
    input = await download(src);
  } catch {
    return { src, skipped: "failed", checked };
  }
  try {
    // The first frame of an animation; orientation from EXIF; a pixel limit against decompression bombs.
    const image = sharp(input, { limitInputPixels: 80_000_000 }).rotate();
    // Metadata gives the stored size; orientations 5 to 8 are turned a quarter, so rotate() swaps the sides.
    const meta = await image.metadata();
    const [width, height] = (meta.orientation ?? 1) >= 5 ? [meta.height ?? 0, meta.width ?? 0] : [meta.width ?? 0, meta.height ?? 0];
    if (width < MIN_WIDTH || height < MIN_HEIGHT) return { src, skipped: "small", checked };
    if (Math.max(width / height, height / width) > MAX_RATIO) return { src, skipped: "shape", checked };
    const { dominant } = await image.clone().stats();
    for (const [size, path] of SHOT_SIZES.map((s, i) => [s, files(id)[i]] as const)) {
      await image.clone().resize({ width: Math.min(size.width, width), withoutEnlargement: true }).webp({ quality: size.quality }).toFile(path);
    }
    const hex = (n: number) => n.toString(16).padStart(2, "0");
    return { src, width, height, color: `#${hex(dominant.r)}${hex(dominant.g)}${hex(dominant.b)}` };
  } catch {
    return { src, skipped: "failed", checked };
  }
}

async function main() {
  const threads = await readJson<Thread[]>(generated("threads.json"), []);
  const previous = await readJson<Record<string, Shot>>(OUT, {});
  await mkdir(DIR, { recursive: true });

  // Hidden games' screenshots aren't copied, and copies made before they were hidden are removed.
  const sources = [...new Set(threads.filter((t) => !isHidden(t.titleIds)).flatMap((t) => t.media.map((m) => m.src)))];
  const kept = new Set(sources);
  for (const src of threads.filter((t) => isHidden(t.titleIds)).flatMap((t) => t.media.map((m) => m.src))) {
    if (!kept.has(src)) await Promise.all(files(mediaId(src)).map((f) => rm(f, { force: true })));
  }
  const stale = (shot: Shot | undefined, id: string) =>
    !shot || ("skipped" in shot ? shot.skipped === "failed" && Date.now() - Date.parse(shot.checked) > RETRY_DAYS * 864e5 : !files(id).every(existsSync));
  const todo = sources.filter((src) => stale(previous[mediaId(src)], mediaId(src)));

  const out: Record<string, Shot> = {};
  for (const src of sources) if (previous[mediaId(src)]) out[mediaId(src)] = previous[mediaId(src)];
  let next = 0;
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      while (next < todo.length) {
        const src = todo[next++];
        out[mediaId(src)] = await convert(mediaId(src), src);
      }
    }),
  );

  await writeJson(OUT, Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b))));
  const shown = Object.values(out).filter((s) => !("skipped" in s)).length;
  console.log(`screenshots: ${shown} shown of ${sources.length} (${todo.length} processed)`);
}

await main();
