import factsMarkdown from "../../data/facts.chua-mot-cot.md?raw";
import khueVanCacFactsMarkdown from "../../data/facts.khue-van-cac.md?raw";
import { ACTIVE_MONUMENT } from "@/lib/monument";

export type Fact = {
  id: string;
  vi: string;
  en: string;
  sourceIds: string[];
};

const FACT_HEAD = /^\s*-\s*\[(F\d+)\]/u;
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/u;
const SOURCES_OPEN = "(sources:";

type FactLineParts = { id: string; vi: string; en: string; sources: string };

/**
 * Linear-time equivalent of
 * `^\s*-\s*\[(F\d+)\](.*?)\|\|(.*?)\(sources:([^)]*)\)\s*$`.
 */
function parseFactLine(line: string): FactLineParts | null {
  const head = FACT_HEAD.exec(line);
  if (head === null) return null;
  const rest = line.slice(head[0].length);
  const sep = rest.indexOf("||");
  if (sep === -1) return null;
  const vi = rest.slice(0, sep);
  if (LINE_TERMINATOR.test(vi)) return null;
  const tail = rest.slice(sep + 2);
  const trimmed = tail.trimEnd();
  if (!trimmed.endsWith(")")) return null;
  const close = trimmed.length - 1;
  const previousClose = tail.lastIndexOf(")", close - 1);
  const open = tail.indexOf(SOURCES_OPEN, previousClose + 1);
  if (open === -1 || open + SOURCES_OPEN.length > close) return null;
  const en = tail.slice(0, open);
  if (LINE_TERMINATOR.test(en)) return null;
  return {
    id: head[1],
    vi,
    en,
    sources: tail.slice(open + SOURCES_OPEN.length, close),
  };
}

export function parseFacts(md: string): Fact[] {
  const facts: Fact[] = [];
  for (const line of md.split(/\r?\n/)) {
    const parts = parseFactLine(line);
    if (parts === null) continue;
    const { id, vi, en, sources } = parts;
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
