import { useState } from "react";
import { api } from "../api";
import { useToast } from "./Toast";
import { WorkPreferences } from "./WorkPreferences";

/**
 * First run: nothing works without a CV, so this is the whole screen until one is uploaded.
 * Upload → set where you can work → the first fetch runs, and the dashboard fills with matches.
 */
export function Onboarding({ onDone }: { onDone?: () => void }) {
  const { toast } = useToast();
  const [stage, setStage] = useState<"upload" | "uploading" | "fetching" | "done">("upload");

  const upload = async (file: File) => {
    setStage("uploading");
    try {
      await api.addResume(file);
      toast("CV read. Finding jobs that match it…", "success");
      setStage("fetching");
      try {
        const result = await api.triggerAutoFetch();
        toast(`Found ${result.added} new jobs.`, "success");
      } catch (err) {
        toast((err as Error).message || "The first search failed; use Fetch New Jobs to retry.", "error");
      }
      setStage("done");
      onDone?.();
    } catch (err) {
      toast((err as Error).message || "Could not read that file", "error");
      setStage("upload");
    }
  };

  const busy = stage === "uploading" || stage === "fetching";

  return (
    <div className="max-w-2xl mx-auto space-y-5 py-6">
      <div className="p-8 rounded-3xl bg-white border border-slate-200/90 shadow-xl shadow-indigo-100/30 space-y-5">
        <div>
          <h1 className="text-2xl font-black tracking-tight text-slate-900">Start with your CV</h1>
          <p className="text-sm text-slate-600 mt-1.5">
            joblio reads it, finds openings that match your skills, and checks them again every morning. You pick
            the jobs; it writes each letter from that job's description, and nothing is sent until you review it.
          </p>
        </div>

        <ol className="space-y-2 text-sm text-slate-700">
          <li className={stage === "upload" || stage === "uploading" ? "font-bold text-indigo-700" : "text-slate-400"}>
            1. Upload your CV (PDF or Word)
          </li>
          <li className={stage === "fetching" ? "font-bold text-indigo-700" : "text-slate-400"}>
            2. joblio searches the job boards for matches
          </li>
          <li className="text-slate-400">3. You choose jobs and review each letter</li>
        </ol>

        <label
          className={`flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed px-6 py-10 text-center transition-colors ${
            busy ? "border-slate-200 bg-slate-50" : "border-indigo-300 bg-indigo-50/40 hover:bg-indigo-50 cursor-pointer"
          }`}
        >
          <span className="text-sm font-black text-indigo-700">
            {stage === "uploading" ? "Reading your CV…" : stage === "fetching" ? "Searching for jobs… (about a minute)" : "Choose your CV file"}
          </span>
          <span className="text-xs text-slate-500">PDF or .docx</span>
          <input
            type="file"
            accept=".pdf,.docx"
            className="hidden"
            disabled={busy}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void upload(f);
            }}
          />
        </label>
      </div>

      <WorkPreferences />
    </div>
  );
}
