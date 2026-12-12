import type { Freeze } from "./bench";
import { stageRank, type StageOrNone } from "./stages";

/** One uploaded run report, as the site Worker exports it (see worker/src/site/reports.ts). Null means unknown. */
export interface UploadSummary {
  id: number;
  titleId: string;
  /** The report had no title ID; the uploader chose the game. */
  titleChosen: boolean;
  /** The game's name: from the run report, or from the uploader for a game not on the list yet; missing from older exports. */
  name?: string | null;
  /** The compatibility list's stage, or null when the run's stage is unknown: the uploader's, when they gave one. */
  stage: StageOrNone | null;
  /** The stage the uploader said the run reached (Menus, Ingame, Playable), past what a run report records; missing from older exports. */
  stated?: StageOrNone | null;
  login: string;
  githubId: number;
  at: string;
  os: string | null;
  gpuVendor: string | null;
  /** The GPU's model name; missing from exports made before it was added. */
  gpu?: string | null;
  commit: string | null;
  release: string | null;
  contentVersion: string | null;
  exit: string;
  /** Written at the next start for a run that ended uncleanly. */
  recovered: boolean;
  /** Top entries of each list; null when the runtime didn't collect that section in this run. */
  missing: string[] | null;
  unsupported: string[] | null;
  truncated: { functions: number; unsupported: number };
  stop: { kind: string; reason: string; message: string };
  /** Measured from the run's frame-time file; null when it came without one, missing from older exports. */
  perf?: UploadPerf | null;
  /** The maintainer who checked this run and verified it; it then counts on its own. Missing from older exports. */
  verifiedBy?: string | null;
}

/** Frame-time figures of an upload (worker/src/site/reports.ts); the dialog loads the rest with the report. */
export interface UploadPerf {
  fps: number;
  low1: number;
  p99Ms: number;
  stutters: number;
  seconds: number;
  gpuBusyPct: number;
  cap: number | null;
  resolutions: string[];
  /** Neither profiled nor built from modified sources: fit to compare with other runs. */
  comparable: boolean;
  /** Most of the measured time was one frame (src/lib/bench.ts); missing from older exports. */
  freeze?: Freeze | null;
}

export interface UploadExport {
  generated: string | null;
  uploads: UploadSummary[];
  hidden: { screenshots: string[]; art: string[] };
}

export interface AutoStage {
  /** The furthest stage any upload reached. */
  stage: StageOrNone;
  /** Distinct accounts whose uploads reached it, plus one if a Discussions report did too. */
  confirmations: number;
  /** Two confirmations, or a maintainer's verification: enough to count toward the game's stage. */
  confirmed: boolean;
  /** The maintainer who verified an upload reaching this stage; null when none did. */
  verifiedBy: string | null;
}

/** Confirmations needed before uploads move a game's stage. */
export const CONFIRMATIONS_NEEDED = 2;

/**
 * Where a game's uploads put it. A stage counts once two different accounts reached it, or one account and a
 * Discussions report did, or a maintainer checked an upload that reached it and verified it; the furthest such stage
 * is confirmed. The furthest stage reached at all is shown as pending with its confirmation count.
 */
export function autoStage(
  uploads: UploadSummary[],
  discussion: { stage: StageOrNone | null; author: string | null } | null,
): { furthest: AutoStage | null; confirmedStage: StageOrNone | null } {
  // A run whose stage is unknown says nothing about how far the game gets.
  const staged = uploads.filter((u): u is UploadSummary & { stage: StageOrNone } => u.stage !== null);
  if (!staged.length) return { furthest: null, confirmedStage: null };
  // Someone can't confirm their own upload with their own Discussions report.
  const uploaders = new Set(staged.map((u) => u.login.toLowerCase()));
  const discussionStage = discussion && !(discussion.author && uploaders.has(discussion.author.toLowerCase())) ? discussion.stage : null;
  const confirmationsAt = (stage: StageOrNone) =>
    new Set(staged.filter((u) => stageRank(u.stage) >= stageRank(stage)).map((u) => u.githubId)).size + (stageRank(discussionStage) >= stageRank(stage) ? 1 : 0);
  const verifierAt = (stage: StageOrNone) => staged.find((u) => u.verifiedBy && stageRank(u.stage) >= stageRank(stage))?.verifiedBy ?? null;
  const stages = [...new Set(staged.map((u) => u.stage))].sort((a, b) => stageRank(b) - stageRank(a));
  const top = stages[0]!;
  const confirmedStage = stages.find((s) => confirmationsAt(s) >= CONFIRMATIONS_NEEDED || verifierAt(s) !== null) ?? null;
  return { furthest: { stage: top, confirmations: confirmationsAt(top), confirmed: confirmedStage === top, verifiedBy: verifierAt(top) }, confirmedStage };
}
