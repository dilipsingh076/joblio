import { useState, useEffect, useRef } from "react";
import { api, matchText, type Job, type JobDetail, type Health, type CvStatus, type FormAnswers } from "../api";
import { useToast } from "./Toast";
import { AccountSelect, useAccount } from "./AccountSelect";
import { Badge, Button, Card, Field, IconButton, Input, Tabs, Textarea } from "../primitives";

interface JobDrawerProps {
  job: Job | null;
  onClose: () => void;
  health?: Health;
  cv?: CvStatus;
  isCompany?: boolean;
  reviewPosition?: number;
  reviewTotal?: number;
  nextDraft?: Job;
  onNextDraft?: () => void;
  onExitQueue?: () => void;
  onUpdated: () => void;
}

const SIMPLE_EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

export function JobDrawer({
  job,
  onClose,
  health,
  cv,
  isCompany = false,
  reviewPosition,
  reviewTotal,
  nextDraft,
  onNextDraft,
  onExitQueue,
  onUpdated,
}: JobDrawerProps) {
  const { toast } = useToast();
  const [account, setAccount] = useAccount(health?.smtpAccounts);
  const [deleting, setDeleting] = useState(false);
  const [detail, setDetail] = useState<JobDetail | null>(null);
  const [currentStatus, setCurrentStatus] = useState<Job["status"]>(job?.status || "NEW");
  const [loading, setLoading] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [draftingCover, setDraftingCover] = useState(false);
  const [sending, setSending] = useState(false);
  const [justSentTo, setJustSentTo] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [companyPreview, setCompanyPreview] = useState<{
    preview: string;
    previewHash: string;
    from: string;
    to: string;
    account: string;
    dailyLimit: number;
    sentToday: number;
  } | null>(null);
  const [recipientEmailInput, setRecipientEmailInput] = useState("");
  const [recipientEmailError, setRecipientEmailError] = useState<string | null>(null);
  const [savingRecipientEmail, setSavingRecipientEmail] = useState(false);
  const [markingApplied, setMarkingApplied] = useState(false);
  const [settlingSend, setSettlingSend] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);
  const [sendingFollowUp, setSendingFollowUp] = useState(false);
  const [loadingAnswers, setLoadingAnswers] = useState(false);
  const [formAnswers, setFormAnswers] = useState<FormAnswers | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [instructions, setInstructions] = useState("");
  const [subject, setSubject] = useState("");
  const [emailBody, setEmailBody] = useState("");
  const inReviewQueue = reviewPosition !== undefined && reviewTotal !== undefined;
  const [activeViewTab, setActiveViewTab] = useState<"email" | "cover" | "notes" | "form">(
    job?.status === "DRAFTED" || inReviewQueue || job?.contactEmail
      ? "email"
      : isCompany
        ? "notes"
        : "form",
  );
  // Always open drafted letters and review queue items directly on the letter tab.
  useEffect(() => {
    setActiveViewTab(
      job?.status === "DRAFTED" || inReviewQueue || job?.contactEmail
        ? "email"
        : isCompany
          ? "notes"
          : "form",
    );
  }, [job?.id, job?.contactEmail, job?.status, isCompany, inReviewQueue]);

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
  const jobId = job?.id;
  // A slow answer for one job must not land on the job opened after it.
  const openJobIdRef = useRef(jobId);
  openJobIdRef.current = jobId;
  useEffect(() => {
    if (!jobId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setCurrentStatus(job!.status);
    setDraftError(null);
    setCompanyPreview(null);
    setJustSentTo(null);
    setRecipientEmailInput("");
    setRecipientEmailError(null);
    // Nothing written, answered or in progress for the last job may show on this one.
    setSubject("");
    setEmailBody("");
    setInstructions("");
    setFormAnswers(null);
    setCopiedField(null);
    setLoadingAnswers(false);
    setDrafting(false);
    setDraftingCover(false);
    setSavingDraft(false);
    setPreviewing(false);
    setSending(false);
    setSavingRecipientEmail(false);
    setMarkingApplied(false);
    setSettlingSend(false);
    setSendingTest(false);
    setSendingFollowUp(false);
    setDeleting(false);
    async function load() {
      setLoading(true);
      try {
        const d = await api.job(jobId!);
        if (cancelled) return;
        setDetail(d);
        setCurrentStatus(d.job.status);
        if (d.draft) {
          setSubject(d.draft.subject || "");
          setEmailBody(d.draft.emailBody || "");
        } else {
          setSubject("");
          setEmailBody("");
        }
        // Automatically show the exact email preview when available for a ready company draft.
        if (isCompany && d.preview && d.previewHash && d.mailboxFrom && d.job.contactEmail && !d.job.sentAt) {
          setCompanyPreview({
            preview: d.preview,
            previewHash: d.previewHash,
            from: d.mailboxFrom,
            to: d.job.contactEmail,
            account: d.mailboxId ?? "",
            dailyLimit: d.dailyLimit ?? 0,
            sentToday: d.sentToday ?? 0,
          });
        }
      } catch (err) {
        if (!cancelled) {
          toast((err as Error).message || "Failed to load job details", "error");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [jobId, isCompany, toast]);

  if (!job) return null;

  const stillOpen = () => openJobIdRef.current === job.id;
  const dryRunOrMoved = (res: { dryRun?: boolean; messageId?: string }) =>
    Boolean(res.dryRun) || !res.messageId || !stillOpen();
  const activeJob = detail?.job && detail.job.id === job.id ? detail.job : job;
  const activeDetail = detail && detail.job.id === job.id ? detail : null;
  const isDraftEdited = Boolean(
    activeDetail?.draft && (subject !== activeDetail.draft.subject || emailBody !== activeDetail.draft.emailBody),
  );
  const showNoEmailActions =
    !activeJob.contactEmail &&
    !activeJob.sentAt &&
    (currentStatus === "DRAFTED" || Boolean(activeDetail?.draft));

  const handleDraftWithOllama = async () => {
    setDrafting(true);
    setDraftError(null);
    try {
      const res = await api.draftOne(job.id, {
        force: true,
        instructions: isCompany ? undefined : instructions.trim() || undefined,
      });
      toast(isCompany ? "Pitch letter written." : "Letter written.", "success");
      onUpdated();
      if (!stillOpen()) return;
      if (res.draft) {
        setSubject(res.draft.subject);
        setEmailBody(res.draft.emailBody);
      }
      setCompanyPreview(null);
      setDetail(res);
      if (isCompany) setActiveViewTab("email");
    } catch (err) {
      const message = (err as Error).message || "Drafting failed";
      if (stillOpen()) setDraftError(message);
      toast(message, "error");
    } finally {
      if (stillOpen()) setDrafting(false);
    }
  };

  const handleGenerateCover = async () => {
    setDraftingCover(true);
    setDraftError(null);
    try {
      const res = await api.writeCover(job.id);
      toast("Cover letter written.", "success");
      onUpdated();
      if (!stillOpen()) return;
      setDetail(res);
      setActiveViewTab("cover");
    } catch (err) {
      const message = (err as Error).message || "Cover letter drafting failed";
      if (stillOpen()) setDraftError(message);
      toast(message, "error");
    } finally {
      if (stillOpen()) setDraftingCover(false);
    }
  };

  const handleSaveDraftEdits = async () => {
    setSavingDraft(true);
    setDraftError(null);
    try {
      const res = await api.saveDraft(job.id, { subject, emailBody });
      toast(isCompany ? "Pitch edits saved!" : "Draft edits saved!", "success");
      onUpdated();
      if (!stillOpen()) return;
      setDetail(res);
      if (res.draft) {
        setSubject(res.draft.subject);
        setEmailBody(res.draft.emailBody);
      }
      setCompanyPreview(null);
    } catch (err) {
      const message = (err as Error).message || "Failed to save draft";
      if (isCompany && stillOpen()) setDraftError(message);
      toast(message, "error");
    } finally {
      if (stillOpen()) setSavingDraft(false);
    }
  };

  const handlePreviewCompanyEmail = async () => {
    if (!activeJob.contactEmail) {
      toast("No contact email for this lead", "error");
      return;
    }
    setPreviewing(true);
    setDraftError(null);
    try {
      if (activeDetail?.draft && isDraftEdited) {
        await api.saveDraft(activeJob.id, { subject, emailBody });
      }
      const res = await api.sendEmail(activeJob.id, true);
      if (!stillOpen()) return;
      if (res.preview && res.previewHash && res.from && res.to && res.account) {
        setCompanyPreview({
          preview: res.preview,
          previewHash: res.previewHash,
          from: res.from,
          to: res.to,
          account: res.account,
          dailyLimit: res.dailyLimit ?? 0,
          sentToday: res.sentToday ?? 0,
        });
        toast("Preview ready. Check the exact text before sending.", "info");
      }
    } catch (err) {
      const message = (err as Error).message || "Could not build preview";
      if (stillOpen()) {
        setCompanyPreview(null);
        setDraftError(message);
      }
      toast(message, "error");
    } finally {
      if (stillOpen()) setPreviewing(false);
    }
  };

  const handleSendCompanyEmail = async () => {
    if (!companyPreview) {
      toast("Preview the exact email first before sending.", "error");
      return;
    }
    if (!confirm(`Really send this pitch email to ${companyPreview.to} from ${companyPreview.from}?`)) return;
    setSending(true);
    setDraftError(null);
    try {
      const res = await api.sendEmail(activeJob.id, false, companyPreview.account, {
        confirm: true,
        previewHash: companyPreview.previewHash,
      });
      if (!res.dryRun && res.messageId) {
        toast(`Pitch sent to ${companyPreview.to}!`, "success");
      }
      if (!dryRunOrMoved(res)) {
        setJustSentTo(companyPreview.to);
        setCurrentStatus("SENT");
        setDetail((prev) =>
          prev
            ? {
                ...prev,
                job: { ...prev.job, status: "SENT", sentAt: new Date().toISOString() },
                sendable: false,
              }
            : prev,
        );
        setCompanyPreview(null);
      }
      onUpdated();
      if (!inReviewQueue && stillOpen()) onClose();
    } catch (err) {
      const message = (err as Error).message || "Failed to send pitch";
      if (stillOpen()) setDraftError(message);
      toast(message, "error");
    } finally {
      if (stillOpen()) setSending(false);
    }
  };

  const handleSendEmail = async () => {
    if (!activeJob.contactEmail) {
      toast("No contact email for this opening", "error");
      return;
    }
    const from = health?.smtpAccounts?.find((a) => a.id === account)?.from ?? "your mailbox";
    if (!confirm(`Really send application email to ${activeJob.contactEmail} from ${from}?`)) return;

    setSending(true);
    try {
      // Auto-save manual edits so custom hand-written edits are never lost
      if (activeDetail?.draft && isDraftEdited) {
        await api.saveDraft(activeJob.id, { subject, emailBody });
      }
      const res = await api.sendEmail(activeJob.id, false, account);
      if (!res.dryRun && res.messageId) {
        toast(`Application sent to ${activeJob.contactEmail}!`, "success");
      } else {
        toast(res.dryRun ? "Dry run preview generated" : "Send completed", "info");
      }
      if (!dryRunOrMoved(res)) {
        setJustSentTo(activeJob.contactEmail);
        setCurrentStatus("SENT");
        setDetail((prev) =>
          prev
            ? {
                ...prev,
                job: { ...prev.job, status: "SENT", sentAt: new Date().toISOString() },
                sendable: false,
              }
            : prev,
        );
      }
      onUpdated();
      if (!inReviewQueue && stillOpen()) onClose();
    } catch (err) {
      toast((err as Error).message || "Failed to send application", "error");
    } finally {
      if (stillOpen()) setSending(false);
    }
  };

  const handleSaveRecipientEmail = async () => {
    const trimmed = recipientEmailInput.trim();
    if (!trimmed) {
      setRecipientEmailError("Enter an email address.");
      return;
    }
    if (/[\s\r\n\0]/.test(trimmed) || !SIMPLE_EMAIL_RE.test(trimmed)) {
      setRecipientEmailError("Enter a valid email address (e.g. name@company.com).");
      return;
    }
    setSavingRecipientEmail(true);
    setRecipientEmailError(null);
    setDraftError(null);
    try {
      const updated = await api.saveJob(activeJob.id, { contactEmail: trimmed.toLowerCase() });
      if (!stillOpen()) {
        onUpdated();
        return;
      }
      setDetail(updated);
      setCurrentStatus(updated.job.status);
      setRecipientEmailInput("");
      if (
        isCompany &&
        updated.preview &&
        updated.previewHash &&
        updated.mailboxFrom &&
        updated.job.contactEmail &&
        !updated.job.sentAt
      ) {
        setCompanyPreview({
          preview: updated.preview,
          previewHash: updated.previewHash,
          from: updated.mailboxFrom,
          to: updated.job.contactEmail,
          account: updated.mailboxId ?? "",
          dailyLimit: updated.dailyLimit ?? 0,
          sentToday: updated.sentToday ?? 0,
        });
      }
      toast("Recipient email saved — moved to ready to send.", "success");
      onUpdated();
    } catch (err) {
      const message = (err as Error).message || "Could not save recipient email.";
      if (stillOpen()) setRecipientEmailError(message);
      toast(message, "error");
    } finally {
      if (stillOpen()) setSavingRecipientEmail(false);
    }
  };

  const handleMarkApplied = async () => {
    setMarkingApplied(true);
    try {
      if (activeJob.applyUrl && activeDetail?.draft) {
        const res = await api.markApplied(activeJob.id);
        if (stillOpen()) {
          setCurrentStatus(res.job.status);
          setDetail((prev) => (prev ? { ...prev, job: res.job, sendable: false } : prev));
        }
      } else {
        const res = await api.setStatus(activeJob.id, "SENT");
        if (stillOpen()) {
          setCurrentStatus(res.job.status);
          setDetail((prev) => (prev ? { ...prev, job: res.job, sendable: false } : prev));
        }
      }
      toast("Marked as applied!", "success");
      onUpdated();
    } catch (err) {
      toast((err as Error).message || "Failed to mark as applied", "error");
    } finally {
      if (stillOpen()) setMarkingApplied(false);
    }
  };

  const handleSettleSend = async (sent: boolean) => {
    setSettlingSend(true);
    try {
      const res = await api.settleSend(activeJob.id, sent);
      if (stillOpen()) {
        setCurrentStatus(res.job.status);
        setDetail(res);
      }
      toast(sent ? "Saved as sent." : "Saved as not sent. You can send it again.", "success");
      onUpdated();
    } catch (err) {
      toast((err as Error).message || "Could not save that", "error");
    } finally {
      if (stillOpen()) setSettlingSend(false);
    }
  };

  const handleTestSendEmail = async () => {
    setSendingTest(true);
    try {
      if (detail?.draft && (subject !== detail.draft.subject || emailBody !== detail.draft.emailBody)) {
        await api.saveDraft(job.id, { subject, emailBody });
      }
      const res = await api.testSendEmail(job.id, account);
      toast(`Test application sent to your inbox (${res.sentTo})! Check Gmail.`, "success");
    } catch (err) {
      toast((err as Error).message || "Test send failed", "error");
    } finally {
      if (stillOpen()) setSendingTest(false);
    }
  };

  const handleCopyBody = () => {
    if (!emailBody) return;
    navigator.clipboard.writeText(emailBody);
    toast("Letter copied to clipboard!", "success");
  };

  const handleCopyMailto = () => {
    if (!activeJob.contactEmail) return;
    const mailto = `mailto:${encodeURIComponent(activeJob.contactEmail)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(emailBody)}`;
    window.location.href = mailto;
  };

  const handleLoadFormAnswers = async () => {
    if (!job) return;
    setLoadingAnswers(true);
    try {
      const res = await api.getFormAnswers(job.id);
      if (!stillOpen()) return;
      setFormAnswers(res);
      toast("Generated ATS form answers tailored to this JD!", "success");
    } catch (err) {
      toast((err as Error).message || "Failed to generate form answers", "error");
    } finally {
      if (stillOpen()) setLoadingAnswers(false);
    }
  };

  const copyField = (text: string, label: string) => {
    navigator.clipboard.writeText(text);
    setCopiedField(label);
    setTimeout(() => setCopiedField(null), 2000);
    toast(`Copied ${label} to clipboard!`, "success");
  };

  const handleDelete = async () => {
    if (!job) return;
    if (!confirm(`Delete "${job.role}" at ${job.company}? Its draft is deleted too, and the next fetch won't add it back.`)) return;
    setDeleting(true);
    try {
      await api.deleteJob(job.id);
      toast(`Deleted ${job.company}`, "success");
      if (stillOpen()) onClose();
      onUpdated();
    } catch (err) {
      toast((err as Error).message || "Could not delete", "error");
    } finally {
      if (stillOpen()) setDeleting(false);
    }
  };

  const handleSendFollowUp = async () => {
    if (!confirm(`Really send a follow-up email to ${activeJob.contactEmail}?`)) return;
    setSendingFollowUp(true);
    try {
      const res = await api.sendJobFollowUp(job.id);
      toast(`Follow-up sent: "${res.subject}"`, "success");
      if (stillOpen()) setDetail(res.job);
      onUpdated();
    } catch (err) {
      toast((err as Error).message || "Failed to send follow-up", "error");
    } finally {
      if (stillOpen()) setSendingFollowUp(false);
    }
  };

  const handleStatusChange = async (newStatus: Job["status"]) => {
    try {
      await api.setStatus(job.id, newStatus);
      if (stillOpen()) setCurrentStatus(newStatus);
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
    daysWaiting >= (health?.followUpAfterDays ?? 7) &&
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
                <Badge tone="indigo" size="chip-extrabold" bordered className="uppercase">
                  {job.company || "Direct Listing"}
                </Badge>
                {activeJob.contactEmail ? (
                  <Badge tone="emerald" size="chip-bold" bordered className="flex items-center gap-1.5">
                    <span className="size-1.5 rounded-full bg-emerald-500 animate-pulse" />
                    Email
                  </Badge>
                ) : (
                  <Badge tone="slate" size="chip-bold" bordered>
                    No email
                  </Badge>
                )}
                {activeJob.fit && (
                  <Badge tone="purple" size="chip-black" bordered>
                    {matchText(activeJob.fit)}{activeJob.fit.skillsUnknown ? "" : " match"}
                  </Badge>
                )}
              </div>
              <h2 className="text-xl font-black text-slate-900 mt-1.5 tracking-tight">
                {isCompany
                  ? activeJob.role || activeJob.company || activeJob.contactEmail || "Unnamed lead"
                  : activeJob.role}
              </h2>
              <div className="flex items-center gap-3 text-xs text-slate-500 mt-1 flex-wrap">
                {activeJob.location && <span>📍 {activeJob.location}</span>}
                {activeJob.contactEmail && <span className="text-emerald-700 font-mono font-semibold">✉️ {activeJob.contactEmail}</span>}
                {activeJob.sourceUrl && (
                  <a
                    href={activeJob.sourceUrl}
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

          <IconButton
            variant="ghost"
            size="md"
            onClick={onClose}
            title="Press Esc to close"
            className="transition-colors"
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </IconButton>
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
              {inReviewQueue && (
                <div className="p-3.5 rounded-2xl bg-emerald-50 border border-emerald-200 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="font-bold text-emerald-900">
                    {justSentTo
                      ? `Sent to ${justSentTo} (${reviewPosition} of ${reviewTotal})`
                      : `Review queue: ${reviewPosition} of ${reviewTotal}`}
                  </div>
                  <div className="flex items-center gap-2">
                    {nextDraft && onNextDraft ? (
                      <Button variant="success" size="row-xs" onClick={onNextDraft}>
                        Next draft →
                      </Button>
                    ) : (
                      <Button variant="success" size="row-xs" onClick={onClose}>
                        Done reviewing
                      </Button>
                    )}
                    {onExitQueue && (
                      <button
                        type="button"
                        onClick={onExitQueue}
                        className="px-2.5 py-1 rounded-lg text-emerald-800 hover:bg-emerald-100 font-semibold cursor-pointer"
                      >
                        Exit queue
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Pitch drafting banner (company) or Ollama drafting banner (personal profile) */}
              {isCompany ? (
                <div className="p-5 rounded-3xl bg-indigo-50/70 border border-indigo-200/80 space-y-3 shadow-xs">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                      <h3 className="font-extrabold text-sm text-slate-900">
                        Company Pitch Letter
                      </h3>
                      <p className="text-xs text-slate-600 mt-0.5">
                        Assembled from company.json and facts.md with no AI. Preview the exact text before sending from your dedicated company mailbox.
                      </p>
                    </div>

                    <Button
                      variant="primary-solid"
                      size="compact-black"
                      onClick={handleDraftWithOllama}
                      disabled={drafting}
                      className="shadow-sm transition-all shrink-0"
                    >
                      {drafting
                        ? "Drafting..."
                        : detail?.draft
                          ? "Regenerate Pitch"
                          : "Draft Pitch"}
                    </Button>
                  </div>

                  {draftError && (
                    <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs font-semibold text-rose-800 whitespace-pre-wrap">
                      {draftError}
                    </div>
                  )}
                </div>
              ) : (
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
                        <p className="text-xs text-slate-600">
                          Cites verified projects from your active CV. Read it before sending
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <Button
                        variant="primary-solid"
                        size="compact-black"
                        onClick={handleDraftWithOllama}
                        disabled={drafting}
                        className="shadow-sm transition-all flex items-center gap-1.5"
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
                      </Button>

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
                    <Input
                      type="text"
                      variant="white-ring"
                      size="md-xs"
                      placeholder="Optional prompt guidance: e.g. 'highlight React & GraphQL experience', 'mention immediate start'"
                      value={instructions}
                      onChange={(e) => setInstructions(e.target.value)}
                      className="placeholder:text-slate-400 shadow-xs transition-all"
                    />
                  </div>

                  {draftError && (
                    <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs font-semibold text-rose-800 whitespace-pre-wrap">
                      {draftError}
                    </div>
                  )}
                </div>
              )}

              {/* Recruiter Follow-up Alert Banner */}
              {!isCompany && isFollowUpDue && (
                <div className="p-4 rounded-3xl bg-amber-50/90 border border-amber-200/90 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-black uppercase text-amber-900 bg-amber-200/70 border border-amber-300 px-2.5 py-0.5 rounded-lg">
                        ⏳ Follow-Up Ready ({daysWaiting} days waiting)
                      </span>
                      <span className="text-xs font-bold text-amber-900">
                        No recruiter response recorded
                      </span>
                    </div>
                    <p className="text-xs text-amber-700 mt-1">
                      Sends a short, polite follow-up as a new email.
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

              {activeDetail?.maybeSent && (
                <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 flex-1 basis-64">
                    <div className="font-bold">
                      Did this {activeDetail.maybeSent.purpose === "followup" ? "follow-up" : "mail"} go out?
                    </div>
                    <p className="mt-0.5">
                      Sending to {activeDetail.maybeSent.address} was cut off on{" "}
                      {new Date(activeDetail.maybeSent.at).toLocaleString()}. Look in your Sent folder. It will not be sent
                      again until you answer.
                    </p>
                  </div>
                  <div className="flex gap-2">
                    {([true, false] as const).map((sent) => (
                      <button
                        key={String(sent)}
                        type="button"
                        onClick={() => void handleSettleSend(sent)}
                        disabled={settlingSend}
                        className="px-3 py-1.5 rounded-lg bg-white hover:bg-slate-50 text-slate-800 border border-slate-300 font-bold disabled:opacity-50 cursor-pointer"
                      >
                        {sent ? "Yes, it was sent" : "No, it was not"}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Why this match, and the job description to check the letter against */}
              {(job.fit?.reasons?.length || job.raw) && (
                <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-2 text-xs">
                  {job.fit?.reasons?.length ? (
                    <div>
                      <span className="font-bold text-slate-900">{job.fit.skillsUnknown ? "Match" : `Why ${matchText(job.fit)}`}: </span>
                      <span className="text-slate-700">{job.fit.reasons.join(" · ")}</span>
                    </div>
                  ) : null}
                  {job.fit?.location && (
                    <div
                      className={
                        job.fit.location.ok === false
                          ? "font-bold text-rose-700"
                          : job.fit.location.ok
                            ? "text-emerald-700"
                            : "text-amber-800"
                      }
                    >
                      Location: {job.fit.location.note}
                    </div>
                  )}
                  {job.raw && (
                    <details open={!emailBody} className="group">
                      <summary className="cursor-pointer font-bold text-indigo-700 select-none">
                        Job description ({job.raw.length.toLocaleString()} characters)
                      </summary>
                      <p className="mt-2 max-h-72 overflow-y-auto whitespace-pre-wrap leading-relaxed text-slate-700">
                        {job.raw}
                      </p>
                    </details>
                  )}
                </div>
              )}

              {/* View Tabs: Email / Cover Letter / ATS Quick-Fill / Listing Notes */}
              <Tabs.List tone="indigo-solid">
                <Tabs.Tab
                  tone="indigo-solid"
                  active={activeViewTab === "email"}
                  onClick={() => setActiveViewTab("email")}
                  badge={
                    wordCount > 0 ? (
                      <span className="opacity-80 font-mono">({wordCount} words)</span>
                    ) : undefined
                  }
                >
                  {isCompany ? "Pitch Letter" : "Email Application"}
                </Tabs.Tab>

                {!isCompany && (
                  <Tabs.Tab
                    tone="indigo-solid"
                    active={activeViewTab === "form"}
                    onClick={() => {
                      setActiveViewTab("form");
                      if (!formAnswers && !loadingAnswers) void handleLoadFormAnswers();
                    }}
                    badge={
                      activeJob.applyUrl && !activeJob.contactEmail ? (
                        <span className="size-1.5 rounded-full bg-emerald-500 animate-pulse" />
                      ) : undefined
                    }
                  >
                    📋 ATS Quick-Fill
                  </Tabs.Tab>
                )}

                {!isCompany && detail?.draft?.coverLetter && (
                  <Tabs.Tab
                    tone="indigo-solid"
                    active={activeViewTab === "cover"}
                    onClick={() => setActiveViewTab("cover")}
                  >
                    Cover Letter
                  </Tabs.Tab>
                )}

                <Tabs.Tab
                  tone="indigo-solid"
                  size="md-medium"
                  active={activeViewTab === "notes"}
                  onClick={() => setActiveViewTab("notes")}
                >
                  {isCompany ? "Lead Details" : "Job Listing Details"}
                </Tabs.Tab>
              </Tabs.List>

              {/* Tab 1: Email View */}
              {activeViewTab === "email" && (
                <div className="space-y-4">
                  {!!activeDetail?.requirements?.length && !activeDetail.job.sentAt && (
                    <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-xs text-amber-900 space-y-1">
                      <div className="font-bold">The post asks for this. Check your letter before sending.</div>
                      {activeDetail.requirements.map((line) => (
                        <div key={line}>{line}</div>
                      ))}
                    </div>
                  )}

                  {activeDetail?.cvChanged && (
                    <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-xs text-amber-900">
                      <span className="font-bold">Your CV changed after this letter was written.</span> Regenerate it to use
                      the new facts, or press Save Edits to keep this one.
                    </div>
                  )}

                  {/* "Did this mail go out?" above already says why, and holds the answer buttons. */}
                  {activeDetail?.blockedReason && activeDetail.maybeSent?.purpose !== "application" && (
                    <div className="p-3 rounded-2xl bg-rose-50 border border-rose-200 text-xs font-bold text-rose-800 whitespace-pre-wrap">
                      {isCompany ? activeDetail.blockedReason : `This letter cannot be sent yet: ${activeDetail.blockedReason}`}
                    </div>
                  )}

                  {isCompany && !!activeDetail?.draftIssues?.length && (
                    <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-xs text-amber-900 space-y-1">
                      <div className="font-bold">Claim guard flagged the saved draft:</div>
                      {activeDetail.draftIssues.map((issue, idx) => (
                        <div key={`${issue.kind}-${idx}`}>
                          <span className="font-semibold">{issue.kind}:</span> {issue.detail}
                        </div>
                      ))}
                    </div>
                  )}

                  {showNoEmailActions && (
                    <div className="p-4 rounded-2xl bg-amber-50/80 border border-amber-200 space-y-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="font-black text-amber-950">No recipient email on file</div>
                          <p className="text-amber-800 mt-0.5">
                            Copy the letter and apply via link, mark it applied, or add a recipient email to move it to ready.
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={handleCopyBody}
                            disabled={!emailBody}
                            className="px-3 py-1.5 rounded-lg bg-white hover:bg-slate-50 text-slate-800 border border-slate-300 font-bold disabled:opacity-50 cursor-pointer"
                          >
                            Copy letter
                          </button>
                          {activeJob.applyUrl && (
                            <Button
                              href={activeJob.applyUrl}
                              target="_blank"
                              rel="noreferrer"
                              variant="primary-solid"
                              size="xs-md"
                            >
                              Open apply link ↗
                            </Button>
                          )}
                          <Button
                            variant="success"
                            size="xs-md"
                            onClick={() => void handleMarkApplied()}
                            disabled={markingApplied}
                          >
                            {markingApplied ? "Saving…" : "Mark as applied"}
                          </Button>
                        </div>
                      </div>

                      <div className="space-y-1.5 pt-2 border-t border-amber-200/80">
                        <label htmlFor="drawer-add-recipient-email" className="block font-bold text-slate-800">
                          Add recipient email
                        </label>
                        <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
                          <input
                            id="drawer-add-recipient-email"
                            type="email"
                            value={recipientEmailInput}
                            onChange={(e) => {
                              setRecipientEmailInput(e.target.value);
                              if (recipientEmailError) setRecipientEmailError(null);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void handleSaveRecipientEmail();
                              }
                            }}
                            placeholder="hiring@company.com"
                            className="flex-1 min-w-[200px] px-3 py-2 rounded-xl border border-slate-300 bg-white text-slate-900 text-xs font-mono focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100"
                          />
                          <Button
                            variant="dark"
                            size="sm-tall"
                            onClick={() => void handleSaveRecipientEmail()}
                            disabled={savingRecipientEmail}
                            className="shrink-0"
                          >
                            {savingRecipientEmail ? "Saving…" : "Save email"}
                          </Button>
                        </div>
                        {recipientEmailError && (
                          <p className="text-rose-700 font-semibold">{recipientEmailError}</p>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Email Headers Card */}
                  <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 text-xs space-y-2 font-mono">
                    {!isCompany && (
                      <div className="flex items-center gap-2">
                        <AccountSelect accounts={health?.smtpAccounts} value={account} onChange={setAccount} />
                      </div>
                    )}
                    <div className="flex items-center gap-2">
                      <span className="text-slate-500 w-20 shrink-0 font-sans">To:</span>
                      <span className={activeJob.contactEmail ? "text-emerald-700 font-bold truncate" : "text-slate-500 font-semibold truncate"}>
                        {activeJob.contactEmail || "No direct email on record"}
                      </span>
                    </div>
                    {!isCompany && (
                      <div className="flex items-center gap-2">
                        <span className="text-slate-500 w-20 shrink-0 font-sans">Attached:</span>
                        <span className="inline-flex items-center gap-1 text-slate-700 bg-white border border-slate-200 px-2 py-0.5 rounded-lg text-xs font-semibold">
                          📄 {cv?.resumeLabel || "CV"}.pdf
                        </span>
                      </div>
                    )}
                  </div>

                  {isCompany && companyPreview && (
                    <div className="p-4 rounded-2xl bg-emerald-50/70 border border-emerald-200 space-y-2 text-xs">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <span className="font-black text-emerald-900">
                          Ready to send (exact preview)
                        </span>
                        <span className="font-mono text-emerald-800">
                          Mailbox {companyPreview.account} · {companyPreview.sentToday}/{companyPreview.dailyLimit} today
                        </span>
                      </div>
                      <pre className="p-3 rounded-xl bg-white border border-emerald-200/80 text-slate-800 whitespace-pre-wrap font-mono text-[11px] leading-relaxed max-h-60 overflow-y-auto">
                        {companyPreview.preview}
                      </pre>
                    </div>
                  )}

                  {!isCompany && inReviewQueue && activeDetail?.preview && !activeJob.sentAt && !isDraftEdited && (
                    <div className="p-4 rounded-2xl bg-emerald-50/70 border border-emerald-200 space-y-2 text-xs">
                      <span className="font-black text-emerald-900 block">
                        Exact email preview
                      </span>
                      <pre className="p-3 rounded-xl bg-white border border-emerald-200/80 text-slate-800 whitespace-pre-wrap font-mono text-[11px] leading-relaxed max-h-60 overflow-y-auto">
                        {activeDetail.preview}
                      </pre>
                    </div>
                  )}

                  {/* Subject Line Input */}
                  <Field label="Email Subject Line">
                    <Input
                      type="text"
                      variant="white-ring"
                      size="lg"
                      value={subject}
                      onChange={(e) => {
                        setSubject(e.target.value);
                        if (isCompany) setCompanyPreview(null);
                      }}
                      placeholder="Subject line..."
                      className="font-bold shadow-xs transition-all"
                    />
                  </Field>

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
                        {!isCompany && activeJob.contactEmail && (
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
                    <Textarea
                      rows={12}
                      variant="body"
                      size="panel"
                      value={emailBody}
                      onChange={(e) => {
                        setEmailBody(e.target.value);
                        if (isCompany) setCompanyPreview(null);
                      }}
                      placeholder={
                        isCompany
                          ? "Click 'Draft Pitch' above to assemble a pitch from company.json and facts.md..."
                          : "Click 'Draft Application' above to write a letter from this job's description..."
                      }
                      className="leading-relaxed font-sans resize-none shadow-xs transition-all"
                    />
                  </div>

                  {emailBody && (
                    <div className="flex justify-end">
                      <Button
                        variant="neutral"
                        size="compact"
                        onClick={handleSaveDraftEdits}
                        disabled={savingDraft || (isCompany && !detail?.draft)}
                        className="transition-all"
                      >
                        {savingDraft ? "Saving..." : isCompany ? "Save Pitch Edits" : "Save Edits"}
                      </Button>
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
                      <Card radius="2xl" padding="md" className="space-y-2 shadow-xs">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-slate-900">
                            Question: "Why do you want to work at {job.company}?"
                          </span>
                          <Button
                            variant="neutral-indigo"
                            size="row-xs"
                            onClick={() => copyField(formAnswers.whyJoin, "whyJoin")}
                            className="transition-colors flex items-center gap-1"
                          >
                            {copiedField === "whyJoin" ? "✓ Copied!" : "📋 Copy Answer"}
                          </Button>
                        </div>
                        <p className="text-xs text-slate-700 leading-relaxed bg-slate-50 p-3 rounded-xl border border-slate-100 font-sans">
                          {formAnswers.whyJoin}
                        </p>
                      </Card>

                      {/* Answer 2: Relevant Experience */}
                      <Card radius="2xl" padding="md" className="space-y-2 shadow-xs">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-slate-900">
                            Question: "Relevant experience & technical highlights for {job.role}"
                          </span>
                          <Button
                            variant="neutral-indigo"
                            size="row-xs"
                            onClick={() => copyField(formAnswers.relevantExperience, "relevantExperience")}
                            className="transition-colors flex items-center gap-1"
                          >
                            {copiedField === "relevantExperience" ? "✓ Copied!" : "📋 Copy Answer"}
                          </Button>
                        </div>
                        <p className="text-xs text-slate-700 leading-relaxed bg-slate-50 p-3 rounded-xl border border-slate-100 font-sans whitespace-pre-wrap">
                          {formAnswers.relevantExperience}
                        </p>
                      </Card>

                      {/* Answer 3: Cover Note */}
                      <Card radius="2xl" padding="md" className="space-y-2 shadow-xs">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-slate-900">
                            Note to Hiring Manager / Elevator Pitch
                          </span>
                          <Button
                            variant="neutral-indigo"
                            size="row-xs"
                            onClick={() => copyField(formAnswers.coverNote, "coverNote")}
                            className="transition-colors flex items-center gap-1"
                          >
                            {copiedField === "coverNote" ? "✓ Copied!" : "📋 Copy Pitch"}
                          </Button>
                        </div>
                        <p className="text-xs text-slate-700 leading-relaxed bg-slate-50 p-3 rounded-xl border border-slate-100 font-sans whitespace-pre-wrap">
                          {formAnswers.coverNote}
                        </p>
                      </Card>

                      {/* Quick Facts Grid */}
                      <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-3">
                        <h5 className="text-xs font-extrabold uppercase text-slate-500 tracking-wider">
                          Quick Candidate Facts (1-Click Copy)
                        </h5>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                          {(
                            [
                              ["notice", "Notice Period", formAnswers.quickFacts.noticePeriod],
                              ["visa", "Visa / Work Auth", formAnswers.quickFacts.visaStatus],
                              ["salary", "Salary Expectation", formAnswers.quickFacts.salaryExpectation],
                              ["phone", "Phone", formAnswers.quickFacts.phone],
                            ] as const
                          ).map(([key, label, value]) => (
                            <div key={key} className="flex items-center justify-between p-2.5 rounded-xl bg-white border border-slate-200">
                              <div className="truncate mr-2">
                                <span className="text-slate-400 block text-xs font-bold">{label}</span>
                                <span className={value ? "font-semibold text-slate-800" : "text-amber-800"}>
                                  {value || "Not answered yet. Add it in Profile."}
                                </span>
                              </div>
                              {value && (
                                <button
                                  type="button"
                                  onClick={() => copyField(value, key)}
                                  className="text-xs text-indigo-600 font-bold hover:underline cursor-pointer"
                                >
                                  {copiedField === key ? "Copied!" : "Copy"}
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="p-8 text-center rounded-2xl border-2 border-dashed border-slate-200 space-y-2">
                      <p className="text-xs text-slate-600 font-medium">
                        Generate tailored answers for this specific opening based on your CV.
                      </p>
                      <Button
                        variant="primary-solid"
                        size="compact"
                        onClick={handleLoadFormAnswers}
                        className="shadow-xs transition-all"
                      >
                        ⚡ Generate Form Answers
                      </Button>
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
                  className={`px-2.5 py-1 rounded-lg text-xs font-black transition-all ${
                    isActive
                      ? activeClass
                      : "bg-white text-slate-600 hover:text-slate-900 hover:bg-slate-100 border border-slate-200"
                  }`}
                >
                  {st.charAt(0) + st.slice(1).toLowerCase()}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 [&>button]:whitespace-nowrap">
            <Button
              variant="danger-text"
              size="compact"
              onClick={handleDelete}
              disabled={deleting}
              className="transition-colors"
              title="Delete this job. It won't come back on the next fetch."
            >
              {deleting ? "Deleting…" : "Delete job"}
            </Button>
            <Button
              variant="ghost-slate"
              size="compact"
              onClick={onClose}
              className="hover:text-slate-900 transition-colors"
            >
              Close
            </Button>

            {!isCompany && activeJob.contactEmail && (
              <Button
                variant="neutral-strong"
                size="compact-tall"
                onClick={handleTestSendEmail}
                disabled={sendingTest || !emailBody}
                className="transition-all flex items-center gap-1.5 shadow-xs"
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
              </Button>
            )}

            {isCompany ? (
              <>
                {activeJob.contactEmail && activeDetail?.draft && !activeJob.sentAt && (
                  <>
                    <Button
                      variant="neutral-strong"
                      size="compact-tall"
                      onClick={handlePreviewCompanyEmail}
                      disabled={previewing || sending}
                      className="transition-all"
                    >
                      {previewing ? "Previewing…" : companyPreview ? "Refresh preview" : "Preview email"}
                    </Button>
                    <Button
                      variant="success-strong"
                      size="wide-tall-black"
                      onClick={handleSendCompanyEmail}
                      disabled={sending || !companyPreview || !health?.sendingArmed}
                      title={
                        !health?.sendingArmed
                          ? "Set ALLOW_SEND=1 and configure this company mailbox in .env"
                          : !companyPreview
                            ? "Preview the exact message first"
                            : "Send this one pitch email"
                      }
                      className="transition-all"
                    >
                      {sending ? "Sending…" : "Send pitch"}
                    </Button>
                  </>
                )}
                {!activeJob.contactEmail && activeDetail?.draft && !activeJob.sentAt && (
                  <Button
                    variant="neutral-strong"
                    size="compact-tall"
                    onClick={() => void handleMarkApplied()}
                    disabled={markingApplied}
                    className="transition-all"
                  >
                    {markingApplied ? "Saving…" : "Mark as applied"}
                  </Button>
                )}
                {activeJob.applyUrl ? (
                  <Button
                    href={activeJob.applyUrl}
                    target="_blank"
                    rel="noreferrer"
                    variant="primary-strong"
                    size="wide-tall-black"
                    className="transition-all flex items-center gap-1.5"
                  >
                    {activeJob.contactEmail ? "Visit Website ↗" : "Open apply link ↗"}
                  </Button>
                ) : null}
                {([
                  ["Company site", activeJob.companyUrl],
                  ["Careers page", activeJob.careersUrl],
                  ["Contact page", activeJob.companyContactUrl],
                ] as const).map(([label, href]) =>
                  href ? (
                    <Button
                      key={label}
                      href={href}
                      target="_blank"
                      rel="noreferrer"
                      variant="outline-slate"
                      size="sm-xl-tall"
                      className="transition-all"
                    >
                      {label} ↗
                    </Button>
                  ) : null,
                )}
              </>
            ) : activeJob.contactEmail ? (
              !activeJob.sentAt && (
                <Button
                  variant="success-strong"
                  size="wide-tall-black"
                  onClick={handleSendEmail}
                  disabled={sending || !emailBody}
                  className="transition-all flex items-center gap-2 hover:scale-[1.02] active:scale-[0.98]"
                >
                  {sending ? (
                    <>
                      <svg className="w-3.5 h-3.5 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                      </svg>
                      <span>Sending…</span>
                    </>
                  ) : (
                    <>
                      <span>🚀</span>
                      <span>Send application</span>
                    </>
                  )}
                </Button>
              )
            ) : activeJob.applyUrl ? (
              <div className="flex items-center gap-2">
                <Button
                  variant="neutral-strong"
                  size="compact-tall"
                  onClick={() => void handleMarkApplied()}
                  disabled={markingApplied}
                  className="transition-all flex items-center gap-1"
                  title="Mark this job as applied via web form"
                >
                  <span>✓</span>
                  <span>{markingApplied ? "Saving…" : "Mark as applied"}</span>
                </Button>
                <Button
                  href={activeJob.applyUrl}
                  target="_blank"
                  rel="noreferrer"
                  variant="primary-strong"
                  size="wide-tall-black"
                  className="transition-all flex items-center gap-1.5"
                >
                  Open apply link ↗
                </Button>
              </div>
            ) : null}

            {inReviewQueue && nextDraft && onNextDraft && (
              <Button
                variant="dark"
                size="compact-tall-black"
                onClick={onNextDraft}
                className="transition-all"
              >
                Next draft →
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
