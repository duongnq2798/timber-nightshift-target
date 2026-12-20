/**
 * Stage 6.5 component-detail audit: clean-context VLM diff prompt, plan parser and
 * deterministic manifest gates (triangle budget, instancing/shadow, reference grounding,
 * asset paths).
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  defectsFromCoverageRecords,
  type CadRebuildPartDefect,
} from "../escalation.js";
import {
  evaluateComponentCoverage,
  readMonumentPartIds,
  STRUCTURAL_CATEGORY_CHECKS,
  type ComponentAuditRecord,
} from "./checklist.js";
import {
  DetailPlanSchema,
  DetailManifestSchema,
  EPISTEMIC_TIER_MATRIX,
  type DetailManifest,
  type DetailPlan,
} from "./types.js";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export const DEFAULT_MAX_DETAIL_TRIANGLES = 25_000;

export interface DetailEvalGate {
  id: string;
  passed: boolean;
  detail: string;
}

export interface DetailEvalResult {
  ok: boolean;
  totalTriangles: number;
  gates: DetailEvalGate[];
  issues: string[];
}

export interface DetailEvalOptions {
  baseDir?: string;
  maxTriangles?: number;
  /** Declared monument partIds; read from data/monuments.json when omitted. */
  expectedPartIds?: readonly string[];
  /** Fail D5 when any component is still `needs_detail` or `needs_research`. */
  requireAllAccepted?: boolean;
}

/**
 * Build a clean-context VLM diff prompt for one Stage 5 component.
 *
 * The VLM sees only the rendered component and the real Stage 0 reference photos,
 * so it reports what the render is missing rather than guessing from other runs.
 */
export function buildComponentDetailAuditPrompt(
  monument: string,
  partId: string,
  referencePhotoLabels: readonly string[],
): string {
  const photos =
    referencePhotoLabels.length > 0
      ? referencePhotoLabels.map((label, i) => `${i + 1}. ${label}`).join("\n")
      : "(none supplied)";
  return [
    `You are auditing one component of the heritage monument "${monument}" for Timber Stage 6.5.`,
    `Component (partId): "${partId}".`,
    "",
    "Compare the Stage 5 render of this component (finish tab: Vật liệu) side by side with",
    "the real Stage 0 reference photographs below. List every hand-crafted artisanal detail",
    "present in the real photos but missing from the render: relief panels (phù điêu đắp nổi),",
    "calligraphy plaques (hoành phi), couplets (câu đối), carved friezes (diềm chạm lộng),",
    "lanterns (đèn lồng), guardian figures (linh vật).",
    "",
    "Reference photographs:",
    photos,
    "",
    "Classify each missing detail into exactly one tier:",
    '- "plaque_decal": flat or shallow plaques and calligraphy (hoành phi, câu đối, stele).',
    "  Typography must come from verified Hán-Nôm/Vietnamese glyph sources; NEVER use Meshy 3D",
    "  to generate Hán-Nôm characters.",
    '- "modular_relief": repeating carved panels and friezes. MUST set "instanced": true and',
    '  "castShadow": false.',
    '- "hero_sculpt": freestanding 3D sculptural silhouettes (lantern, lotus, ridge figures).',
    "",
    "Rules:",
    "- Only report details visible in the supplied reference photos.",
    "- Cite at least one referencePhotoId per detail.",
    "- Estimate added triangles conservatively; the whole monument detail budget is 25,000.",
    "- Use the given partId for every component unless a photo clearly shows the detail on another part.",
    "",
    "Respond with ONE JSON object and nothing else (no markdown fence, no commentary):",
    "{",
    `  "monument": "${monument}",`,
    '  "stage": "component_detail",',
    '  "generatedAt": "<ISO-8601 timestamp>",',
    '  "components": [',
    "    {",
    '      "id": "kebab-case-id",',
    `      "partId": "${partId}",`,
    '      "titleVi": "<Vietnamese title>",',
    '      "titleEn": "<English title>",',
    '      "missingFromRef": "<what the Stage 5 render lacks>",',
    '      "tier": "plaque_decal | modular_relief | hero_sculpt",',
    '      "referencePhotoIds": ["<photo id from the list above>"],',
    '      "instanceCount": 1,',
    '      "instanced": false,',
    '      "castShadow": false,',
    '      "estimatedTriangles": 0,',
    '      "targetFaceNotes": "<where on the component it mounts>"',
    "    }",
    "  ]",
    "}",
  ].join("\n");
}

