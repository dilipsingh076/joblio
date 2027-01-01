import { useState, useEffect, useRef } from "react";
import type { CvStatus, Health, ProfileRecord, Stats } from "../api";
import { Badge, Button, Card, IconButton } from "../primitives";

export type TabKey = "dashboard" | "jobs" | "drafts" | "inbox" | "pipeline" | "linkedin" | "outreach" | "profile";

interface HeaderProps {
  currentTab: TabKey;
  onSelectTab: (tab: TabKey) => void;
  health?: Health;
  stats?: Stats;
  cv?: CvStatus;
  candidateName?: string;
  authEmail?: string;
  onLogout?: () => void;
  profiles: ProfileRecord[];
  activeProfile: ProfileRecord | null;
  onSwitchProfile: (id: string) => void;
  onNewCompany: () => void;
  onRefresh: () => void;
  refreshing: boolean;
}

export function Header({
  currentTab,
  onSelectTab,
  health,
  stats,
  cv,
  candidateName,
  authEmail,
  onLogout,
  profiles,
  activeProfile,
  onSwitchProfile,
  onNewCompany,
  onRefresh,
  refreshing,
}: HeaderProps) {
  const isCompany = activeProfile?.type === "company";
  const emailJobsCount = stats?.withEmail ?? 0;
  // Letters written and not yet sent: the same number as Drafts and the dashboard's Ready.
  const draftedCount = stats?.byStatus?.DRAFTED ?? 0;
  const repliesCount = stats?.byStatus?.REPLIED ?? 0;

  const [engineOpen, setEngineOpen] = useState(false);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const profileDropdownRef = useRef<HTMLDivElement>(null);

  // Enforce single clean light theme (purge dark class)
  useEffect(() => {
    document.documentElement.classList.remove("dark");
    localStorage.removeItem("joblio-theme");
  }, []);

  // Close dropdowns on outside click
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setEngineOpen(false);
      }
      if (profileDropdownRef.current && !profileDropdownRef.current.contains(event.target as Node)) {
        setProfileMenuOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const isEngineReady = isCompany
    ? Boolean(health?.sendingArmed && health?.mailboxFrom)
    : !!health?.ollama?.reachable && !!health?.smtp;
  const isSendingArmed = !!health?.sendingArmed;

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/85 backdrop-blur-2xl transition-colors shadow-xs">
      <div className="mx-auto max-w-[1600px] px-4 sm:px-6 lg:px-8">
        <div className="flex h-16 items-center justify-between gap-4">
          {/* Left: Brand */}
          <button
            type="button"
            onClick={() => onSelectTab("dashboard")}
            className="flex items-center gap-2.5 text-left group shrink-0 focus:outline-none cursor-pointer"
          >
            <div className="relative flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-tr from-indigo-600 via-violet-600 to-purple-600 text-white shadow-md shadow-indigo-500/25 ring-1 ring-indigo-200 group-hover:scale-105 transition-transform duration-200">
              <span className="font-black text-base">J</span>
              <span className="absolute -top-0.5 -right-0.5 size-2 bg-emerald-500 rounded-full ring-2 ring-white animate-pulse" />
            </div>
            <span className="font-black text-xl tracking-tight text-slate-900 group-hover:text-indigo-600 transition-colors">
              Joblio
            </span>
          </button>

          {/* Center: Streamlined Segmented Navigation */}
          <nav className="hidden md:flex items-center p-1 rounded-2xl bg-slate-100/90 border border-slate-200/80 shadow-xs backdrop-blur-md">
            <button
              type="button"
              onClick={() => onSelectTab("dashboard")}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all duration-200 cursor-pointer ${
                currentTab === "dashboard"
                  ? "bg-white text-slate-900 shadow-sm font-black"
                  : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
              }`}
            >
              Dashboard
            </button>

            <button
              type="button"
              onClick={() => onSelectTab("jobs")}
              className={`relative px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all duration-200 flex items-center gap-1.5 cursor-pointer ${
                currentTab === "jobs"
                  ? "bg-white text-slate-900 shadow-sm font-black"
                  : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
              }`}
            >
              <span>Jobs</span>
              {emailJobsCount > 0 && (
                <Badge
                  tone={currentTab === "jobs" ? "indigo" : "slate"}
                  size="pill-black"
                  bordered={currentTab === "jobs"}
                  strong={currentTab !== "jobs"}
                >
                  {emailJobsCount}
                </Badge>
              )}
            </button>

            <button
              type="button"
              onClick={() => onSelectTab("drafts")}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all duration-200 flex items-center gap-1.5 cursor-pointer ${
                currentTab === "drafts"
                  ? "bg-white text-slate-900 shadow-sm font-black"
                  : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
              }`}
            >
              <span>Drafts</span>
              {draftedCount > 0 && (
                <Badge
                  tone={currentTab === "drafts" ? "purple" : "slate"}
                  size="pill-black"
                  bordered={currentTab === "drafts"}
                  strong={currentTab !== "drafts"}
                >
                  {draftedCount}
                </Badge>
              )}
            </button>

            <button
                type="button"
                onClick={() => onSelectTab("inbox")}
                className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all duration-200 flex items-center gap-1.5 cursor-pointer ${
                  currentTab === "inbox"
                    ? "bg-white text-slate-900 shadow-sm font-black"
                    : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
                }`}
              >
                <span>Inbox</span>
                {repliesCount > 0 && (
                  <Badge
                    tone={currentTab === "inbox" ? "amber" : "slate"}
                    size="pill-black"
                    bordered={currentTab === "inbox"}
                    strong={currentTab !== "inbox"}
                  >
                    {repliesCount}
                  </Badge>
                )}
              </button>

            <button
              type="button"
              onClick={() => onSelectTab("pipeline")}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all duration-200 cursor-pointer ${
                currentTab === "pipeline" ? "bg-white text-slate-900 shadow-sm font-black" : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
              }`}
            >
              Pipeline
            </button>

            {!isCompany && (
              <button
                type="button"
                onClick={() => onSelectTab("linkedin")}
                className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all duration-200 flex items-center gap-1.5 cursor-pointer ${
                  currentTab === "linkedin"
                    ? "bg-white text-slate-900 shadow-sm font-black"
                    : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
                }`}
              >
                <span>LinkedIn</span>
              </button>
            )}

            {!isCompany && (
              <button
                type="button"
                onClick={() => onSelectTab("outreach")}
                className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all duration-200 flex items-center gap-1.5 cursor-pointer ${
                  currentTab === "outreach"
                    ? "bg-white text-slate-900 shadow-sm font-black"
                    : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
                }`}
              >
                <span>Outreach</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => onSelectTab("profile")}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all duration-200 flex items-center gap-1.5 cursor-pointer ${
                currentTab === "profile"
                  ? "bg-white text-slate-900 shadow-sm font-black"
                  : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
              }`}
            >
              <span>{isCompany ? "Company" : "Profile"}</span>
            </button>
          </nav>

          {/* Right: Profile Switcher + Engine Status Pill + Actions */}
          <div className="flex items-center gap-2.5">
            {/* Profile Switcher */}
            <div className="relative" ref={profileDropdownRef}>
              <Button
                variant="outline"
                size="xs-xl"
                onClick={() => setProfileMenuOpen(!profileMenuOpen)}
                className="flex items-center gap-2 shadow-xs transition-all"
                aria-label="Switch profile"
              >
                <Badge
                  tone={isCompany ? "indigo" : "slate"}
                  size="micro-black"
                  className="uppercase"
                >
                  {isCompany ? "Co" : "Me"}
                </Badge>
                <span className="max-w-[120px] truncate">{activeProfile?.name || "Me"}</span>
                <svg className={`w-3 h-3 opacity-60 transition-transform ${profileMenuOpen ? "rotate-180" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </Button>

              {profileMenuOpen && (
                <div className="absolute right-0 mt-2 w-60 rounded-2xl bg-white border border-slate-200 p-2 shadow-2xl z-50 text-xs space-y-1">
                  <div className="px-2.5 py-1 text-[10px] font-black uppercase tracking-wider text-slate-400">
                    Profiles
                  </div>
                  {profiles.map((p) => {
                    const selected = p.id === (activeProfile?.id ?? "me");
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          setProfileMenuOpen(false);
                          if (!selected) onSwitchProfile(p.id);
                        }}
                        className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl text-left transition-colors cursor-pointer ${
                          selected ? "bg-indigo-50 text-indigo-800 font-black" : "text-slate-700 hover:bg-slate-50 font-semibold"
                        }`}
                      >
                        <span className="truncate">{p.name}</span>
                        <span className="shrink-0 text-[10px] uppercase font-bold text-slate-500">
                          {p.type}
                        </span>
                      </button>
                    );
                  })}
                  <div className="border-t border-slate-100 pt-1 mt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setProfileMenuOpen(false);
                        onNewCompany();
                      }}
                      className="w-full px-2.5 py-2 rounded-xl text-left font-bold text-indigo-600 hover:bg-indigo-50 transition-colors cursor-pointer"
                    >
                      + New company profile
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Unified System Status Dropdown */}
            <div className="relative" ref={dropdownRef}>
              <button
                type="button"
                onClick={() => setEngineOpen(!engineOpen)}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                  isEngineReady
                    ? "bg-emerald-50 text-emerald-800 border-emerald-200/90 hover:bg-emerald-100/80 shadow-xs"
                    : "bg-amber-50 text-amber-800 border-amber-200/90 hover:bg-amber-100/80 shadow-xs"
                }`}
                title="Click to see AI writer and email status"
              >
                <span className={`size-2 rounded-full ${isEngineReady ? "bg-emerald-500 animate-pulse" : "bg-amber-500"}`} />
                <span>
                  {isCompany
                    ? isSendingArmed
                      ? "Email on"
                      : "Sending off"
                    : isSendingArmed
                      ? "Email on"
                      : "Dry Run Mode"}
                </span>
                <svg className={`w-3 h-3 opacity-60 transition-transform ${engineOpen ? "rotate-180" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </button>

              {/* Engine Status Popover Dropdown */}
              {engineOpen && (
                <Card
                  radius="2xl"
                  padding="md"
                  className="absolute right-0 mt-2 w-80 shadow-2xl z-50 text-xs space-y-3 animate-fade-in backdrop-blur-2xl"
                >
                  <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                    <span className="font-black text-slate-900 text-sm">
                      {isCompany ? "Company Profile Status" : "System Engine Status"}
                    </span>
                    <Badge
                      tone={isSendingArmed ? "emerald" : "amber"}
                      size="md-black"
                      bordered
                    >
                      {isSendingArmed ? "ALLOW_SEND=1" : "DRY RUN"}
                    </Badge>
                  </div>

                  {isCompany ? (
                    <div className="space-y-2">
                      <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200/80 text-slate-700">
                        {health?.mailboxProblem
                          ? health.mailboxProblem
                          : health?.mailboxFrom
                            ? `Mailbox ${health.mailboxId}: ${health.mailboxFrom} (${health.sentToday ?? 0}/${health.dailyLimit ?? 0} today).`
                            : "Single-lead preview-first sending requires a dedicated company mailbox (2–5)."}
                      </div>
                      <Button
                        variant="primary"
                        size="none"
                        onClick={() => {
                          setEngineOpen(false);
                          onSelectTab("profile");
                        }}
                        className="w-full py-2 rounded-xl font-black text-center transition-all shadow-md shadow-indigo-500/20"
                      >
                        Edit Company Profile →
                      </Button>
                    </div>
                  ) : (
                    <>
                      <div className="space-y-2 font-mono">
                        <div className="flex items-center justify-between p-2 rounded-xl bg-slate-50 border border-slate-200/80">
                          <span className="text-slate-600 font-sans">⚡ AI writer:</span>
                          <div className="flex items-center gap-1.5">
                            <span className={`size-1.5 rounded-full ${health?.ollama?.reachable ? "bg-emerald-500 animate-pulse" : "bg-amber-500"}`} />
                            <span className={`font-bold ${health?.ollama?.reachable ? "text-emerald-700" : "text-amber-700"}`}>
                              {health?.ollama?.reachable ? (health?.ollama?.model || "Online") : "Offline (Fallback: Templates)"}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center justify-between p-2 rounded-xl bg-slate-50 border border-slate-200/80">
                          <span className="text-slate-600 font-sans">✉️ Email:</span>
                          <span className="font-bold text-emerald-700 truncate max-w-[140px]">{health?.smtp?.split(" ")[0] || "Connected"}</span>
                        </div>

                        <div className="flex items-center justify-between p-2 rounded-xl bg-slate-50 border border-slate-200/80">
                          <span className="text-slate-600 font-sans">📄 Attached CV:</span>
                          <span className="font-bold text-purple-700 truncate max-w-[140px]">{cv?.resumeLabel || "cv.pdf"}</span>
                        </div>

                        <div className="flex items-center justify-between p-2 rounded-xl bg-slate-50 border border-slate-200/80">
                          <span className="text-slate-600 font-sans">🛡️ Anti-Spam Pacing:</span>
                          <span className="font-bold text-slate-800">{health?.defaultDelaySeconds || 20}s delay</span>
                        </div>
                      </div>

                      <Button
                        variant="primary"
                        size="none"
                        onClick={() => {
                          setEngineOpen(false);
                          onSelectTab("profile");
                        }}
                        className="w-full py-2 rounded-xl font-black text-center transition-all shadow-md shadow-indigo-500/20"
                      >
                        Configure in Profile & Engine →
                      </Button>
                    </>
                  )}
                </Card>
              )}
            </div>

            {/* Refresh Button */}
            <IconButton
              variant="subtle-dark"
              size="md"
              onClick={onRefresh}
              disabled={refreshing}
              title="Refresh job listings and health"
              className="transition-colors"
            >
              <svg className={`w-4 h-4 ${refreshing ? "animate-spin text-indigo-600" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
            </IconButton>

            {/* Account Area */}
            {authEmail ? (
              <div className="flex items-center gap-2 pl-2 border-l border-slate-200/80">
                <button
                  type="button"
                  onClick={() => onSelectTab("profile")}
                  title={`Signed in as ${authEmail}. Click to view profile.`}
                  className="flex items-center gap-2 group cursor-pointer"
                >
                  <div className="size-9 rounded-xl bg-gradient-to-tr from-indigo-600 via-violet-600 to-purple-600 text-white font-black flex items-center justify-center text-xs shadow-md shadow-indigo-500/20 ring-2 ring-indigo-100 group-hover:ring-indigo-300 transition-all shrink-0">
                    {(candidateName || authEmail)
                      .split(/[\s@._-]+/)
                      .filter(Boolean)
                      .map((part) => part[0] ?? "")
                      .slice(0, 2)
                      .join("")
                      .toUpperCase() || "U"}
                  </div>
                  <span className="hidden lg:inline text-xs font-semibold text-slate-700 max-w-[160px] truncate">
                    {authEmail}
                  </span>
                </button>
                {onLogout && (
                  <Button
                    variant="outline-clean"
                    size="xs-md"
                    onClick={onLogout}
                    title={`Log out of ${authEmail}`}
                    className="shrink-0"
                  >
                    Log out
                  </Button>
                )}
              </div>
            ) : (
              <button
                type="button"
                onClick={() => onSelectTab("profile")}
                title={`Logged in as ${candidateName || "you"}. Click to view profile.`}
                className="flex items-center group cursor-pointer"
              >
                <div className="size-9 rounded-xl bg-gradient-to-tr from-indigo-600 via-violet-600 to-purple-600 text-white font-black flex items-center justify-center text-xs shadow-md shadow-indigo-500/20 ring-2 ring-indigo-100 group-hover:ring-indigo-300 transition-all">
                  {candidateName ? candidateName.split(" ").map(n => n[0]).slice(0, 2).join("").toUpperCase() : "DS"}
                </div>
              </button>
            )}
          </div>
        </div>

        {/* Mobile Navigation Strip */}
        <div className="flex md:hidden items-center gap-1 overflow-x-auto px-2 py-2.5 border-t border-slate-200 text-xs font-bold bg-white/95 [&>button]:shrink-0">
          <button
            type="button"
            onClick={() => onSelectTab("dashboard")}
            className={`py-1 px-2.5 rounded-lg transition-colors cursor-pointer ${currentTab === "dashboard" ? "bg-indigo-600 text-white" : "text-slate-600"}`}
          >
            Dashboard
          </button>
          <button
            type="button"
            onClick={() => onSelectTab("jobs")}
            className={`py-1 px-2.5 rounded-lg transition-colors cursor-pointer ${currentTab === "jobs" ? "bg-indigo-600 text-white" : "text-slate-600"}`}
          >
            Jobs ({emailJobsCount})
          </button>
          <button
            type="button"
            onClick={() => onSelectTab("drafts")}
            className={`py-1 px-2.5 rounded-lg transition-colors cursor-pointer ${currentTab === "drafts" ? "bg-indigo-600 text-white" : "text-slate-600"}`}
          >
            Drafts ({draftedCount})
          </button>
          {!isCompany && (
            <button
              type="button"
              onClick={() => onSelectTab("inbox")}
              className={`py-1 px-2.5 rounded-lg transition-colors cursor-pointer ${currentTab === "inbox" ? "bg-indigo-600 text-white" : "text-slate-600"}`}
            >
              Inbox
            </button>
          )}
          <button
            type="button"
            onClick={() => onSelectTab("pipeline")}
            className={`py-1 px-2.5 rounded-lg transition-colors cursor-pointer ${currentTab === "pipeline" ? "bg-indigo-600 text-white" : "text-slate-600"}`}
          >
            Pipeline
          </button>
          {!isCompany && (
            <button
              type="button"
              onClick={() => onSelectTab("linkedin")}
              className={`py-1 px-2.5 rounded-lg transition-colors cursor-pointer ${currentTab === "linkedin" ? "bg-indigo-600 text-white" : "text-slate-600"}`}
            >
              LinkedIn
            </button>
          )}
          {!isCompany && (
            <button
              type="button"
              onClick={() => onSelectTab("outreach")}
              className={`py-1 px-2.5 rounded-lg transition-colors cursor-pointer ${currentTab === "outreach" ? "bg-indigo-600 text-white" : "text-slate-600"}`}
            >
              Outreach
            </button>
          )}
          <button
            type="button"
            onClick={() => onSelectTab("profile")}
            className={`py-1 px-2.5 rounded-lg transition-colors cursor-pointer ${currentTab === "profile" ? "bg-indigo-600 text-white" : "text-slate-600"}`}
          >
            {isCompany ? "Company" : "Profile"}
          </button>
        </div>
      </div>
    </header>
  );
}

