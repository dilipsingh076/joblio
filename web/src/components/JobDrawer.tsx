import { useState, useEffect } from "react";
import { api, type Job, type JobDetail, type Health, type CvStatus, type FormAnswers } from "../api";
import { useToast } from "./Toast";

interface JobDrawerProps {
  job: Job | null;
  onClose: () => void;
  health?: Health;
  cv?: CvStatus;
  onUpdated: () => void;
}

export function JobDrawer({ job, onClose, health, cv, onUpdated }: JobDrawerProps) {
  const { toast } = useToast();
  const [detail, setDetail] = useState<JobDetail | null>(null);
  const [currentStatus, setCurrentStatus] = useState<Job["status"]>(job?.status || "NEW");
  const [loading, setLoading] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [draftingCover, setDraftingCover] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);
  const [sendingFollowUp, setSendingFollowUp] = useState(false);
  const [loadingAnswers, setLoadingAnswers] = useState(false);
  const [formAnswers, setFormAnswers] = useState<FormAnswers | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [instructions, setInstructions] = useState("");
  const [subject, setSubject] = useState("");
  const [emailBody, setEmailBody] = useState("");
  const [activeViewTab, setActiveViewTab] = useState<"email" | "cover" | "notes" | "form">(
    job?.contactEmail ? "email" : "form",
  );

  // Lock body scroll while drawer is open & handle Escape key
  useEffect(() => {
    if (!job) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };

    window.addEventListener("keydown", handleKeyDown);
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = originalOverflow;
    };
  }, [job, onClose]);

  // Load job details
  useEffect(() => {
    if (!job) {
      setDetail(null);
      return;
    }
    setCurrentStatus(job.status);
    async function load() {
      setLoading(true);
      try {
        const d = await api.job(job!.id);
        setDetail(d);
        if (d.draft) {
          setSubject(d.draft.subject || "");
          setEmailBody(d.draft.emailBody || "");
        } else {
          setSubject("");
          setEmailBody("");
        }
      } catch (err) {
        toast((err as Error).message || "Failed to load job details", "error");
      } finally {
        setLoading(false);
      }
    }
    void load();
  }, [job, toast]);

  if (!job) return null;

  const handleDraftWithOllama = async () => {
    setDrafting(true);
    try {
      const res = await api.draftOne(job.id, {
        force: true,
        instructions: instructions.trim() || undefined,
      });
      if (res.draft) {
        setSubject(res.draft.subject);
        setEmailBody(res.draft.emailBody);
      }
      toast("Application drafted successfully with Ollama!", "success");
      setDetail(res);
      onUpdated();
    } catch (err) {
      toast((err as Error).message || "Drafting failed", "error");
    } finally {
      setDrafting(false);
    }
  };

  const handleGenerateCover = async () => {
    setDraftingCover(true);
    try {
      const res = await api.writeCover(job.id);
      setDetail(res);
      toast("Cover letter drafted with Ollama!", "success");
      setActiveViewTab("cover");
      onUpdated();
    } catch (err) {
      toast((err as Error).message || "Cover letter drafting failed", "error");
    } finally {
      setDraftingCover(false);
    }
  };

  const handleSaveDraftEdits = async () => {
    try {
      await api.saveDraft(job.id, { subject, emailBody });
      toast("Draft edits saved!", "success");
      onUpdated();
    } catch (err) {
      toast((err as Error).message || "Failed to save draft", "error");
    }
  };

  const handleSendEmail = async () => {
    if (!job.contactEmail) {
      toast("No contact email for this opening", "error");
      return;
    }
    if (!confirm(`Really send application email to ${job.contactEmail}?`)) return;

    setSending(true);
    try {
      // Auto-save manual edits so custom hand-written edits are never lost
      if (detail?.draft && (subject !== detail.draft.subject || emailBody !== detail.draft.emailBody)) {
        await api.saveDraft(job.id, { subject, emailBody });
      }
      const res = await api.sendEmail(job.id, false);
      if (!res.dryRun && res.messageId) {
        toast(`Application sent to ${job.contactEmail}!`, "success");
      } else {
        toast(res.dryRun ? "Dry run preview generated" : "Send completed", "info");
      }
      onUpdated();
      onClose();
    } catch (err) {
      toast((err as Error).message || "Failed to send application", "error");
    } finally {
      setSending(false);
    }
  };

  const handleTestSendEmail = async () => {
    setSendingTest(true);
    try {
      if (detail?.draft && (subject !== detail.draft.subject || emailBody !== detail.draft.emailBody)) {
        await api.saveDraft(job.id, { subject, emailBody });
      }
      const res = await api.testSendEmail(job.id);
      toast(`Test application sent to your inbox (${res.sentTo})! Check Gmail.`, "success");
    } catch (err) {
      toast((err as Error).message || "Test send failed", "error");
    } finally {
      setSendingTest(false);
    }
  };

  const handleCopyBody = () => {
    if (!emailBody) return;
    navigator.clipboard.writeText(emailBody);
    toast("Email body copied to clipboard!", "success");
  };

  const handleCopyMailto = () => {
    if (!job.contactEmail) return;
    const mailto = `mailto:${encodeURIComponent(job.contactEmail)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(emailBody)}`;
    window.location.href = mailto;
  };

  const handleLoadFormAnswers = async () => {
    if (!job) return;
    setLoadingAnswers(true);
    try {
      const res = await api.getFormAnswers(job.id);
      setFormAnswers(res);
      toast("Generated ATS form answers tailored to this JD!", "success");
    } catch (err) {
      toast((err as Error).message || "Failed to generate form answers", "error");
    } finally {
      setLoadingAnswers(false);
    }
  };

  const copyField = (text: string, label: string) => {
    navigator.clipboard.writeText(text);
    setCopiedField(label);
    setTimeout(() => setCopiedField(null), 2000);
    toast(`Copied ${label} to clipboard!`, "success");
  };

  const handleSendFollowUp = async () => {
    if (!job) return;
    setSendingFollowUp(true);
    try {
      const res = await api.sendJobFollowUp(job.id);
      toast(`Follow-up sent: "${res.subject}"`, "success");
      setDetail(res.job);
      onUpdated();
    } catch (err) {
      toast((err as Error).message || "Failed to send follow-up", "error");
    } finally {
      setSendingFollowUp(false);
    }
  };

  const handleStatusChange = async (newStatus: Job["status"]) => {
    try {
      await api.setStatus(job.id, newStatus);
      setCurrentStatus(newStatus);
      toast(`Status changed to ${newStatus}`, "success");
      onUpdated();
    } catch (err) {
      toast((err as Error).message || "Failed to update status", "error");
    }
  };

  const daysWaiting = job.sentAt
    ? Math.floor((Date.now() - Date.parse(job.sentAt)) / 86_400_000)
    : 0;
  const isFollowUpDue =
    job.status === "SENT" &&
    daysWaiting >= 5 &&
    !job.followUpSentAt &&
    Boolean(job.contactEmail) &&
    job.appliedVia !== "link";

  const wordCount = emailBody.trim() ? emailBody.trim().split(/\s+/).length : 0;

  // Deterministic avatar gradient
  const avatarGradients = [
    "from-indigo-600 via-violet-600 to-purple-600",
    "from-emerald-600 via-teal-600 to-cyan-600",
    "from-violet-600 via-fuchsia-600 to-pink-600",
    "from-amber-600 via-orange-600 to-red-600",
    "from-blue-600 via-indigo-600 to-violet-600",
    "from-rose-600 via-pink-600 to-purple-600",
  ];
  const gradientIndex = Math.abs((job.company || "Direct").split("").reduce((acc, c) => acc + c.charCodeAt(0), 0)) % avatarGradients.length;
  const avatarBg = avatarGradients[gradientIndex];
  const companyInitials = (job.company || "Job")
    .split(" ")
    .map((w) => w[0])
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();

  return (
    <div
      className="fixed inset-0 z-50 overflow-hidden bg-slate-900/30 backdrop-blur-xs animate-fade-in flex justify-end"
      onClick={onClose}
    >
      <div
        className="relative w-full max-w-2xl bg-white text-slate-900 shadow-2xl h-full flex flex-col border-l border-slate-200"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="p-6 border-b border-slate-100 flex items-start justify-between gap-4 bg-slate-50/50 shrink-0">
          <div className="flex items-start gap-4">
            <div className={`size-14 rounded-2xl bg-gradient-to-tr ${avatarBg} flex items-center justify-center font-black text-base text-white shadow-sm ring-2 ring-white shrink-0`}>
              {companyInitials || "JO"}
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-extrabold text-xs uppercase px-2.5 py-0.5 rounded-lg bg-indigo-50 text-indigo-700 border border-indigo-200">
                  {job.company || "Direct Listing"}
                </span>
                {job.contactEmail && (
                  <span className="text-xs font-bold px-2.5 py-0.5 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 flex items-center gap-1.5">
                    <span className="size-1.5 rounded-full bg-emerald-500 animate-pulse" />
                    Auto-Apply (Email Ready)
                  </span>
                )}
                {job.fit && (
                  <span className="text-xs font-black px-2.5 py-0.5 rounded-lg bg-purple-50 text-purple-700 border border-purple-200">
                    {job.fit.score}% Fit
                  </span>
                )}
              </div>
              <h2 className="text-xl font-black text-slate-900 mt-1.5 tracking-tight">
                {job.role}
              </h2>
              <div className="flex items-center gap-3 text-xs text-slate-500 mt-1 flex-wrap">
                {job.location && <span>📍 {job.location}</span>}
                {job.contactEmail && <span className="text-emerald-700 font-mono font-semibold">✉️ {job.contactEmail}</span>}
                {job.sourceUrl && (
                  <a
                    href={job.sourceUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="text-indigo-600 hover:text-indigo-700 underline flex items-center gap-0.5 font-semibold"
                  >
                    Original Listing ↗
                  </a>
                )}
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            title="Press Esc to close"
            className="p-2 text-slate-400 hover:text-slate-700 rounded-xl hover:bg-slate-100 transition-colors"
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {loading ? (
            <div className="space-y-4 animate-pulse">
              <div className="h-20 bg-slate-100 rounded-2xl" />
              <div className="h-40 bg-slate-100 rounded-2xl" />
            </div>
          ) : (
            <>
              {/* Ollama Drafting Action Banner */}
              <div className="p-5 rounded-3xl bg-indigo-50/70 border border-indigo-200/80 space-y-3 shadow-xs">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <span className="p-2 rounded-xl bg-indigo-600 text-white shadow-xs">
                      <svg className="w-4 h-4 text-amber-300" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
                      </svg>
                    </span>
                    <div>
                      <h3 className="font-extrabold text-sm text-slate-900">
                        Draft with Ollama ({health?.ollama?.model || "llama3.2:latest"})
                      </h3>
                      <p className="text-[11px] text-slate-600">
                        Cites verified projects from your active CV without inventing skills
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={handleDraftWithOllama}
                      disabled={drafting}
                      className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black shadow-sm disabled:opacity-50 transition-all flex items-center gap-1.5"
                    >
                      {drafting ? (
                        <>
                          <svg className="w-3.5 h-3.5 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                          </svg>
                          <span>Writing...</span>
                        </>
                      ) : (
                        <span>{detail?.draft ? "Regenerate Email" : "Draft Application"}</span>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={handleGenerateCover}
                      disabled={draftingCover}
                      title="Write an optional markdown cover letter"
                      className="px-3.5 py-2 rounded-xl bg-white hover:bg-purple-50 text-purple-700 border border-purple-200 text-xs font-bold transition-all shadow-xs"
                    >
                      {draftingCover ? "Writing Cover..." : detail?.draft?.coverLetter ? "Regen Cover" : "+ Cover Letter"}
                    </button>
                  </div>
                </div>

                <div>
                  <input
                    type="text"
                    placeholder="Optional prompt guidance: e.g. 'highlight React & GraphQL experience', 'mention immediate start'"
                    value={instructions}
                    onChange={(e) => setInstructions(e.target.value)}
                    className="w-full px-3.5 py-2 rounded-xl border border-slate-200 bg-white text-slate-900 text-xs placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 shadow-xs transition-all"
                  />
                </div>
              </div>

              {/* Recruiter Follow-up Alert Banner */}
              {isFollowUpDue && (
                <div className="p-4 rounded-3xl bg-amber-50/90 border border-amber-200/90 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[11px] font-black uppercase text-amber-900 bg-amber-200/70 border border-amber-300 px-2.5 py-0.5 rounded-lg">
                        ⏳ Follow-Up Ready ({daysWaiting} days waiting)
                      </span>
                      <span className="text-xs font-bold text-amber-900">
                        No recruiter response recorded
                      </span>
                    </div>
                    <p className="text-[11px] text-amber-700 mt-1">
                      Bump your outreach with a courteous, context-aware 2-line check-in in the exact same thread.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleSendFollowUp}
                    disabled={sendingFollowUp}
                    className="px-4 py-2.5 rounded-xl text-xs font-black bg-amber-600 hover:bg-amber-700 text-white shadow-xs transition-all shrink-0 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    {sendingFollowUp ? "Sending Nudge..." : "✉️ Send 2-Line Follow-Up"}
                  </button>
                </div>
              )}

              {job.followUpSentAt && (
                <div className="px-4 py-2.5 rounded-2xl bg-emerald-50 border border-emerald-200 text-xs font-bold text-emerald-800 flex items-center gap-2">
                  <span>✓</span>
                  <span>Follow-up sent on {new Date(job.followUpSentAt).toLocaleDateString()}</span>
                </div>
              )}

              {/* View Tabs: Email / Cover Letter / ATS Quick-Fill / Listing Notes */}
              <div className="flex items-center gap-1.5 p-1 rounded-2xl bg-slate-100 border border-slate-200/80 w-fit flex-wrap">
                <button
                  type="button"
                  onClick={() => setActiveViewTab("email")}
                  className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 ${
                    activeViewTab === "email"
                      ? "bg-indigo-600 text-white shadow-xs"
                      : "text-slate-600 hover:text-slate-900 hover:bg-white/80"
                  }`}
                >
                  <span>Email Application</span>
                  {wordCount > 0 && <span className="opacity-80 font-mono">({wordCount} words)</span>}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setActiveViewTab("form");
                    if (!formAnswers && !loadingAnswers) void handleLoadFormAnswers();
                  }}
                  className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 ${
                    activeViewTab === "form"
                      ? "bg-indigo-600 text-white shadow-xs"
                      : "text-slate-600 hover:text-slate-900 hover:bg-white/80"
                  }`}
                >
                  <span>📋 ATS Quick-Fill</span>
                  {job.applyUrl && !job.contactEmail && (
                    <span className="size-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  )}
                </button>

                {detail?.draft?.coverLetter && (
                  <button
                    type="button"
                    onClick={() => setActiveViewTab("cover")}
                    className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all ${
                      activeViewTab === "cover"
                        ? "bg-indigo-600 text-white shadow-xs"
                        : "text-slate-600 hover:text-slate-900 hover:bg-white/80"
                    }`}
                  >
                    Cover Letter
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setActiveViewTab("notes")}
                  className={`px-3.5 py-1.5 rounded-xl text-xs font-medium transition-all ${
                    activeViewTab === "notes"
                      ? "bg-indigo-600 text-white shadow-xs"
                      : "text-slate-600 hover:text-slate-900 hover:bg-white/80"
                  }`}
                >
                  Job Listing Details
                </button>
              </div>

              {/* Tab 1: Email View */}
              {activeViewTab === "email" && (
                <div className="space-y-4">
                  {/* Email Headers Card */}
                  <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 text-xs space-y-2 font-mono">
                    <div className="flex items-center gap-2">
                      <span className="text-slate-500 w-20 shrink-0 font-sans">From (SMTP):</span>
                      <span className="text-indigo-700 font-semibold truncate">
                        {health?.smtp || "dilipsinghf@gmail.com"}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-slate-500 w-20 shrink-0 font-sans">To Recruiter:</span>
                      <span className="text-emerald-700 font-bold truncate">
                        {job.contactEmail || "No direct email on record"}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-slate-500 w-20 shrink-0 font-sans">Attached:</span>
                      <span className="inline-flex items-center gap-1 text-slate-700 bg-white border border-slate-200 px-2 py-0.5 rounded-lg text-xs font-semibold">
                        📄 {cv?.resumeLabel || "Dilip Singh - CV"}.pdf
                      </span>
                    </div>
                  </div>

                  {/* Subject Line Input */}
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      Email Subject Line
                    </label>
                    <input
                      type="text"
                      value={subject}
                      onChange={(e) => setSubject(e.target.value)}
                      placeholder="Subject line..."
                      className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 bg-white text-slate-900 text-sm font-bold focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 shadow-xs transition-all"
                    />
                  </div>

                  {/* Body Textarea */}
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="block text-xs font-bold text-slate-700">
                        Email Body
                      </label>
                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          onClick={handleCopyBody}
                          className="text-xs text-indigo-600 hover:text-indigo-700 font-bold hover:underline"
                        >
                          Copy Body
                        </button>
                        {job.contactEmail && (
                          <button
                            type="button"
                            onClick={handleCopyMailto}
                            className="text-xs text-indigo-600 hover:text-indigo-700 font-bold hover:underline"
                          >
                            Open in Mail App
                          </button>
                        )}
                      </div>
                    </div>
                    <textarea
                      rows={12}
                      value={emailBody}
                      onChange={(e) => setEmailBody(e.target.value)}
                      placeholder="Click 'Draft Application' above to generate an email with Ollama..."
                      className="w-full p-4 rounded-2xl border border-slate-200 bg-slate-50/50 text-slate-900 text-sm leading-relaxed focus:bg-white focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 font-sans resize-none shadow-xs transition-all"
                    />
                  </div>

                  {emailBody && (
                    <div className="flex justify-end">
                      <button
                        type="button"
                        onClick={handleSaveDraftEdits}
                        className="px-4 py-2 rounded-xl text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-700 transition-all border border-slate-200"
                      >
                        Save Edits
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Tab 2: Cover Letter View */}
              {activeViewTab === "cover" && detail?.draft?.coverLetter && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs text-slate-500 font-mono">
                      {detail.draft.coverLetter.split(/\s+/).length} words · Markdown
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard.writeText(detail.draft!.coverLetter || "");
                        toast("Cover letter copied!", "success");
                      }}
                      className="text-xs text-indigo-600 hover:text-indigo-700 font-bold hover:underline"
                    >
                      Copy Cover Letter
                    </button>
                  </div>
                  <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 text-xs text-slate-800 whitespace-pre-wrap font-mono leading-relaxed max-h-96 overflow-y-auto">
                    {detail.draft.coverLetter}
                  </div>
                </div>
              )}

              {/* Tab 3: Listing Details */}
              {activeViewTab === "notes" && (
                <div className="space-y-3">
                  <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 text-xs text-slate-700 space-y-2">
                    <div className="font-bold text-slate-900">Listing Notes & Description:</div>
                    <p className="whitespace-pre-wrap leading-relaxed">{job.notes || "No additional notes stored for this job."}</p>
                  </div>
                  {job.raw && (
                    <div className="p-4 rounded-2xl bg-slate-50/70 border border-slate-200 text-xs text-slate-600 font-mono">
                      <div className="font-bold mb-1 text-slate-800">Raw Excerpt:</div>
                      <p className="whitespace-pre-wrap">{job.raw}</p>
                    </div>
                  )}
                </div>
              )}

              {/* Tab 4: ATS Form-Fill Answers */}
              {activeViewTab === "form" && (
                <div className="space-y-4">
                  {/* ATS Action Header */}
                  <div className="p-4 rounded-2xl bg-indigo-50/70 border border-indigo-200/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                      <h4 className="font-extrabold text-xs text-indigo-950 uppercase tracking-wider">
                        ATS Form-Fill Co-Pilot
                      </h4>
                      <p className="text-xs text-slate-600 mt-0.5">
                        1-click copy tailored answers for Greenhouse, Lever, and company application portals.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handleLoadFormAnswers}
                        disabled={loadingAnswers}
                        className="px-3.5 py-1.5 rounded-xl bg-white hover:bg-slate-50 text-indigo-700 border border-indigo-200 text-xs font-bold shadow-xs transition-all flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        {loadingAnswers ? (
                          <span className="animate-spin">⚡</span>
                        ) : (
                          <span>🔄 Regenerate</span>
                        )}
                      </button>
                      {job.applyUrl && (
                        <a
                          href={job.applyUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="px-4 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold shadow-xs transition-all flex items-center gap-1"
                        >
                          <span>Open Link</span>
                          <span>↗</span>
                        </a>
                      )}
                    </div>
                  </div>

                  {loadingAnswers ? (
                    <div className="space-y-3 animate-pulse">
                      <div className="h-24 bg-slate-100 rounded-2xl" />
                      <div className="h-24 bg-slate-100 rounded-2xl" />
                      <div className="h-24 bg-slate-100 rounded-2xl" />
                    </div>
                  ) : formAnswers ? (
                    <div className="space-y-4">
                      {/* Answer 1: Why Join */}
                      <div className="p-4 rounded-2xl border border-slate-200 bg-white space-y-2 shadow-xs">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-slate-900">
                            Question: "Why do you want to work at {job.company}?"
                          </span>
                          <button
                            type="button"
                            onClick={() => copyField(formAnswers.whyJoin, "whyJoin")}
                            className="px-3 py-1 rounded-lg text-xs font-bold bg-slate-100 hover:bg-indigo-50 text-slate-700 hover:text-indigo-700 border border-slate-200 transition-colors flex items-center gap-1 cursor-pointer"
                          >
                            {copiedField === "whyJoin" ? "✓ Copied!" : "📋 Copy Answer"}
                          </button>
                        </div>
                        <p className="text-xs text-slate-700 leading-relaxed bg-slate-50 p-3 rounded-xl border border-slate-100 font-sans">
                          {formAnswers.whyJoin}
                        </p>
                      </div>

                      {/* Answer 2: Relevant Experience */}
                      <div className="p-4 rounded-2xl border border-slate-200 bg-white space-y-2 shadow-xs">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-slate-900">
                            Question: "Relevant experience & technical highlights for {job.role}"
                          </span>
                          <button
                            type="button"
                            onClick={() => copyField(formAnswers.relevantExperience, "relevantExperience")}
                            className="px-3 py-1 rounded-lg text-xs font-bold bg-slate-100 hover:bg-indigo-50 text-slate-700 hover:text-indigo-700 border border-slate-200 transition-colors flex items-center gap-1 cursor-pointer"
                          >
                            {copiedField === "relevantExperience" ? "✓ Copied!" : "📋 Copy Answer"}
                          </button>
                        </div>
                        <p className="text-xs text-slate-700 leading-relaxed bg-slate-50 p-3 rounded-xl border border-slate-100 font-sans">
                          {formAnswers.relevantExperience}
                        </p>
                      </div>

                      {/* Answer 3: Cover Note */}
                      <div className="p-4 rounded-2xl border border-slate-200 bg-white space-y-2 shadow-xs">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-slate-900">
                            Note to Hiring Manager / Elevator Pitch
                          </span>
                          <button
                            type="button"
                            onClick={() => copyField(formAnswers.coverNote, "coverNote")}
                            className="px-3 py-1 rounded-lg text-xs font-bold bg-slate-100 hover:bg-indigo-50 text-slate-700 hover:text-indigo-700 border border-slate-200 transition-colors flex items-center gap-1 cursor-pointer"
                          >
                            {copiedField === "coverNote" ? "✓ Copied!" : "📋 Copy Pitch"}
                          </button>
                        </div>
                        <p className="text-xs text-slate-700 leading-relaxed bg-slate-50 p-3 rounded-xl border border-slate-100 font-sans">
                          {formAnswers.coverNote}
                        </p>
                      </div>

                      {/* Quick Facts Grid */}
                      <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-3">
                        <h5 className="text-[11px] font-extrabold uppercase text-slate-500 tracking-wider">
                          Quick Candidate Facts (1-Click Copy)
                        </h5>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                          <div className="flex items-center justify-between p-2.5 rounded-xl bg-white border border-slate-200">
                            <div className="truncate mr-2">
                              <span className="text-slate-400 block text-[10px] font-bold">Notice Period</span>
                              <span className="font-semibold text-slate-800">{formAnswers.quickFacts.noticePeriod}</span>
                            </div>
                            <button
                              type="button"
                              onClick={() => copyField(formAnswers.quickFacts.noticePeriod, "notice")}
                              className="text-[11px] text-indigo-600 font-bold hover:underline cursor-pointer"
                            >
                              {copiedField === "notice" ? "Copied!" : "Copy"}
                            </button>
                          </div>

                          <div className="flex items-center justify-between p-2.5 rounded-xl bg-white border border-slate-200">
                            <div className="truncate mr-2">
                              <span className="text-slate-400 block text-[10px] font-bold">Visa / Work Auth</span>
                              <span className="font-semibold text-slate-800">{formAnswers.quickFacts.visaStatus}</span>
                            </div>
                            <button
                              type="button"
                              onClick={() => copyField(formAnswers.quickFacts.visaStatus, "visa")}
                              className="text-[11px] text-indigo-600 font-bold hover:underline cursor-pointer"
                            >
                              {copiedField === "visa" ? "Copied!" : "Copy"}
                            </button>
                          </div>

                          <div className="flex items-center justify-between p-2.5 rounded-xl bg-white border border-slate-200">
                            <div className="truncate mr-2">
                              <span className="text-slate-400 block text-[10px] font-bold">Salary Expectation</span>
                              <span className="font-semibold text-slate-800">{formAnswers.quickFacts.salaryExpectation}</span>
                            </div>
                            <button
                              type="button"
                              onClick={() => copyField(formAnswers.quickFacts.salaryExpectation, "salary")}
                              className="text-[11px] text-indigo-600 font-bold hover:underline cursor-pointer"
                            >
                              {copiedField === "salary" ? "Copied!" : "Copy"}
                            </button>
                          </div>

                          <div className="flex items-center justify-between p-2.5 rounded-xl bg-white border border-slate-200">
                            <div className="truncate mr-2">
                              <span className="text-slate-400 block text-[10px] font-bold">Phone</span>
                              <span className="font-semibold text-slate-800">{formAnswers.quickFacts.phone || "On Profile"}</span>
                            </div>
                            <button
                              type="button"
                              onClick={() => copyField(formAnswers.quickFacts.phone, "phone")}
                              className="text-[11px] text-indigo-600 font-bold hover:underline cursor-pointer"
                            >
                              {copiedField === "phone" ? "Copied!" : "Copy"}
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="p-8 text-center rounded-2xl border-2 border-dashed border-slate-200 space-y-2">
                      <p className="text-xs text-slate-600 font-medium">
                        Generate tailored answers for this specific opening based on your CV.
                      </p>
                      <button
                        type="button"
                        onClick={handleLoadFormAnswers}
                        className="px-4 py-2 rounded-xl bg-indigo-600 text-white text-xs font-bold shadow-xs hover:bg-indigo-700 transition-all cursor-pointer"
                      >
                        ⚡ Generate Form Answers
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer Actions */}
        <div className="p-4 border-t border-slate-100 bg-slate-50/50 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-xs text-slate-500 mr-1 font-semibold">Status:</span>
            {(["NEW", "DRAFTED", "SENT", "REPLIED", "REJECTED"] as const).map((st) => {
              const isActive = currentStatus === st;
              let activeClass = "bg-indigo-600 text-white shadow-xs";
              if (st === "NEW") activeClass = "bg-sky-50 text-sky-700 border border-sky-200";
              else if (st === "DRAFTED") activeClass = "bg-purple-50 text-purple-700 border border-purple-200";
              else if (st === "SENT") activeClass = "bg-emerald-50 text-emerald-700 border border-emerald-200";
              else if (st === "REPLIED") activeClass = "bg-amber-50 text-amber-700 border border-amber-200";
              else if (st === "REJECTED") activeClass = "bg-rose-50 text-rose-700 border border-rose-200";

              return (
                <button
                  key={st}
                  type="button"
                  onClick={() => handleStatusChange(st)}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-black transition-all ${
                    isActive
                      ? activeClass
                      : "bg-white text-slate-600 hover:text-slate-900 hover:bg-slate-100 border border-slate-200"
                  }`}
                >
                  {st}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2 shrink-0 self-end sm:self-auto">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl text-xs font-bold text-slate-600 hover:text-slate-900 hover:bg-slate-100 transition-colors"
            >
              Close
            </button>

            {job.contactEmail && (
              <button
                type="button"
                onClick={handleTestSendEmail}
                disabled={sendingTest || !emailBody}
                className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold border border-slate-300 disabled:opacity-50 transition-all flex items-center gap-1.5 cursor-pointer shadow-xs"
                title="Send a preview copy to your own email with attached CV"
              >
                {sendingTest ? (
                  <>
                    <svg className="w-3.5 h-3.5 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                    </svg>
                    <span>Sending Test...</span>
                  </>
                ) : (
                  <>
                    <span>✉️</span>
                    <span>Send Test to My Inbox</span>
                  </>
                )}
              </button>
            )}

            {job.contactEmail ? (
              <button
                type="button"
                onClick={handleSendEmail}
                disabled={sending || !emailBody}
                className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black shadow-md shadow-emerald-600/20 disabled:opacity-50 transition-all flex items-center gap-2 hover:scale-[1.02] active:scale-[0.98]"
              >
                {sending ? (
                  <>
                    <svg className="w-3.5 h-3.5 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                    </svg>
                    <span>Sending via SMTP...</span>
                  </>
                ) : (
                  <>
                    <span>🚀</span>
                    <span>Send Application (SMTP)</span>
                  </>
                )}
              </button>
            ) : job.applyUrl ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleStatusChange("SENT")}
                  className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold border border-slate-300 transition-all flex items-center gap-1 cursor-pointer"
                  title="Mark this job as applied via web form"
                >
                  <span>✓</span>
                  <span>Mark Applied</span>
                </button>
                <a
                  href={job.applyUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black shadow-md shadow-indigo-600/20 transition-all flex items-center gap-1.5"
                >
                  Open Application Form ↗
                </a>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
