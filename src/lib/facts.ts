import factsMarkdown from "../../data/facts.chua-mot-cot.md?raw";
import khueVanCacFactsMarkdown from "../../data/facts.khue-van-cac.md?raw";
import { ACTIVE_MONUMENT } from "@/lib/monument";

export type Fact = {
  id: string;
  vi: string;
  en: string;
  sourceIds: string[];
};

const FACT_LINE =
  /^\s*-\s*\[(F\d+)\](.*?)\|\|(.*?)\(sources:([^)]*)\)\s*$/u;

export function parseFacts(md: string): Fact[] {
  const facts: Fact[] = [];
  for (const line of md.split(/\r?\n/)) {
    const match = FACT_LINE.exec(line);
    if (match === null) continue;
    const [, id, vi, en, sources] = match;
    facts.push({
      id,
      vi: vi.trim(),
      en: en.trim(),
      sourceIds: sources
        .split(",")
        .map((source) => source.trim())
        .filter((source) => source.length > 0),
    });
  }
  return facts;
}

/**
 * Raw fact sheets keyed by monument id. Wave 2 adds a monument by importing
 * its `data/facts.<id>.md?raw` and listing it here.
 */
const RAW_FACTS: Readonly<Record<string, string>> = {
  "chua-mot-cot": factsMarkdown,
  "khue-van-cac": khueVanCacFactsMarkdown,
};

const factsCache = new Map<string, Fact[]>();
const factsByIdCache = new Map<string, Map<string, Fact>>();

export function getFacts(monumentId: string = ACTIVE_MONUMENT.id): Fact[] {
  const cached = factsCache.get(monumentId);
  if (cached !== undefined) {
    return cached;
  }
  const md = RAW_FACTS[monumentId];
  if (md === undefined) {
    return [];
  }
  const facts = parseFacts(md);
  factsCache.set(monumentId, facts);
  return facts;
}

export function getFact(
  id: string,
  monumentId: string = ACTIVE_MONUMENT.id,
): Fact | undefined {
  let byId = factsByIdCache.get(monumentId);
  if (byId === undefined) {
    byId = new Map(getFacts(monumentId).map((fact) => [fact.id, fact]));
    factsByIdCache.set(monumentId, byId);
  }
  return byId.get(id);
}