/**
 * Parse a VLM detail plan, tolerating markdown ```json fences and surrounding prose.
 */
export function parseComponentDetailPlan(rawText: string): DetailPlan {
  const trimmed = rawText.trim();
  const fenced = /```(?:json)?([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start < 0 || end <= start) {
      throw new Error(`Component detail plan is not valid JSON: ${trimmed.slice(0, 120)}`);
    }
    parsed = JSON.parse(candidate.slice(start, end + 1));
  }
  const result = DetailPlanSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Component detail plan failed validation: ${result.error.message}`);
  }
  return result.data;
}

/**
 * Gate D6 evidence: which components carry a base-geometry blocker that only
 * a Stage 3 CAD rebuild can fix (never Stage 6.5 detail work).
 */
export function findBaseGeometryBlockers(
  coverage: readonly ComponentAuditRecord[],
): ComponentAuditRecord[] {
  return coverage.filter(
    (record) =>
      record.coverageStatus === "needs_cad_rebuild" ||
      record.criteria.some(
        (criterion) =>
          criterion.status === "fail" &&
          (criterion.criterion === "C2_silhouette_fidelity" ||
            criterion.criterion === "C5_cad_alignment_and_contacts"),
      ) ||
      (record.categoryChecks ?? []).some(
        (check) => check.status === "fail" && STRUCTURAL_CATEGORY_CHECKS.has(check.item),
      ),
  );
}

/** D6 blocker defects as escalation-router part defects. */
export function baseGeometryBlockerDefects(
  manifest: DetailManifest,
): CadRebuildPartDefect[] {
  return defectsFromCoverageRecords(findBaseGeometryBlockers(manifest.componentCoverage ?? []));
}

function checkBaseGeometryBlockers(manifest: DetailManifest): string[] {
  const blocked = findBaseGeometryBlockers(manifest.componentCoverage ?? []);
  return blocked.map(
    (record) =>
      `${record.partId}: coverageStatus "${record.coverageStatus}" blocks Stage 6.5; ` +
      "route to a Stage 3 CAD rebuild before spending any Nano Banana call",
  );
}

function checkEpistemicProvenance(manifest: DetailManifest): string[] {
  const issues: string[] = [];
  for (const item of manifest.items) {
    const provenance = item.epistemicProvenance;
    if (provenance === undefined) continue;
    const expected = EPISTEMIC_TIER_MATRIX[provenance.tier];
    if (
      provenance.extendedMatrix !== expected.extendedMatrix ||
      provenance.crmDig !== expected.crmDig
    ) {
      issues.push(
        `${item.id}: tier "${provenance.tier}" must map to ${expected.extendedMatrix}/${expected.crmDig}, ` +
          `got ${provenance.extendedMatrix}/${provenance.crmDig}`,
      );
    }
    if (item.tier === "plaque_decal" && provenance.tier === "ai_detail") {
      issues.push(
        `${item.id}: ai_detail is banned on Hán-Nôm plaque_decals; use verified vector calligraphy`,
      );
    }
    if (provenance.tier === "observed_geometry" && provenance.evidencePhotoIds.length === 0) {
      issues.push(`${item.id}: observed_geometry requires at least one bound evidence photo`);
    }
    if (
      provenance.tier === "observed_geometry" &&
      !provenance.evidencePhotoIds.some((photoId) => item.referencePhotoIds.includes(photoId))
    ) {
      issues.push(
        `${item.id}: observed_geometry evidence photos are not among the item's referencePhotoIds`,
      );
    }
  }
  return issues;
}

