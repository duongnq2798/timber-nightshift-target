import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  classifyProvenance,
  summarizeProvenance,
  type Bilingual,
  type Param,
  type ProvenanceTier,
  type Source,
} from "./schema";
import {
  TIMBER_DATA_DIR,
  isMainModule,
  outDir,
  parseCliArgs,
} from "./paths";

export type ReportBuilding = {
  id: string;
  name: Bilingual;
  params: Record<string, Param>;
};

export type ProvenanceRow = {
  key: string;
  value: number;
  unit: string;
  status: string;
  tier: ProvenanceTier;
  sourceIds: string[];
  note?: Bilingual;
};

export type ParamDiff = {
  key: string;
  field: string;
  baseline: string;
  current: string;
};

function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

export function buildProvenanceRows(
  building: ReportBuilding,
): ProvenanceRow[] {
  return Object.entries(building.params).map(([key, param]) => ({
    key,
    value: param.value,
    unit: param.unit,
    status: param.status,
    tier: classifyProvenance(param),
    sourceIds: param.sourceIds,
    ...(param.note ? { note: param.note } : {}),
  }));
}

export function diffBuildings(
  baseline: ReportBuilding,
  current: ReportBuilding,
): ParamDiff[] {
  const diffs: ParamDiff[] = [];
  const keys = [
    ...new Set([
      ...Object.keys(baseline.params),
      ...Object.keys(current.params),
    ]),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const key of keys) {
    const base = baseline.params[key];
    const curr = current.params[key];
    if (!base) {
      diffs.push({
        key,
        field: "parameter",
        baseline: "(missing)",
        current: curr ? "present" : "(missing)",
      });
      continue;
    }
    if (!curr) {
      diffs.push({
        key,
        field: "parameter",
        baseline: "present",
        current: "(missing)",
      });
      continue;
    }
    if (base.value !== curr.value) {
      diffs.push({
        key,
        field: "value",
        baseline: String(base.value),
        current: String(curr.value),
      });
    }
    if (base.unit !== curr.unit) {
      diffs.push({
        key,
        field: "unit",
        baseline: base.unit,
        current: curr.unit,
      });
    }
    if (base.status !== curr.status) {
      diffs.push({
        key,
        field: "status",
        baseline: base.status,
        current: curr.status,
      });
    }
    const baseSources = [...base.sourceIds].sort((a, b) => a.localeCompare(b)).join(", ");
    const currSources = [...curr.sourceIds].sort((a, b) => a.localeCompare(b)).join(", ");
    if (baseSources !== currSources) {
      diffs.push({
        key,
        field: "sourceIds",
        baseline: baseSources,
        current: currSources,
      });
    }
  }

  return diffs;
}

export function renderDiff(
  baseline: ReportBuilding,
  current: ReportBuilding,
): string {
  const diffs = diffBuildings(baseline, current);
  const lines = [`## Diff vs baseline (${baseline.id})`, ""];
  if (diffs.length === 0) {
    lines.push("No differences from the baseline.");
    return lines.join("\n");
  }

  lines.push("| Parameter | Field | Baseline | Current |");
  lines.push("|---|---|---|---|");
  for (const diff of diffs) {
    lines.push(
      `| \`${diff.key}\` | ${diff.field} | ${escapeCell(diff.baseline)} | ${escapeCell(diff.current)} |`,
    );
  }
  return lines.join("\n");
}

