/**
 * Closed-loop escalation router for the Timber v5.0 pipeline (Track 7:
 * SeeFixBench / BrepRevise / CADFather / WorldSearcher).
 *
 * Deterministically classifies a failure observed at one stage into the
 * earliest stage that can actually fix it, builds a typed Stage 3 CAD rebuild
 * request with localized patch guards, and detects defect-fingerprint cycles
 * so an identical no-op patch halts as `blocked_oscillation` instead of
 * looping.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  COMPONENT_CATEGORY_CHECKLISTS,
  ComponentAuditRecordSchema,
  STRUCTURAL_CATEGORY_CHECKS,
  TEXTURE_CATEGORY_CHECKS,
  type ComponentAuditRecord,
} from "./detail/checklist.js";

/** Escalation targets in routing-priority order. */
export const DEFECT_ESCALATION_TARGETS = [
  "stage0_reresearch",
  "stage3_cad_rebuild",
  "stage5_retexture",
  "stage65_detail",
] as const;

export type DefectEscalationTarget = (typeof DEFECT_ESCALATION_TARGETS)[number];

export const DefectEscalationTargetSchema = z.enum(DEFECT_ESCALATION_TARGETS);

/** Routing priority of each target (lower runs first). */
export const ESCALATION_PRIORITY: Readonly<Record<DefectEscalationTarget, number>> = {
  stage0_reresearch: 1,
  stage3_cad_rebuild: 2,
  stage5_retexture: 3,
  stage65_detail: 4,
};

/** Category checklist items whose failure is a base-geometry defect. */
export { STRUCTURAL_CATEGORY_CHECKS, TEXTURE_CATEGORY_CHECKS };

/** Kinds of base-geometry defects a Stage 3 rebuild can fix. */
export const CAD_DEFECT_KINDS = [
  "flat_eave",
  "zero_roof_sag",
  "asymmetry",
  "proportion_out_of_bounds",
  "silhouette_mismatch",
  "cad_alignment_and_contacts",
] as const;

export type CadDefectKind = (typeof CAD_DEFECT_KINDS)[number];

export const CadDefectKindSchema = z.enum(CAD_DEFECT_KINDS);

/** One part-level defect routed into a Stage 3 rebuild. */
export const CadRebuildPartDefectSchema = z.object({
  partId: z.string().min(1),
  kind: CadDefectKindSchema,
  detail: z.string().min(1),
  suspectedParameters: z.array(z.string().min(1)).default([]),
  /** Files the rebuild patch may touch; empty means the CAD sources only. */
  allowedFiles: z.array(z.string().min(1)).default([]),
});

export type CadRebuildPartDefect = z.infer<typeof CadRebuildPartDefectSchema>;

/** Typed Stage 3 rebuild request handed to the CAD repair loop. */
export const CadRebuildRequestSchema = z.object({
  escalationId: z.string().min(1),
  monument: z.string().min(1),
  triggeredByStage: z.string().min(1),
  /** sha256 over the sorted defect signatures; drives the cycle detector. */
  fingerprint: z.string().length(64),
  partDefects: z.array(CadRebuildPartDefectSchema).min(1),
  /** Sourced parameter names that no patch may change. */
  immutableDatumNames: z.array(z.string().min(1)).default([]),
  /** Keep Stage 6 Meshy sculpts across the rebuild when they still apply. */
  preserveMeshyCache: z.boolean().default(false),
});

export type CadRebuildRequest = z.infer<typeof CadRebuildRequestSchema>;

/** Lifecycle outcome of one escalation record. */
export const ESCALATION_OUTCOMES = [
  "routed",
  "resolved",
  "regression_reverted",
  "blocked_oscillation",
  "budget_exhausted",
] as const;

export type EscalationOutcome = (typeof ESCALATION_OUTCOMES)[number];

export const EscalationOutcomeSchema = z.enum(ESCALATION_OUTCOMES);

export const EscalationRecordSchema = z.object({
  escalationId: z.string().min(1),
  monument: z.string().min(1),
  target: DefectEscalationTargetSchema,
  triggeredByStage: z.string().min(1),
  fingerprint: z.string().length(64),
  createdAt: z.string().min(1),
  outcome: EscalationOutcomeSchema,
  detail: z.string().min(1),
  request: CadRebuildRequestSchema.optional(),
});

export type EscalationRecord = z.infer<typeof EscalationRecordSchema>;

/** What the router decided for one escalation. */
export interface EscalationDecision {
  target: DefectEscalationTarget;
  request: CadRebuildRequest | null;
  blocked: boolean;
  reason: string;
}

/** Raw evidence the router classifies. */
export interface EscalationSource {
  monument: string;
  triggeredByStage: string;
  /** Structured defects (Stage 3.5 silhouette gate and friends). */
  partDefects?: readonly CadRebuildPartDefect[];
  /** C1 photo insufficiency observed by the reporting stage. */
  researchGap?: { partId: string; reason: string };
  /** Coverage records carrying C1..C6 verdicts and category checks. */
  coverageRecords?: readonly ComponentAuditRecord[];
}

const STRUCTURAL_CRITERIA = new Set(["C2_silhouette_fidelity", "C5_cad_alignment_and_contacts"]);

