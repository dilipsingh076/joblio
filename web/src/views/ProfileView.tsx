import React, { useState, useEffect } from "react";
import { CvDetailsCard } from "../components/CvDetailsCard";
import { MailboxesSection } from "../components/MailboxesSection";
import { WorkPreferences } from "../components/WorkPreferences";
import { api, type AiUsage, type Health, type CvStatus, type Sender, type ResumeLibrary, type ResumeEntry } from "../api";
import { useToast } from "../components/Toast";
import { Badge, Button, Card, Field, IconButton, Input, Tabs } from "../primitives";

interface ProfileViewProps {
  health?: Health;
  cv?: CvStatus;
  onRefresh: () => void;
}

export function ProfileView({ health, cv, onRefresh }: ProfileViewProps) {
  const { toast } = useToast();
  const [subTab, setSubTab] = useState<"candidate" | "resumes" | "answers" | "mailboxes" | "engine">("candidate");

  // Candidate Sender Profile State
  const [sender, setSender] = useState<Sender>({ name: "", email: "", phone: "", location: "", links: {} });
  const [loadingSender, setLoadingSender] = useState(true);
  const [savingSender, setSavingSender] = useState(false);

  // Resume Library State
  const [library, setLibrary] = useState<ResumeLibrary | null>(null);
  const [loadingLibrary, setLoadingLibrary] = useState(false);
  const [uploadingResume, setUploadingResume] = useState(false);
  const [showCvText, setShowCvText] = useState(false);
  const [viewingResumeText, setViewingResumeText] = useState<{ label: string; text: string } | null>(null);
  const [loadingResumeTextId, setLoadingResumeTextId] = useState<string | null>(null);

  // Answers State
  const [answers, setAnswers] = useState<Array<{ key: string; label: string; value: string; placeholder: string; help: string }>>([]);
  const [loadingAnswers, setLoadingAnswers] = useState(false);
  const [savingAnswers, setSavingAnswers] = useState(false);

  // Ollama test state
  const [testPrompt, setTestPrompt] = useState("Say 'Ollama is ready for Joblio' in 10 words");
  const [testResponse, setTestResponse] = useState<string | null>(null);
  const [testingOllama, setTestingOllama] = useState(false);

  // AI provider & monthly usage state
  const [aiUsage, setAiUsage] = useState<AiUsage | null>(null);

  // Load Candidate Profile
  useEffect(() => {
    async function loadSender() {
      try {
        const data = await api.sender();
        setSender({
          name: data.name || "",
          email: data.email || "",
          phone: data.phone || "",
          location: data.location || "",
          links: data.links || { LinkedIn: "", GitHub: "" },
        });
      } catch {
        toast("Failed to load sender profile", "error");
      } finally {
        setLoadingSender(false);
      }
    }
    void loadSender();
  }, [toast]);

  // Load Resumes
  const loadResumes = async () => {
    setLoadingLibrary(true);
    try {
      const data = await api.resumes();
      setLibrary(data);
    } catch {
      toast("Could not load resumes", "error");
    } finally {
      setLoadingLibrary(false);
    }
  };

  // Load Answers
  const loadAnswers = async () => {
    setLoadingAnswers(true);
    try {
      const data = await api.answers();
      setAnswers(data.fields.map(f => ({
        key: f.key,
        label: f.label,
        value: f.value || "",
        placeholder: f.placeholder,
        help: f.help,
      })));
    } catch {
      toast("Could not load standing answers", "error");
    } finally {
      setLoadingAnswers(false);
    }
  };

  useEffect(() => {
    if (subTab === "resumes") void loadResumes();
    if (subTab === "answers") void loadAnswers();
    if (subTab === "engine") {
      api.aiUsage().then(setAiUsage).catch(() => {});
    }
  }, [subTab]);

  const handleSaveSender = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSender(true);
    try {
      await api.saveSender(sender);
      toast("Profile details saved successfully!", "success");
      onRefresh();
    } catch (err) {
      toast((err as Error).message || "Failed to save profile", "error");
    } finally {
      setSavingSender(false);
    }
  };

  const handleSaveAnswers = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingAnswers(true);
    try {
      const patch = Object.fromEntries(answers.map(a => [a.key, a.value]));
      await api.saveAnswers(patch);
      toast("Standing facts saved to profile/answers.md", "success");
      onRefresh();
    } catch (err) {
      toast((err as Error).message || "Failed to save answers", "error");
    } finally {
      setSavingAnswers(false);
    }
  };

  const handleSelectResume = async (id: string) => {
    try {
      await api.activateResume(id);
      toast("Active resume updated!", "success");
      void loadResumes();
      onRefresh();
    } catch (err) {
      toast((err as Error).message || "Failed to switch resume", "error");
    }
  };

  const handleUploadResume = async (file: File) => {
    setUploadingResume(true);
    try {
      await api.addResume(file);
      toast(`Added "${file.name}" to resume library`, "success");
      void loadResumes();
      onRefresh();
    } catch (err) {
      toast((err as Error).message || "Resume upload failed", "error");
    } finally {
      setUploadingResume(false);
    }
  };

  const handleViewResumeText = async (r: ResumeEntry) => {
    setLoadingResumeTextId(r.id);
    try {
      const data = await api.resumeText(r.id);
      setViewingResumeText({ label: r.label, text: data.text });
    } catch (err) {
      toast((err as Error).message || "Failed to load resume text", "error");
    } finally {
      setLoadingResumeTextId(null);
    }
  };

  const handleRenameResume = async (r: ResumeEntry) => {
    const next = prompt("Enter new label for this resume:", r.label);
    if (!next || next.trim() === r.label) return;
    try {
      await api.renameResume(r.id, next.trim());
      toast(`Renamed resume to "${next.trim()}"`, "success");
      void loadResumes();
      onRefresh();
    } catch (err) {
      toast((err as Error).message || "Failed to rename resume", "error");
    }
  };

  const handleDeleteResume = async (r: ResumeEntry) => {
    if (!confirm(`Are you sure you want to delete "${r.label}"?`)) return;
    try {
      await api.deleteResume(r.id);
      toast(`Deleted resume "${r.label}"`, "success");
      void loadResumes();
      onRefresh();
    } catch (err) {
      toast((err as Error).message || "Failed to delete resume", "error");
    }
  };

  const handleTestOllama = async () => {
    setTestingOllama(true);
    setTestResponse(null);
    try {
      const res = await api.testOllama(testPrompt);
      if (res.success && res.content) {
        setTestResponse(res.content);
        toast(`Ollama test completed using ${res.model || "local model"}!`, "success");
      } else {
        setTestResponse(res.error || "No response received from local Ollama engine");
        toast(res.error || "Ollama is currently unreachable", "error");
      }
    } catch (err) {
      setTestResponse(`Error: ${(err as Error).message}`);
      toast("Ollama test failed", "error");
    } finally {
      setTestingOllama(false);
    }
  };

  return (
    <div className={`grid gap-3 items-start animate-fade-in [&>:first-child]:col-span-full ${subTab === "candidate" ? "xl:grid-cols-[2fr_3fr]" : ""}`}>
      {/* Header Banner - Aura Light */}
      <Card variant="elevated" radius="3xl" padding="panel" className="flex flex-col sm:flex-row sm:items-center justify-between gap-5 backdrop-blur-xl">
        <div className="flex items-center gap-4">
          <div className="size-16 rounded-2xl bg-gradient-to-tr from-indigo-600 via-violet-600 to-purple-600 flex items-center justify-center text-2xl font-black text-white shadow-md shadow-indigo-500/20 ring-4 ring-indigo-50">
            {sender.name ? sender.name.split(" ").map(n => n[0]).slice(0, 2).join("").toUpperCase() : "?"}
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-2xl font-black tracking-tight text-slate-900">
                {sender.name || "Your name"}
              </h1>
              <span className="size-2 rounded-full bg-emerald-500 animate-pulse" />
            </div>
            <p className="text-xs text-slate-600 font-medium mt-0.5">
              {[cv?.resumeLabel, sender.location].filter(Boolean).join(" · ") || "Add your details below"}
            </p>
            <div className="flex flex-wrap items-center gap-2 mt-2">
              <Badge
                tone={health?.sendingArmed ? "emerald" : "slate"}
                size="pill-sm-bold"
                bordered
                className="inline-flex items-center gap-1.5 shadow-xs"
              >
                <span className={`size-1.5 rounded-full ${health?.sendingArmed ? "bg-emerald-500" : "bg-slate-400"}`} />
                {health?.sendingArmed ? "Email sending on" : "Email sending off (test mode)"}
              </Badge>
              <Badge tone="purple" size="pill-sm-bold" bordered className="inline-flex items-center gap-1.5">
                Ollama: {health?.ollama?.model || "llama3.2:latest"}
              </Badge>
            </div>
          </div>
        </div>

        {/* Sub-navigation Tabs */}
        <Tabs.List tone="indigo-panel">
          <Tabs.Tab
            tone="indigo-panel"
            active={subTab === "candidate"}
            onClick={() => setSubTab("candidate")}
          >
            Candidate Info
          </Tabs.Tab>
          <Tabs.Tab
            tone="indigo-panel"
            active={subTab === "resumes"}
            onClick={() => setSubTab("resumes")}
          >
            Resume &amp; CV
          </Tabs.Tab>
          <Tabs.Tab
            tone="indigo-panel"
            active={subTab === "answers"}
            onClick={() => setSubTab("answers")}
          >
            Standing Facts (Q&amp;A)
          </Tabs.Tab>
          <Tabs.Tab
            tone="indigo-panel"
            active={subTab === "mailboxes"}
            onClick={() => setSubTab("mailboxes")}
          >
            Mailboxes
          </Tabs.Tab>
          <Tabs.Tab
            tone="indigo-panel"
            active={subTab === "engine"}
            onClick={() => setSubTab("engine")}
          >
            AI &amp; SMTP Engine
          </Tabs.Tab>
        </Tabs.List>
      </Card>

      {subTab === "candidate" && <WorkPreferences onSaved={onRefresh} />}

      {/* Subtab 1: Candidate Info */}
      {subTab === "candidate" && (
        <Card variant="elevated" radius="3xl" padding="panel" className="space-y-6">
          <div>
            <h2 className="text-lg font-black text-slate-900 tracking-tight">Candidate Profile & Sender Details</h2>
            <p className="text-xs text-slate-500 mt-1">
              These details are quoted in your emails, cover letters, and email signatures when applying.
            </p>
          </div>

          {loadingSender ? (
            <div className="animate-pulse space-y-4">
              <div className="h-10 bg-slate-100 rounded-xl w-full" />
              <div className="h-10 bg-slate-100 rounded-xl w-full" />
            </div>
          ) : (
            <form onSubmit={handleSaveSender} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Field label="Full Name">
                  <Input
                    type="text"
                    required
                    variant="subtle"
                    size="lg"
                    value={sender.name}
                    onChange={(e) => setSender({ ...sender, name: e.target.value })}
                    className="font-semibold transition-all shadow-xs"
                  />
                </Field>

                <Field label="Email Address (Gmail SMTP Sender)">
                  <Input
                    type="email"
                    required
                    variant="subtle-emerald"
                    size="lg"
                    value={sender.email}
                    onChange={(e) => setSender({ ...sender, email: e.target.value })}
                    className="font-mono font-bold transition-all shadow-xs"
                  />
                </Field>

                <Field label="Phone Number">
                  <Input
                    type="text"
                    variant="subtle"
                    size="lg"
                    value={sender.phone || ""}
                    onChange={(e) => setSender({ ...sender, phone: e.target.value })}
                    placeholder="+91 76651 35229"
                    className="transition-all shadow-xs"
                  />
                </Field>

                <Field label="Location">
                  <Input
                    type="text"
                    variant="subtle"
                    size="lg"
                    value={sender.location || ""}
                    onChange={(e) => setSender({ ...sender, location: e.target.value })}
                    placeholder="Thane, Maharashtra"
                    className="transition-all shadow-xs"
                  />
                </Field>

                <Field label="LinkedIn Profile URL">
                  <Input
                    type="url"
                    variant="subtle"
                    size="lg"
                    value={sender.links?.LinkedIn || ""}
                    onChange={(e) =>
                      setSender({
                        ...sender,
                        links: { ...sender.links, LinkedIn: e.target.value },
                      })
                    }
                    placeholder="https://linkedin.com/in/..."
                    className="transition-all shadow-xs"
                  />
                </Field>

                <Field label="GitHub Profile URL">
                  <Input
                    type="url"
                    variant="subtle"
                    size="lg"
                    value={sender.links?.GitHub || ""}
                    onChange={(e) =>
                      setSender({
                        ...sender,
                        links: { ...sender.links, GitHub: e.target.value },
                      })
                    }
                    placeholder="https://github.com/..."
                    className="transition-all shadow-xs"
                  />
                </Field>
              </div>

              <div className="flex justify-end pt-4 border-t border-slate-100">
                <Button
                  type="submit"
                  variant="primary-strong"
                  size="lg-wide"
                  disabled={savingSender}
                  className="transition-all hover:scale-[1.02] active:scale-[0.98]"
                >
                  {savingSender ? "Saving..." : "Save Candidate Info"}
                </Button>
              </div>
            </form>
          )}
        </Card>
      )}

      {/* Subtab 2: Resume & CV */}
      {subTab === "resumes" && (
        <div className="space-y-6">
          {/* Active Resume Showcase */}
          <Card variant="elevated" radius="3xl" padding="panel" className="space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <Badge tone="indigo" size="pill-lg" bordered className="uppercase tracking-wider">
                  Active Resume
                </Badge>
                <h2 className="text-xl font-black text-slate-900 mt-1.5 tracking-tight">
                  {cv?.resumeLabel || "FULL STACK WEB DEVELOPER"}
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  This CV is attached as a PDF to all outgoing emails and used by Ollama to ground your applications.
                </p>
              </div>

              <div className="flex items-center gap-2">
                <Button
                  variant="neutral"
                  size="sm-tall"
                  onClick={() => setShowCvText(!showCvText)}
                  className="transition-all"
                >
                  {showCvText ? "Hide Markdown Text" : "View Markdown CV"}
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2">
              <div className="p-3.5 rounded-2xl bg-slate-50/80 border border-slate-200/80">
                <div className="text-xs font-bold text-slate-500">CV Length</div>
                <div className="text-sm font-black text-slate-900 mt-0.5 font-mono">
                  {cv?.chars ? `${(cv.chars / 1000).toFixed(1)}k chars` : "5.3k chars"}
                </div>
              </div>
              <div className="p-3.5 rounded-2xl bg-slate-50/80 border border-slate-200/80">
                <div className="text-xs font-bold text-slate-500">PDF Attachment</div>
                <div className="text-sm font-black text-emerald-600 mt-0.5 flex items-center gap-1.5">
                  <span className="size-2 rounded-full bg-emerald-500 animate-pulse" />
                  cv.pdf Armed
                </div>
              </div>
              <div className="p-3.5 rounded-2xl bg-slate-50/80 border border-slate-200/80">
                <div className="text-xs font-bold text-slate-500">Grounding</div>
                <div className="text-sm font-black text-indigo-600 mt-0.5">
                  Anti-Hallucination
                </div>
              </div>
              <div className="p-3.5 rounded-2xl bg-slate-50/80 border border-slate-200/80">
                <div className="text-xs font-bold text-slate-500">Total Resumes</div>
                <div className="text-sm font-black text-slate-900 mt-0.5 font-mono">
                  {library?.resumes.length || 1} available
                </div>
              </div>
            </div>

            {/* Markdown CV Viewer */}
            {showCvText && (
              <div className="mt-4 p-5 rounded-2xl bg-slate-900 text-slate-100 font-mono text-xs max-h-80 overflow-y-auto border border-slate-800 shadow-inner">
                <pre className="whitespace-pre-wrap leading-relaxed">{cv?.preview || "No preview loaded."}</pre>
              </div>
            )}
          </Card>

          {library?.active && <CvDetailsCard resumeId={library.active} onChanged={onRefresh} />}

          {/* All Resumes in Library */}
          <Card variant="elevated" radius="3xl" padding="panel" className="space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-black text-slate-900">Resume Library</h3>
              <label className="cursor-pointer px-4 py-2 rounded-xl text-xs font-black bg-indigo-600 hover:bg-indigo-700 text-white shadow-sm transition-all flex items-center gap-2 hover:scale-[1.02] active:scale-[0.98]">
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                </svg>
                <span>{uploadingResume ? "Uploading..." : "Upload New Resume (PDF)"}</span>
                <input
                  type="file"
                  accept=".pdf,.docx"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleUploadResume(f);
                  }}
                />
              </label>
            </div>

            {loadingLibrary ? (
              <div className="h-20 animate-pulse bg-slate-100 rounded-2xl" />
            ) : library?.resumes && library.resumes.length > 0 ? (
              <div className="space-y-3">
                {library.resumes.map((r) => {
                  const isActive = r.id === library.active;
                  return (
                    <div
                      key={r.id}
                      className={`p-4 rounded-2xl border transition-all flex items-center justify-between gap-4 ${
                        isActive
                          ? "bg-indigo-50/60 border-indigo-300 shadow-sm ring-1 ring-indigo-200"
                          : "bg-white border-slate-200/80 hover:border-slate-300"
                      }`}
                    >
                      <div className="flex items-center gap-3.5">
                        <div className={`p-2.5 rounded-xl ${isActive ? "bg-indigo-600 text-white shadow-sm" : "bg-slate-100 text-slate-500"}`}>
                          <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                          </svg>
                        </div>
                        <div>
                          <div className="font-extrabold text-sm text-slate-900 flex items-center gap-2">
                            {r.label}
                            {isActive && (
                              <span className="px-2.5 py-0.5 rounded-full text-xs font-black bg-indigo-600 text-white shadow-xs">
                                Active
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-slate-500 font-mono mt-0.5">
                            {r.filename} · {(r.chars / 1000).toFixed(1)}k chars · Sections: {r.sections.join(", ")}
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <Button
                          variant="neutral"
                          size="xs-xl"
                          onClick={() => void handleViewResumeText(r)}
                          disabled={loadingResumeTextId === r.id}
                          className="transition-colors"
                        >
                          {loadingResumeTextId === r.id ? "Loading..." : "View Text"}
                        </Button>

                        <Button
                          variant="neutral"
                          size="xs-xl"
                          onClick={() => void handleRenameResume(r)}
                          className="transition-colors"
                        >
                          Rename
                        </Button>

                        {!isActive && (
                          <>
                            <button
                              type="button"
                              onClick={() => void handleSelectResume(r.id)}
                              className="px-3 py-1.5 rounded-xl text-xs font-black bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-300 transition-colors shadow-xs"
                            >
                              Make Active
                            </button>

                            <button
                              type="button"
                              onClick={() => void handleDeleteResume(r)}
                              className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg transition-colors"
                              title="Delete resume"
                            >
                              🗑️
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-slate-500">No resumes stored in library.</p>
            )}
          </Card>

          {/* Modal to view extracted resume text */}
          {viewingResumeText && (
            <div
              className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4 animate-fade-in"
              onClick={() => setViewingResumeText(null)}
            >
              <div
                className="bg-white border border-slate-200 rounded-3xl max-w-2xl w-full max-h-[80vh] flex flex-col shadow-2xl text-slate-900"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="p-5 border-b border-slate-100 flex items-center justify-between">
                  <div>
                    <h3 className="font-black text-sm text-slate-900">
                      Extracted Text: {viewingResumeText.label}
                    </h3>
                    <p className="text-xs text-slate-500">Grounding text utilized by Ollama for your applications</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="soft-indigo"
                      size="xs-xl"
                      onClick={() => {
                        navigator.clipboard.writeText(viewingResumeText.text);
                        toast("Resume text copied!", "success");
                      }}
                      className="transition-colors"
                    >
                      Copy Text
                    </Button>
                    <IconButton
                      variant="ghost-plain"
                      size="sm"
                      onClick={() => setViewingResumeText(null)}
                    >
                      ✕
                    </IconButton>
                  </div>
                </div>

                <div className="p-5 overflow-y-auto flex-1 font-mono text-xs text-slate-700 whitespace-pre-wrap leading-relaxed bg-slate-50/70 rounded-b-3xl">
                  {viewingResumeText.text}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Subtab 3: Standing Answers (answers.md) */}
      {subTab === "answers" && (
        <Card variant="elevated" radius="3xl" padding="panel" className="space-y-6">
          <div>
            <h2 className="text-lg font-black text-slate-900 tracking-tight">Standing Facts & Candidate Answers</h2>
            <p className="text-xs text-slate-500 mt-1">
              Ollama uses these exact facts when recruiters ask screening questions (notice period, visa status, salary, start date).
            </p>
          </div>

          {loadingAnswers ? (
            <div className="space-y-3 animate-pulse">
              <div className="h-10 bg-slate-100 rounded-xl" />
              <div className="h-10 bg-slate-100 rounded-xl" />
            </div>
          ) : (
            <form onSubmit={handleSaveAnswers} className="space-y-4">
              <div className="space-y-4">
                {answers.map((ans, idx) => (
                  <div key={ans.key} className="p-4 rounded-2xl bg-slate-50/80 border border-slate-200/80">
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-xs font-black text-slate-900">
                        {ans.label}
                      </label>
                      <span className="text-xs text-slate-500 font-mono">{ans.help}</span>
                    </div>
                    <Input
                      type="text"
                      variant="white-ring"
                      size="lg"
                      value={ans.value}
                      placeholder={ans.placeholder}
                      onChange={(e) => {
                        const next = [...answers];
                        next[idx] = { ...ans, value: e.target.value };
                        setAnswers(next);
                      }}
                      className="mt-1 shadow-xs transition-all"
                    />
                  </div>
                ))}
              </div>

              <div className="flex justify-end pt-4 border-t border-slate-100">
                <Button
                  type="submit"
                  variant="primary-strong"
                  size="lg-wide"
                  disabled={savingAnswers}
                  className="transition-all hover:scale-[1.02] active:scale-[0.98]"
                >
                  {savingAnswers ? "Saving Facts..." : "Save Standing Answers"}
                </Button>
              </div>
            </form>
          )}
        </Card>
      )}

      {/* Subtab 4: Mailboxes */}
      {subTab === "mailboxes" && <MailboxesSection onChanged={onRefresh} />}

      {/* Subtab 5: AI Engine & SMTP */}
      {subTab === "engine" && (
        <div className="space-y-6">
          {/* Ollama Diagnostic Card */}
          <div className="p-6 rounded-3xl bg-white border border-purple-200 shadow-sm space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-3">
              <div className="flex items-center gap-3">
                <div className="p-3 rounded-2xl bg-purple-50 text-purple-700 border border-purple-200">
                  <svg className="w-6 h-6 text-purple-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
                  </svg>
                </div>
                <div>
                  <h3 className="text-lg font-black text-slate-900">Local Ollama LLM Engine</h3>
                  <p className="text-xs text-slate-500">
                    Runs offline on your machine with zero API fees, zero rate limits, and zero data leakage.
                  </p>
                </div>
              </div>

              <Badge tone={health?.ollama?.reachable ? "emerald" : "rose"} size="pill-lg" bordered>
                {health?.ollama?.reachable ? "ONLINE & READY" : "OFFLINE"}
              </Badge>
            </div>

            {aiUsage && (
              <p className="text-xs text-slate-600 font-medium">
                Active AI provider: <span className="font-mono font-bold text-slate-900">{aiUsage.provider}</span>
                {" · "}
                Monthly usage:{" "}
                <span className="font-mono font-bold text-slate-900">
                  {aiUsage.used}
                  {aiUsage.limit !== null ? ` / ${aiUsage.limit}` : " (unlimited)"}
                </span>
              </p>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2">
              <div className="p-3.5 rounded-2xl bg-slate-50/80 border border-slate-200/80">
                <div className="text-xs font-bold text-slate-500">Model Name</div>
                <div className="text-sm font-black text-slate-900 mt-0.5 font-mono">
                  {health?.ollama?.model || "llama3.2:latest"}
                </div>
              </div>
              <div className="p-3.5 rounded-2xl bg-slate-50/80 border border-slate-200/80">
                <div className="text-xs font-bold text-slate-500">Host URL</div>
                <div className="text-sm font-black text-slate-900 mt-0.5 font-mono">
                  {health?.ollama?.host || "http://127.0.0.1:11434"}
                </div>
              </div>
              <div className="p-3.5 rounded-2xl bg-slate-50/80 border border-slate-200/80">
                <div className="text-xs font-bold text-slate-500">Available Models</div>
                <div className="text-sm font-black text-indigo-700 mt-0.5 truncate font-mono">
                  {health?.ollama?.models?.join(", ") || "llama3.2:latest"}
                </div>
              </div>
            </div>

            {/* Test prompt sandbox */}
            <div className="pt-4 border-t border-slate-100 space-y-3">
              <h4 className="text-xs font-black uppercase tracking-wider text-slate-600">Ollama Live Test Sandbox</h4>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={testPrompt}
                  onChange={(e) => setTestPrompt(e.target.value)}
                  className="flex-1 px-3.5 py-2.5 rounded-xl border border-slate-200 bg-slate-50/70 text-slate-900 text-xs font-semibold focus:bg-white focus:border-purple-500 focus:ring-2 focus:ring-purple-100 focus:outline-none transition-all shadow-xs"
                />
                <button
                  type="button"
                  onClick={handleTestOllama}
                  disabled={testingOllama}
                  className="px-5 py-2.5 rounded-xl bg-purple-600 hover:bg-purple-700 text-white text-xs font-black shadow-sm transition-all"
                >
                  {testingOllama ? "Running..." : "Test Generation"}
                </button>
              </div>

              {testResponse && (
                <div className="p-4 rounded-2xl bg-purple-50/80 text-purple-900 text-xs font-mono border border-purple-200">
                  {testResponse}
                </div>
              )}
            </div>
          </div>

          {/* SMTP Delivery Card */}
          <div className="p-6 rounded-3xl bg-white border border-emerald-200 shadow-sm space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-3">
              <div className="flex items-center gap-3">
                <div className="p-3 rounded-2xl bg-emerald-50 text-emerald-700 border border-emerald-200">
                  <svg className="w-6 h-6 text-emerald-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                  </svg>
                </div>
                <div>
                  <h3 className="text-lg font-black text-slate-900">Gmail SMTP Mail Delivery</h3>
                  <p className="text-xs text-slate-500">
                    Sends real applications directly from your own Gmail account with your attached CV.
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <Button
                  variant="outline-indigo"
                  size="sm-tall"
                  onClick={() => setSubTab("mailboxes")}
                >
                  Manage mailboxes
                </Button>
                <Badge tone={health?.sendingArmed ? "emerald" : "amber"} size="pill-lg" bordered>
                  {health?.sendingArmed ? "SENDING ARMED (ALLOW_SEND=1)" : "DRY RUN MODE"}
                </Badge>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2">
              <div className="p-3.5 rounded-2xl bg-slate-50/80 border border-slate-200/80">
                <div className="text-xs font-bold text-slate-500">Mailbox Account</div>
                <div className="text-sm font-black text-emerald-700 mt-0.5 truncate font-mono">
                  {health?.smtp || "dilipsinghf@gmail.com"}
                </div>
              </div>
              <div className="p-3.5 rounded-2xl bg-slate-50/80 border border-slate-200/80">
                <div className="text-xs font-bold text-slate-500">Inter-Email Delay</div>
                <div className="text-sm font-black text-slate-900 mt-0.5 font-mono">
                  {health?.defaultDelaySeconds || 20}s (Anti-Spam Pacing)
                </div>
              </div>
              <div className="p-3.5 rounded-2xl bg-slate-50/80 border border-slate-200/80">
                <div className="text-xs font-bold text-slate-500">Recipient Cooldown</div>
                <div className="text-sm font-black text-slate-900 mt-0.5 font-mono">
                  {health?.addressCooldownDays || 7} Days
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