function checkInstanceConsistency(manifest: DetailManifest): string[] {
  const issues: string[] = [];
  for (const item of manifest.items) {
    if (item.template === undefined && item.instances === undefined) continue;
    if (item.template !== undefined && item.instances === undefined) {
      issues.push(`${item.id}: template "${item.template.id}" declares no instances array`);
      continue;
    }
    const instances = item.instances ?? [];
    if (instances.length !== item.instanceCount) {
      issues.push(
        `${item.id}: instances.length ${instances.length} !== instanceCount ${item.instanceCount}`,
      );
    }
    const seen = new Set<string>();
    for (const instance of instances) {
      if (seen.has(instance.id)) issues.push(`${item.id}: duplicate instance id "${instance.id}"`);
      seen.add(instance.id);
      if (
        item.template !== undefined &&
        instance.deviationMm > item.template.forkThresholdMm &&
        instance.variantId === undefined
      ) {
        issues.push(
          `${item.id}/${instance.id}: deviation ${instance.deviationMm} mm exceeds forkThresholdMm ` +
            `${item.template.forkThresholdMm} but has no variantId fork`,
        );
      }
      const override = instance.provenanceOverride;
      if (override !== undefined) {
        const expected = EPISTEMIC_TIER_MATRIX[override.tier];
        if (
          override.extendedMatrix !== expected.extendedMatrix ||
          override.crmDig !== expected.crmDig
        ) {
          issues.push(
            `${item.id}/${instance.id}: tier "${override.tier}" must map to ` +
              `${expected.extendedMatrix}/${expected.crmDig}`,
          );
        }
        if (override.tier === "observed_geometry" && override.evidencePhotoIds.length === 0) {
          issues.push(
            `${item.id}/${instance.id}: unphotographed face claims observed_geometry without a bound photo proof`,
          );
        }
      }
    }
  }
  return issues;
}

function checkAssetPaths(
  manifest: DetailManifest,
  baseDir: string | undefined,
): { passed: boolean; issues: string[] } {
  if (!baseDir) {
    return { passed: true, issues: [] };
  }
  const issues: string[] = [];
  for (const item of manifest.items) {
    const paths = item.modelPath ? [...item.textures, item.modelPath] : item.textures;
    for (const assetPath of paths) {
      if (!existsSync(resolve(baseDir, assetPath))) {
        issues.push(`${item.id}: asset not found on disk: ${assetPath}`);
      }
    }
  }
  return { passed: issues.length === 0, issues };
}

/**
 * Evaluate a Stage 6.5 detail manifest against the four deterministic gates.
 */