/** Fingerprint a defect set: sha256 over sorted `partId|kind|detail` lines. */
export function defectFingerprint(defects: readonly CadRebuildPartDefect[]): string {
  const lines = defects
    .map((defect) => `${defect.partId}|${defect.kind}|${defect.detail}`)
    .sort((a, b) => {
      // Code-unit order, identical to the default sort, but explicit.
      if (a === b) return 0;
      return a < b ? -1 : 1;
    });
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

function recordDefects(record: ComponentAuditRecord): CadRebuildPartDefect[] {
  const defects: CadRebuildPartDefect[] = [];
  for (const criterion of record.criteria) {
    if (criterion.status === "fail" && STRUCTURAL_CRITERIA.has(criterion.criterion)) {
      defects.push({
        partId: record.partId,
        kind: "cad_alignment_and_contacts",
        detail: `${criterion.criterion} failed: ${criterion.evidence}`,
        suspectedParameters: [],
        allowedFiles: [],
      });
    }
  }
  for (const check of record.categoryChecks ?? []) {
    if (check.status === "fail" && STRUCTURAL_CATEGORY_CHECKS.has(check.item)) {
      defects.push({
        partId: record.partId,
        kind: "silhouette_mismatch",
        detail: `structural category check "${check.item}" failed: ${check.note}`,
        suspectedParameters: [],
        allowedFiles: [],
      });
    }
  }
  return defects;
}

/** Extract the base-geometry defects from coverage records (D6 wiring). */
export function defectsFromCoverageRecords(
  records: readonly ComponentAuditRecord[],
): CadRebuildPartDefect[] {
  return records.flatMap(recordDefects);
}

/** True when any record fails C1 (photo insufficiency → re-research first). */
function needsReResearch(records: readonly ComponentAuditRecord[]): boolean {
  return records.some((record) =>
    record.criteria.some(
      (criterion) => criterion.criterion === "C1_photo_sufficiency" && criterion.status === "fail",
    ),
  );
}

function needsRetexture(records: readonly ComponentAuditRecord[]): boolean {
  return records.some((record) =>
    record.criteria.some(
      (criterion) =>
        criterion.criterion === "C3_surface_relief_and_patina" && criterion.status === "fail",
    ),
  );
}

/**
 * Deterministically classify one escalation source into its routing target.
 *
 * Priority: C1 failure → `stage0_reresearch`; structural defects (explicit
 * part defects, C2/C5 failures, structural category checks) →
 * `stage3_cad_rebuild`; C3 failure → `stage5_retexture`; otherwise the missing
 * craft detail is Stage 6.5 work → `stage65_detail`.
 *
 * @param source - Stage, defects and coverage records observed.
 * @param options - `seenFingerprints` for cycle detection and `escalationId`.
 * @returns The routing decision, with the rebuild request when routed to 3.
 */
export function classifyEscalation(
  source: EscalationSource,
  options: { escalationId?: string; seenFingerprints?: ReadonlySet<string> } = {},
): EscalationDecision {
  const defects = [
    ...(source.partDefects ?? []).map((defect) => ({
      ...defect,
      suspectedParameters: defect.suspectedParameters ?? [],
      allowedFiles: defect.allowedFiles ?? [],
    })),
    ...(source.coverageRecords ?? []).flatMap(recordDefects),
  ];
  const fingerprint = defectFingerprint(defects);
  if ((options.seenFingerprints ?? new Set()).has(fingerprint)) {
    return {
      target: "stage3_cad_rebuild",
      request: null,
      blocked: true,
      reason: `defect fingerprint ${fingerprint.slice(0, 12)} already escalated; no-op patch halted`,
    };
  }
  const records = source.coverageRecords ?? [];
  if (source.researchGap !== undefined || (records.length > 0 && needsReResearch(records))) {
    return {
      target: "stage0_reresearch",
      request: null,
      blocked: false,
      reason:
        source.researchGap !== undefined
          ? `C1 photo insufficiency on ${source.researchGap.partId}: ${source.researchGap.reason}`
          : "C1_photo_sufficiency failed; re-research the part before any rebuild",
    };
  }
  if (defects.length > 0) {
    const request: CadRebuildRequest = {
      escalationId: options.escalationId ?? `esc-${fingerprint.slice(0, 12)}`,
      monument: source.monument,
      triggeredByStage: source.triggeredByStage,
      fingerprint,
      partDefects: defects.map((defect) => CadRebuildPartDefectSchema.parse(defect)),
      immutableDatumNames: [],
      preserveMeshyCache: true,
    };
    return {
      target: "stage3_cad_rebuild",
      request,
      blocked: false,
      reason: `${defects.length} base-geometry defect(s); rebuild Stage 3 CAD`,
    };
  }
  if (records.length > 0 && needsRetexture(records)) {
    return {
      target: "stage5_retexture",
      request: null,
      blocked: false,
      reason: "C3_surface_relief_and_patina failed; retexture Stage 5",
    };
  }
  return {
    target: "stage65_detail",
    request: null,
    blocked: false,
    reason: "no base-geometry blocker; the gap is Stage 6.5 craft detail",
  };
}

/** All category checklist items, split by kind (exported for tests/CLI docs). */
export function categoryCheckKinds(): {
  structural: string[];
  texture: string[];
  unclassified: string[];
} {
  const structural: string[] = [];
  const texture: string[] = [];
  const unclassified: string[] = [];
  for (const items of Object.values(COMPONENT_CATEGORY_CHECKLISTS)) {
    for (const item of items) {
      if (STRUCTURAL_CATEGORY_CHECKS.has(item)) structural.push(item);
      else if (TEXTURE_CATEGORY_CHECKS.has(item)) texture.push(item);
      else unclassified.push(item);
    }
  }
  return { structural, texture, unclassified };
}

/** Re-export for callers that compose coverage records into escalations. */
export { ComponentAuditRecordSchema };
