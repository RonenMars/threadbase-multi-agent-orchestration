// Reads a credential-proxy recording (record mode, one JSON line per request) and prints the smallest allowlist change
// that would let every recorded request through, each entry with the requests that needed it. It changes no code.
// Usage: npx tsx src/generic/permissions/e0/record-allowlist.ts <recording.jsonl>
import fs from "node:fs";

/** Where each rule's entry goes in credential-proxy.ts. */
const PLACE: Record<string, string> = {
  top: "TOP (top-level key)", tool: "TOOL (tool key)", "tool.type": 'tool type (only "custom" today)',
  "block.type": "BLOCKS (content block type)", "source.type": "SOURCES (image or document source type)", source: "SOURCE_KEYS (source key)",
};
interface Rec { method: string; path: string; refused?: [string, string][]; proxy: number | "forwarded" }

export function allowlistDiff(recording: string): string {
  const recs = recording.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Rec);
  const need = new Map<string, string[]>(); // "rule\0value" -> requests, in recording order
  const stopped: string[] = [];
  recs.forEach((r, i) => {
    const id = `#${i + 1} ${r.method} ${r.path}`;
    if (r.proxy !== "forwarded") stopped.push(`  - ${id}: ${r.proxy}`);
    for (const [rule, value] of r.refused ?? []) { const k = `${rule}\0${value}`; need.set(k, [...(need.get(k) ?? []), id]); }
  });
  const entries = (rule: string) => [...need].filter(([k]) => k.split("\0")[0] === rule).map(([k, ids]) => [k.split("\0")[1], ids.join(", ")]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const out: string[] = [];
  const section = (title: string, lines: string[]) => { if (lines.length) out.push(title, ...lines); };
  section("anthropic-beta values to add to BETAS:", entries("anthropic-beta").map(([v, ids]) => `  + ${JSON.stringify(v)}  needed by ${ids}`));
  section("body keys or values to allow:", Object.keys(PLACE).flatMap((rule) => entries(rule).map(([v, ids]) => `  + ${PLACE[rule]} ${JSON.stringify(v)}  needed by ${ids}`)));
  section("not proposed (structure, not an allowlist entry):", entries("shape").map(([v, ids]) => `  - ${JSON.stringify(v)}  ${ids}`));
  section("refused by the proxy itself in record mode too (route, token and limit rules are not relaxed):", stopped);
  return out.length ? out.join("\n") + "\n" : `nothing to add: the current rules allow every recorded request (${recs.length})\n`;
}

if (require.main === module) process.stdout.write(allowlistDiff(fs.readFileSync(process.argv[2], "utf8")));
