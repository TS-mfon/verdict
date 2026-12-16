import fs from "node:fs/promises";
import path from "node:path";

const origin = (process.env.APP_ORIGIN || "https://verdict-markets.vercel.app").replace(/\/+$/, "");
const target = path.resolve("src/data/catalog-snapshot.json");

const response = await fetch(`${origin}/api/markets`, { signal: AbortSignal.timeout(90_000) });
if (!response.ok) throw new Error(`Catalog request failed with ${response.status}.`);
const rows: unknown = await response.json();
if (!Array.isArray(rows) || rows.length === 0) throw new Error("Refusing to write an empty catalog snapshot.");
await fs.writeFile(target, JSON.stringify(rows, null, 2) + "\n");
console.log(`Wrote ${rows.length} markets to ${path.relative(process.cwd(), target)}.`);
