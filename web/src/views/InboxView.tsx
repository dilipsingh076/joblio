import { useState, useEffect } from "react";
import { api, type Job, type Health, type FollowUps } from "../api";
import { useToast } from "../components/Toast";

interface InboxViewProps {
  jobs: Job[];
  health?: Health;
  onRefresh: () => void;
}

export function InboxView({ jobs, health, onRefresh }: InboxViewProps) {
  const { toast } = useToast();
  const [scanning, setScanning] = useState(false);
  const [followUps, setFollowUps] = useState<FollowUps | null>(null);
  const [sendingFollowUps, setSendingFollowUps] = useState(false);
  const [dryRunFollowUps, setDryRunFollowUps] = useState(false);

  // Recruiter Reply Assistant state
  const repliedJobs = jobs.filter((j) => j.status === "REPLIED");
  const emailJobs = jobs.filter((j) => !!j.contactEmail);
  const [selectedJobId, setSelectedJobId] = useState<string>(
    repliedJobs[0]?.id || emailJobs[0]?.id || ""
  );
  const [question, setQuestion] = useState("");
  const [replySubject, setReplySubject] = useState("");
  const [replyBody, setReplyBody] = useState("");
  const [draftingReply, setDraftingReply] = useState(false);

  const bouncedJobs = jobs.filter((j) => !!j.bouncedAt);

  const loadFollowUps = async () => {
    try {
      const data = await api.followUps();
      setFollowUps(data);
    } catch {
      // Ignored
    }
  };

  useEffect(() => {
    void loadFollowUps();
  }, []);

  // Sync default job id if not set
  useEffect(() => {
    if (!selectedJobId && (repliedJobs[0] || emailJobs[0])) {
      setSelectedJobId((repliedJobs[0] || emailJobs[0])!.id);
    }
  }, [repliedJobs, emailJobs, selectedJobId]);

  const handleScanInbox = async () => {
    setScanning(true);
    try {
      const res = await api.scanInbox(30);
      toast(`Scanned ${res.scanned} message envelopes! Found ${res.replies.length} replies, ${res.bounces.length} bounces.`, "success");
      onRefresh();
      void loadFollowUps();
    } catch (err) {
      toast((err as Error).message || "Inbox scan failed", "error");
    } finally {
      setScanning(false);
    }
  };

  const handleDraftReply = async () => {
    if (!selectedJobId) {
      toast("Please select a job/application first", "error");
      return;
    }
    if (!question.trim()) {
      toast("Please paste or type the recruiter's question", "error");
      return;
    }

    setDraftingReply(true);
    try {
      const res = await api.draftReply(selectedJobId, question.trim());
      setReplySubject(res.subject);
      setReplyBody(res.body);
      toast("Reply drafted with Ollama using your standing profile answers!", "success");
    } catch (err) {
      toast((err as Error).message || "Failed to draft reply", "error");
    } finally {
      setDraftingReply(false);
    }
  };

  const handleSendFollowUps = async () => {
    if (!followUps?.due || followUps.due.length === 0) return;
    setSendingFollowUps(true);
    try {
      await api.sendFollowUps(dryRunFollowUps);
      toast(dryRunFollowUps ? "Follow-up dry run generated!" : "Sent follow-up nudges!", "success");
      onRefresh();
      void loadFollowUps();
    } catch (err) {
      toast((err as Error).message || "Failed to send follow-ups", "error");
    } finally {
      setSendingFollowUps(false);
    }
  };

  const selectedJob = jobs.find((j) => j.id === selectedJobId);

  return (
    <div className="space-y-6 animate-fade-in">
      {/* Header & Scan Action */}
      <div className="p-6 rounded-3xl bg-white border border-slate-200/80 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-5">
        <div>
          <div className="flex items-center gap-2.5 flex-wrap">
            <span className="text-xl">📬</span>
            <h1 className="text-2xl font-black text-slate-900 tracking-tight">
              Inbox & Recruiter Response Center
            </h1>
            <span className="px-3 py-1 rounded-full text-xs font-black bg-purple-50 text-purple-700 border border-purple-200 shadow-xs">
              IMAP Connected
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            Tracks email envelopes for replies, bounce notices, and drafts grounded recruiter responses with Ollama.
          </p>
        </div>

        <button
          type="button"
          onClick={handleScanInbox}
          disabled={scanning}
          className="px-5 py-2.5 rounded-2xl bg-gradient-to-r from-violet-600 to-indigo-600 hover:from-violet-500 hover:to-indigo-500 text-white text-xs font-black shadow-md shadow-purple-500/20 disabled:opacity-50 transition-all flex items-center gap-2 hover:scale-[1.02] active:scale-[0.98] cursor-pointer"
        >
          <svg className={`w-4 h-4 ${scanning ? "animate-spin" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
          </svg>
          <span>{scanning ? "Reading Mailbox..." : "Scan Mailbox for Replies"}</span>
        </button>
      </div>

      {/* AI Recruiter Reply Assistant Card */}
      <div className="p-6 rounded-3xl bg-white border border-indigo-100 shadow-sm space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5">
              <span className="text-lg">🤖</span>
              <h2 className="text-base font-black text-slate-900">
                AI Recruiter Reply Assistant
              </h2>
              <span className="px-2.5 py-0.5 rounded-lg text-[10px] font-black bg-indigo-50 text-indigo-700 border border-indigo-200 uppercase tracking-wider">
                Grounded on Answers.md
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-1">
              Got a screening question from a recruiter? Ollama ({health?.ollama?.model || "llama3.2:latest"}) drafts an exact reply citing your real notice period, visa status, and availability.
            </p>
          </div>

          <div className="w-full sm:w-72">
            <label className="block text-[11px] font-bold text-slate-600 mb-1">
              Select Job / Opening:
            </label>
            <select
              value={selectedJobId}
              onChange={(e) => setSelectedJobId(e.target.value)}
              className="w-full px-3.5 py-2 rounded-xl border border-slate-200 bg-white text-slate-900 text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-indigo-500 shadow-xs cursor-pointer"
            >
              {emailJobs.map((j) => (
                <option key={j.id} value={j.id}>
                  {j.company} — {j.role}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Question Prompt Area */}
        <div className="space-y-2">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <label className="block text-xs font-bold text-slate-700">
              Recruiter's Question or Inquiry:
            </label>
            <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
              <span>Quick templates:</span>
              <button
                type="button"
                onClick={() => setQuestion("What is your current notice period and when could you join?")}
                className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-medium transition-colors border border-slate-200 cursor-pointer"
              >
                Notice Period
              </button>
              <button
                type="button"
                onClick={() => setQuestion("Are you open to relocation or remote work?")}
                className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-medium transition-colors border border-slate-200 cursor-pointer"
              >
                Relocation / Remote
              </button>
              <button
                type="button"
                onClick={() => setQuestion("What are your salary expectations?")}
                className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-medium transition-colors border border-slate-200 cursor-pointer"
              >
                Salary
              </button>
            </div>
          </div>

          <textarea
            rows={2}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Paste recruiter's question here (e.g. 'Can you confirm your notice period and if you require sponsorship?')..."
            className="w-full p-3.5 rounded-2xl border border-slate-200 bg-white text-slate-900 text-xs leading-relaxed focus:outline-none focus:ring-2 focus:ring-indigo-500 font-sans resize-none shadow-xs"
          />

          <div className="flex justify-end">
            <button
              type="button"
              onClick={handleDraftReply}
              disabled={draftingReply || !question.trim()}
              className="px-5 py-2.5 rounded-2xl bg-gradient-to-r from-indigo-600 to-violet-600 hover:from-indigo-500 hover:to-violet-500 text-white text-xs font-black shadow-md shadow-indigo-500/20 disabled:opacity-50 transition-all flex items-center gap-2 hover:scale-[1.02] active:scale-[0.98] cursor-pointer"
            >
              {draftingReply ? (
                <>
                  <svg className="w-3.5 h-3.5 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                  <span>Drafting with Ollama...</span>
                </>
              ) : (
                <>
                  <span>⚡</span>
                  <span>Draft Grounded Reply</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Render Generated Response */}
        {replyBody && (
          <div className="mt-4 p-5 rounded-2xl bg-slate-50 border border-indigo-200 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-black text-indigo-700">
                Generated Response Ready:
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard.writeText(replyBody);
                    toast("Reply body copied to clipboard!", "success");
                  }}
                  className="px-3 py-1 rounded-xl text-xs font-bold bg-white hover:bg-slate-100 text-slate-700 transition-colors border border-slate-200 shadow-xs cursor-pointer"
                >
                  Copy Text
                </button>
                {selectedJob?.contactEmail && (
                  <a
                    href={`mailto:${encodeURIComponent(selectedJob.contactEmail)}?subject=${encodeURIComponent(replySubject)}&body=${encodeURIComponent(replyBody)}`}
                    className="px-4 py-1.5 rounded-xl text-xs font-black bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white shadow-md shadow-emerald-500/20"
                  >
                    Open in Mail App ✉️
                  </a>
                )}
              </div>
            </div>

            <div>
              <span className="text-[11px] font-bold text-slate-500">Subject: </span>
              <span className="text-xs font-bold text-slate-900">
                {replySubject}
              </span>
            </div>

            <div className="p-4 rounded-xl bg-white text-xs text-slate-800 whitespace-pre-wrap leading-relaxed border border-slate-200 font-sans shadow-xs">
              {replyBody}
            </div>
          </div>
        )}
      </div>

      {/* Recruiter Replies Section */}
      <div className="p-6 rounded-3xl bg-white border border-slate-200/80 shadow-sm space-y-4">
        <h2 className="text-base font-black text-slate-900 flex items-center gap-2">
          <span>Recruiter Replies Detected</span>
          <span className="px-2.5 py-0.5 rounded-full text-xs font-black bg-emerald-50 text-emerald-700 border border-emerald-200">
            {repliedJobs.length}
          </span>
        </h2>

        {repliedJobs.length === 0 ? (
          <div className="p-12 text-center rounded-3xl bg-slate-50 border border-slate-200 space-y-2 text-xs text-slate-500">
            <p className="font-bold text-slate-900 text-base">No replies recorded yet</p>
            <p>Click "Scan Mailbox for Replies" above to sync incoming replies from recruiters.</p>
          </div>
        ) : (
          <div className="space-y-3.5">
            {repliedJobs.map((job) => (
              <div
                key={job.id}
                className="p-5 rounded-3xl border border-emerald-200 bg-emerald-50/40 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4"
              >
                <div>
                  <div className="font-extrabold text-sm text-slate-900">
                    {job.company} · {job.role}
                  </div>
                  <div className="text-xs text-emerald-700 font-mono mt-0.5 font-bold">
                    From: {job.contactEmail}
                  </div>
                </div>
                <div className="flex items-center gap-2.5">
                  <span className="text-xs text-slate-500 font-mono">
                    {job.repliedAt ? new Date(job.repliedAt).toLocaleDateString() : "Recently"}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedJobId(job.id);
                      setQuestion("");
                      toast(`Selected ${job.company} for reply drafting`, "info");
                    }}
                    className="px-4 py-2 rounded-xl text-xs font-black bg-gradient-to-r from-indigo-600 to-violet-600 hover:from-indigo-500 hover:to-violet-500 text-white shadow-md shadow-indigo-500/20 cursor-pointer"
                  >
                    Draft AI Reply
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Follow-up Nudges Due */}
      <div className="p-6 rounded-3xl bg-white border border-slate-200/80 shadow-sm space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-black text-slate-900 flex items-center gap-2">
              <span>Follow-up Nudges Due (&gt; 7 Days Silent)</span>
              <span className="px-2.5 py-0.5 rounded-full text-xs font-black bg-amber-50 text-amber-700 border border-amber-200">
                {followUps?.due?.length || 0}
              </span>
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Polite follow-up letters sent after 7 days of silence from recruiters.
            </p>
          </div>

          {followUps?.due && followUps.due.length > 0 && (
            <div className="flex items-center gap-3">
              <label className="flex items-center gap-1.5 text-xs text-slate-600 hover:text-slate-900 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={dryRunFollowUps}
                  onChange={(e) => setDryRunFollowUps(e.target.checked)}
                  className="rounded text-indigo-600 focus:ring-indigo-500"
                />
                <span className="font-semibold">Dry Run</span>
              </label>
              <button
                type="button"
                onClick={handleSendFollowUps}
                disabled={sendingFollowUps}
                className="px-5 py-2.5 rounded-2xl bg-gradient-to-r from-amber-500 to-orange-600 hover:from-amber-400 hover:to-orange-500 text-white text-xs font-black shadow-md shadow-amber-500/20 disabled:opacity-50 transition-all flex items-center gap-2 hover:scale-[1.02] active:scale-[0.98] cursor-pointer"
              >
                {sendingFollowUps ? "Sending Nudges..." : `Send Follow-ups (${followUps.due.length})`}
              </button>
            </div>
          )}
        </div>

        {followUps?.due && followUps.due.length > 0 ? (
          <div className="space-y-3.5">
            {followUps.due.map((item) => (
              <div
                key={item.id}
                className="p-5 rounded-3xl border border-amber-200 bg-amber-50/40 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4"
              >
                <div>
                  <div className="font-extrabold text-sm text-slate-900">
                    {item.role}
                  </div>
                  <div className="text-xs text-amber-800 font-mono mt-0.5 font-semibold">
                    {item.address} · Waiting {item.daysWaiting} days with no reply
                  </div>
                </div>
                <span className="px-3.5 py-1.5 rounded-xl text-xs font-black bg-amber-100 text-amber-800 border border-amber-300">
                  Ready for Nudge
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-slate-500">No applications currently due for a follow-up nudge.</p>
        )}
      </div>

      {/* Bounces Log */}
      {bouncedJobs.length > 0 && (
        <div className="p-6 rounded-3xl bg-white border border-rose-200 shadow-sm space-y-3">
          <h2 className="text-base font-black text-rose-700">
            Bounced Email Addresses ({bouncedJobs.length})
          </h2>
          <p className="text-xs text-slate-500">
            These addresses were identified as dead/undeliverable by your mailbox and will never be emailed again.
          </p>
          <div className="space-y-2">
            {bouncedJobs.map((job) => (
              <div key={job.id} className="p-3.5 rounded-2xl bg-rose-50 border border-rose-200 text-xs font-mono flex items-center justify-between text-rose-800">
                <span>{job.contactEmail}</span>
                <span className="font-bold">{job.company}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

