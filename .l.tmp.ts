await import("dotenv/config");
const { draftCompanyPitch } = await import("./src/draft/pitch.ts");
const store = await import("./src/store.ts");
const { readCompanyData } = await import("./src/profiles.ts");
const p = "coretechmx-solutions"; const { company, facts } = await readCompanyData(p);
const jobs = await store.load(p);
for (const key of process.argv.slice(2)) {
  const job = jobs.find((j) => j.id.includes(key)); if (!job) { console.log("RESULT none", key); continue; }
  const t = Date.now();
  try { const d: any = await draftCompanyPitch(job, company, facts);
  console.log(`RESULT ${key} ${d.generatedBy} ${((Date.now() - t) / 1000).toFixed(0)}s\nSubject: ${d.subject}\n${d.emailBody.split("\n\nBest regards,")[0]}\n`);
  } catch (e) { console.log(`RESULT ${key} ERROR ${(e as Error).message}`); }
}