export function renderProvenanceReport(input: {
  monument: { id: string; name: Bilingual };
  sources: Source[];
  building: ReportBuilding;
  baseline?: ReportBuilding | null;
}): string {
  const rows = buildProvenanceRows(input.building);
  const summary = summarizeProvenance(input.building);
  const lines: string[] = [];

  lines.push(
    `# Provenance report — ${input.monument.name.vi} (${input.monument.id})`,
  );
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push("| Tier | Count | Share |");
  lines.push("|---|---:|---:|");
  lines.push(
    `| sourced | ${summary.sourced} | ${summary.sourcedPercent.toFixed(1)}% |`,
  );
  lines.push(
    `| partial | ${summary.partial} | ${summary.partialPercent.toFixed(1)}% |`,
  );
  lines.push(
    `| estimated | ${summary.estimated} | ${summary.estimatedPercent.toFixed(1)}% |`,
  );
  lines.push(`| **total** | **${summary.total}** | **100.0%** |`);
  lines.push("");
  lines.push("## Parameters");
  lines.push("");
  lines.push(
    "| Parameter | Value | Unit | Schema status | Provenance tier | Sources | Missing / note |",
  );
  lines.push("|---|---:|---|---|---|---|---|");
  for (const row of rows) {
    const note = row.note
      ? `${row.note.vi} / ${row.note.en}`
      : row.tier === "partial"
        ? "Only one source — needs corroboration"
        : "";
    lines.push(
      `| \`${row.key}\` | ${row.value} | ${row.unit} | ${row.status} | ${row.tier} | ${row.sourceIds.join(", ")} | ${escapeCell(note)} |`,
    );
  }
  lines.push("");
  lines.push("## Remaining gaps");
  lines.push("");
  const gaps = rows.filter((row) => row.tier !== "sourced");
  if (gaps.length === 0) {
    lines.push(
      "All parameters are sourced with at least two independent sources.",
    );
  } else {
    lines.push("| Parameter | Tier | What is still missing |");
    lines.push("|---|---|---|");
    for (const row of gaps) {
      const missing =
        row.tier === "estimated"
          ? row.note
            ? `${row.note.vi} (${row.note.en})`
            : "No measured value in sources; needs field measurement or archival drawing."
          : `Only ${row.sourceIds.length} source (${row.sourceIds.join(", ")}); needs a second independent source.`;
      lines.push(
        `| \`${row.key}\` | ${row.tier} | ${escapeCell(missing)} |`,
      );
    }
  }
  lines.push("");
  lines.push("## Sources");
  lines.push("");
  lines.push("| Source id | Title | Publisher | Date | URL |");
  lines.push("|---|---|---|---|---|");
  for (const source of input.sources) {
    lines.push(
      `| \`${source.id}\` | ${escapeCell(source.title)} | ${escapeCell(source.publisher)} | ${source.date ?? "—"} | ${source.url} |`,
    );
  }

  if (input.baseline) {
    lines.push("");
    lines.push(renderDiff(input.baseline, input.building));
  }

  return lines.join("\n");
}

export async function loadBaselineBuilding(
  monumentId: string,
): Promise<ReportBuilding | null> {
  try {
    const raw = await readFile(
      path.join(TIMBER_DATA_DIR, `${monumentId}.json`),
      "utf8",
    );
    return JSON.parse(raw) as ReportBuilding;
  } catch {
    return null;
  }
}

export async function reportMonument(monument: string): Promise<void> {
  const dir = outDir(monument);
  const building = JSON.parse(
    await readFile(path.join(dir, `${monument}.json`), "utf8"),
  ) as ReportBuilding;
  const summary = summarizeProvenance(building);

  console.log(
    `[report] ${monument}: ${summary.total} params — sourced ${summary.sourced} (${summary.sourcedPercent.toFixed(1)}%), partial ${summary.partial} (${summary.partialPercent.toFixed(1)}%), estimated ${summary.estimated} (${summary.estimatedPercent.toFixed(1)}%)`,
  );
  for (const row of buildProvenanceRows(building)) {
    console.log(
      `  ${row.tier.padEnd(9)} ${row.key}: ${row.value} ${row.unit} [${row.sourceIds.join(", ")}]`,
    );
  }

  const baseline = await loadBaselineBuilding(monument);
  if (baseline) {
    const diffs = diffBuildings(baseline, building);
    if (diffs.length === 0) {
      console.log("[report] No differences vs timber/data baseline.");
    } else {
      console.log(
        `[report] Diff vs timber/data/${monument}.json: ${diffs.length} change(s)`,
      );
      for (const diff of diffs) {
        console.log(
          `  ${diff.key} ${diff.field}: ${diff.baseline} -> ${diff.current}`,
        );
      }
    }
  }
}

async function main(): Promise<void> {
  const options = parseCliArgs();
  if (options.help) {
    console.log("Usage: tsx src/report.ts --monument <id>");
    return;
  }
  await reportMonument(options.monument);
}

if (isMainModule(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(
      `[report] ERROR: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  });
}
