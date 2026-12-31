/**
 * Known-answer check for memory search (TK-177).
 *
 *   bun run scripts/search-eval.ts <questions.json>
 *
 * Each question is { p: project, q: query, a: text the right entry contains,
 * k?: 1 for a keyword query }. Prints the rank of the right entry. Reads the
 * live store and changes nothing. Keep the question file out of this repo: it
 * quotes private project memory.
 */
import { readFileSync } from "fs";
import { searchMemory } from "../src/lib/memory";
import { getHivePaths } from "../src/lib/paths";

type Question = { p: string; q: string; a: string; k?: number };

const file = process.argv[2];
if (!file) {
  console.error("Usage: bun run scripts/search-eval.ts <questions.json>");
  process.exit(1);
}

const paths = getHivePaths();
const groups: Record<string, number[]> = { plain: [], keyword: [] };

for (const { p, q, a, k } of JSON.parse(readFileSync(file, "utf-8")) as Question[]) {
  const { results } = await searchMemory(paths, p, q, { topK: 100_000, floor: 0, noBump: true });
  const rank = results.findIndex((r) => r.entry.includes(a)) + 1;
  groups[k ? "keyword" : "plain"]!.push(rank || Infinity);
  console.log(`${String(rank || "none").padStart(5)}  ${p.padEnd(10)} ${q}`);
}

for (const [name, ranks] of Object.entries(groups)) {
  if (ranks.length === 0) continue;
  const within = (n: number) => ranks.filter((r) => r <= n).length;
  const mrr = ranks.reduce((sum, r) => sum + 1 / r, 0) / ranks.length;
  console.log(`${name}: first ${within(1)}, top 3 ${within(3)}, top 10 ${within(10)} of ${ranks.length}; MRR ${mrr.toFixed(2)}`);
}
