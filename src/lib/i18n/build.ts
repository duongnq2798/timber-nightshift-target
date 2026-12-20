/**
 * Strings for the "Dựng" build controls, kept apart from the general UI
 * strings so the assembly owns its own vocabulary. Every entry is bilingual;
 * stage labels and captions come from the active monument manifest.
 */

import type { Bilingual, Lang } from "@/lib/data/schema";
import { ACTIVE_MONUMENT } from "@/lib/monument";
import { getMonumentManifest } from "@/lib/monumentManifest";
import type { StageId } from "@/scene/assembly";

export type BuildControlStringKey =
  | "build.title"
  | "build.play"
  | "build.pause"
  | "build.reset"
  | "build.replay"
  | "build.speed"
  | "build.scrub";

export type StageStringKey =
  | "stage.bank"
  | "stage.water"
  | "stage.pillar"
  | "stage.struts"
  | "stage.floorFrame"
  | "stage.floor"
  | "stage.steps"
  | "stage.columns"
  | "stage.beams"
  | "stage.walls"
  | "stage.roofFrame"
  | "stage.roofTiles"
  | "stage.dauDao"
  | "stage.ridge";

export type BuildStringKey = BuildControlStringKey | StageStringKey;

const BUILD_BASE_STRINGS: Record<BuildControlStringKey, Bilingual> = {
  "build.title": { vi: "Dựng", en: "Build" },
  "build.play": { vi: "Chạy", en: "Play" },
  "build.pause": { vi: "Tạm dừng", en: "Pause" },
  "build.reset": { vi: "Đặt lại", en: "Reset" },
  "build.replay": { vi: "Dựng lại", en: "Replay" },
  "build.speed": { vi: "Tốc độ", en: "Speed" },
  "build.scrub": { vi: "Tiến trình dựng", en: "Build progress" },
};

const activeManifest = getMonumentManifest(ACTIVE_MONUMENT.id);

const STAGE_STRINGS: Record<StageStringKey, Bilingual> = Object.fromEntries(
  activeManifest.assembly.stages.map((stage) => [
    `stage.${stage.id}`,
    stage.label,
  ]),
) as Record<StageStringKey, Bilingual>;

export const BUILD_STRINGS: Record<BuildStringKey, Bilingual> = {
  ...BUILD_BASE_STRINGS,
  ...STAGE_STRINGS,
};

export function buildString(key: BuildStringKey, lang: Lang): string {
  return BUILD_STRINGS[key][lang].normalize("NFC");
}

function stageCopy(
  stage: StageId,
  monumentId: string = ACTIVE_MONUMENT.id,
): { label: Bilingual; caption: Bilingual } {
  const manifest = getMonumentManifest(monumentId);
  const spec = manifest.assembly.stages.find(
    (candidate) => candidate.id === stage,
  );
  if (spec === undefined) {
    throw new Error(`Unknown assembly stage: ${stage}`);
  }
  return spec;
}

/** The current stage's name in the active language. */
export function stageString(
  stage: StageId,
  lang: Lang,
  monumentId: string = ACTIVE_MONUMENT.id,
): string {
  return stageCopy(stage, monumentId).label[lang].normalize("NFC");
}

/** One-line structural caption for the build stage, bilingual and NFC. */
export function stageCaption(
  stage: StageId,
  lang: Lang,
  monumentId: string = ACTIVE_MONUMENT.id,
): string {
  return stageCopy(stage, monumentId).caption[lang].normalize("NFC");
}

/**
 * Group thousands the way each locale reads them: a space in Vietnamese
 * ("1 640"), a comma in English ("1,640").
 */
export function formatBuildNumber(value: number, lang: Lang): string {
  const digits = Math.max(0, Math.round(value)).toString();
  const separator = lang === "vi" ? " " : ",";
  return digits.replace(/\d+/g, (run) => {
    let grouped = "";
    for (let i = 0; i < run.length; i++) {
      if (i > 0 && (run.length - i) % 3 === 0) grouped += separator;
      grouped += run[i];
    }
    return grouped;
  });
}

/** "412 / 1 640 cấu kiện" or "412 / 1,640 pieces". */
export function formatCounter(step: number, total: number, lang: Lang): string {
  const noun = lang === "vi" ? "cấu kiện" : "pieces";
  return `${formatBuildNumber(step, lang)} / ${formatBuildNumber(total, lang)} ${noun}`;
}

/** "0,5×" in Vietnamese, "0.5×" in English. */
export function formatSpeed(speed: number, lang: Lang): string {
  const text = Number.isInteger(speed)
    ? String(speed)
    : String(speed).replace(".", lang === "vi" ? "," : ".");
  return `${text}×`;
}
