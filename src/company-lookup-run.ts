import { writeFile } from "node:fs/promises";
import { enrichCompanies } from "./company-enrich.js";

/** Manual run: tsx src/company-lookup-run.ts <report.json> [--limit N] [--dry] */
async function main(): Promise<void> {
  const reportPath = process.argv[2];
  if (!reportPath) throw new Error("usage: tsx src/company-lookup-run.ts <report.json> [--limit N] [--dry]");
  const limitIndex = process.argv.indexOf("--limit");
  const result = await enrichCompanies({
    save: !process.argv.includes("--dry"),
    ...(limitIndex > 0 ? { limit: Number(process.argv[limitIndex + 1]) } : {}),
  });
  const hit = result.companies.filter((c) => c.found);
  console.log(`${result.jobsWithoutEmail} jobs, ${result.companies.length} companies, site found ${hit.length}, saved on ${result.saved} jobs`);
  await writeFile(reportPath, JSON.stringify(result.companies, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