export function evaluateDetailManifest(
  manifest: DetailManifest,
  options: DetailEvalOptions = {},
): DetailEvalResult {
  const validated = DetailManifestSchema.parse(manifest);
  const maxTriangles =
    options.maxTriangles ?? validated.maxAddedTriangles ?? DEFAULT_MAX_DETAIL_TRIANGLES;
  const totalTriangles = validated.items.reduce((sum, item) => sum + item.triangles, 0);

  const budgetIssues: string[] = [];
  if (totalTriangles > maxTriangles) {
    budgetIssues.push(
      `total triangles ${totalTriangles} exceed budget ${maxTriangles}`,
    );
  }

  const instancingIssues: string[] = [];
  for (const item of validated.items) {
    if (item.tier === "modular_relief" && item.instanceCount > 1) {
      if (!item.instanced) {
        instancingIssues.push(`${item.id}: modular_relief with ${item.instanceCount} instances must be instanced`);
      }
      if (item.castShadow) {
        instancingIssues.push(`${item.id}: modular_relief must have castShadow false`);
      }
    }
    if (item.tier === "plaque_decal" && item.castShadow) {
      instancingIssues.push(`${item.id}: plaque_decal must have castShadow false`);
    }
  }

  const groundingIssues: string[] = [];
  for (const item of validated.items) {
    if (item.referencePhotoIds.length === 0) {
      groundingIssues.push(`${item.id}: cites no referencePhotoIds`);
    }
    if (!item.verifiedAgainstRef) {
      groundingIssues.push(`${item.id}: verifiedAgainstRef is false`);
    }
  }

  const pathCheck = checkAssetPaths(validated, options.baseDir);

  const gates: DetailEvalGate[] = [
    {
      id: "D1_triangle_budget",
      passed: budgetIssues.length === 0,
      detail: `${totalTriangles} / ${maxTriangles} triangles`,
    },
    {
      id: "D2_instancing_and_shadow",
      passed: instancingIssues.length === 0,
      detail: instancingIssues.length === 0 ? "instancing and shadow rules satisfied" : instancingIssues.join("; "),
    },
    {
      id: "D3_reference_grounding",
      passed: groundingIssues.length === 0,
      detail: groundingIssues.length === 0 ? "all items grounded in reference photos" : groundingIssues.join("; "),
    },
    {
      id: "D4_asset_paths",
      passed: pathCheck.passed,
      detail: options.baseDir
        ? pathCheck.passed
          ? "all referenced assets exist"
          : pathCheck.issues.join("; ")
        : "skipped (no baseDir)",
    },
  ];
  const coverageIssues: string[] = [];
  if (validated.componentCoverage !== undefined || options.expectedPartIds !== undefined) {
    const expectedPartIds =
      options.expectedPartIds ??
      readMonumentPartIds(options.baseDir ?? DEFAULT_REPO_ROOT, validated.monument);
    const coverage = evaluateComponentCoverage(
      validated.monument,
      expectedPartIds,
      validated.componentCoverage ?? [],
      { requireAllAccepted: options.requireAllAccepted === true },
    );
    gates.push(...coverage.gates);
    coverageIssues.push(...coverage.issues);
  }
  const blockerIssues = checkBaseGeometryBlockers(validated);
  const hasEpistemic = validated.items.some((item) => item.epistemicProvenance !== undefined);
  const epistemicIssues = hasEpistemic ? checkEpistemicProvenance(validated) : [];
  const hasInstances = validated.items.some(
    (item) => item.template !== undefined || item.instances !== undefined,
  );
  const instanceIssues = hasInstances ? checkInstanceConsistency(validated) : [];
  gates.push(
    {
      id: "D6_no_base_geometry_blocker",
      passed: blockerIssues.length === 0,
      detail:
        blockerIssues.length === 0
          ? "no base-geometry blocker; Stage 6.5 may proceed"
          : blockerIssues.join("; "),
    },
    {
      id: "D7_epistemic_provenance",
      passed: epistemicIssues.length === 0,
      detail: !hasEpistemic
        ? "skipped (no epistemic provenance declared)"
        : epistemicIssues.length === 0
          ? "tier, Extended Matrix and CRMdig are consistent; no ai_detail on Hán-Nôm plaques"
          : epistemicIssues.join("; "),
    },
    {
      id: "D8_instance_consistency",
      passed: instanceIssues.length === 0,
      detail: !hasInstances
        ? "skipped (no parametric instances declared)"
        : instanceIssues.length === 0
          ? "instance counts, deviation forks and photo proofs are consistent"
          : instanceIssues.join("; "),
    },
  );
  const issues = [
    ...budgetIssues,
    ...instancingIssues,
    ...groundingIssues,
    ...pathCheck.issues,
    ...coverageIssues,
    ...blockerIssues,
    ...epistemicIssues,
    ...instanceIssues,
  ];
  return { ok: issues.length === 0, totalTriangles, gates, issues };
}
