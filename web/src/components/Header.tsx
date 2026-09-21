import { useState, useEffect, useRef } from "react";
import type { CvStatus, Health, Stats } from "../api";

export type TabKey = "dashboard" | "jobs" | "drafts" | "inbox" | "profile";

interface HeaderProps {
  currentTab: TabKey;
  onSelectTab: (tab: TabKey) => void;
  health?: Health;
  stats?: Stats;
  cv?: CvStatus;
  candidateName?: string;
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
  onRefresh,
  refreshing,
}: HeaderProps) {
  const emailJobsCount = stats?.withEmail ?? 0;
  const draftedCount = stats?.drafted ?? 0;
  const repliesCount = stats?.byStatus?.REPLIED ?? 0;

  const [engineOpen, setEngineOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Enforce single clean light theme (purge dark class)
  useEffect(() => {
    document.documentElement.classList.remove("dark");
    localStorage.removeItem("joblio-theme");
  }, []);

  // Close dropdown on outside click
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setEngineOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const isEngineReady = !!health?.ollama?.reachable && !!health?.smtp;
  const isSendingArmed = !!health?.sendingArmed;

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/85 backdrop-blur-2xl transition-colors shadow-xs">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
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
              <span>Find Jobs</span>
              {emailJobsCount > 0 && (
                <span className={`px-1.5 py-0.2 text-[10px] font-black rounded-full ${
                  currentTab === "jobs"
                    ? "bg-indigo-50 text-indigo-700 border border-indigo-200"
                    : "bg-slate-200/80 text-slate-700"
                }`}>
                  {emailJobsCount}
                </span>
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
              <span>AI Drafts</span>
              {draftedCount > 0 && (
                <span className={`px-1.5 py-0.2 text-[10px] font-black rounded-full ${
                  currentTab === "drafts"
                    ? "bg-purple-50 text-purple-700 border border-purple-200"
                    : "bg-slate-200/80 text-slate-700"
                }`}>
                  {draftedCount}
                </span>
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
                <span className={`px-1.5 py-0.2 text-[10px] font-black rounded-full ${
                  currentTab === "inbox"
                    ? "bg-amber-50 text-amber-700 border border-amber-200"
                    : "bg-slate-200/80 text-slate-700"
                }`}>
                  {repliesCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => onSelectTab("profile")}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all duration-200 flex items-center gap-1.5 cursor-pointer ${
                currentTab === "profile"
                  ? "bg-white text-slate-900 shadow-sm font-black"
                  : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
              }`}
            >
              <span>Profile & CV</span>
            </button>
          </nav>

          {/* Right: Consolidated Engine Status Pill + Actions */}
          <div className="flex items-center gap-2.5">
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
                title="Click to view AI & SMTP engine status"
              >
                <span className={`size-2 rounded-full ${isEngineReady ? "bg-emerald-500 animate-pulse" : "bg-amber-500"}`} />
                <span>
                  {isSendingArmed ? "SMTP Active" : "Dry Run Mode"}
                </span>
                <svg className={`w-3 h-3 opacity-60 transition-transform ${engineOpen ? "rotate-180" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </button>

              {/* Engine Status Popover Dropdown */}
              {engineOpen && (
                <div className="absolute right-0 mt-2 w-80 rounded-2xl bg-white border border-slate-200 p-4 shadow-2xl z-50 text-xs space-y-3 animate-fade-in backdrop-blur-2xl">
                  <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                    <span className="font-black text-slate-900 text-sm">System Engine Status</span>
                    <span className={`px-2 py-0.5 rounded-md text-[10px] font-black ${
                      isSendingArmed ? "bg-emerald-50 text-emerald-700 border border-emerald-200" : "bg-amber-50 text-amber-700 border border-amber-200"
                    }`}>
                      {isSendingArmed ? "ALLOW_SEND=1" : "DRY RUN"}
                    </span>
                  </div>

                  <div className="space-y-2 font-mono">
                    <div className="flex items-center justify-between p-2 rounded-xl bg-slate-50 border border-slate-200/80">
                      <span className="text-slate-600 font-sans">⚡ Ollama AI:</span>
                      <div className="flex items-center gap-1.5">
                        <span className={`size-1.5 rounded-full ${health?.ollama?.reachable ? "bg-emerald-500 animate-pulse" : "bg-amber-500"}`} />
                        <span className={`font-bold ${health?.ollama?.reachable ? "text-emerald-700" : "text-amber-700"}`}>
                          {health?.ollama?.reachable ? (health?.ollama?.model || "Online") : "Offline (Fallback: Templates)"}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between p-2 rounded-xl bg-slate-50 border border-slate-200/80">
                      <span className="text-slate-600 font-sans">✉️ Gmail SMTP:</span>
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

                  <button
                    type="button"
                    onClick={() => {
                      setEngineOpen(false);
                      onSelectTab("profile");
                    }}
                    className="w-full py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-black text-center transition-all shadow-md shadow-indigo-500/20 cursor-pointer"
                  >
                    Configure in Profile & Engine →
                  </button>
                </div>
              )}
            </div>

            {/* Refresh Button */}
            <button
              type="button"
              onClick={onRefresh}
              disabled={refreshing}
              title="Refresh job listings and health"
              className="p-2 text-slate-500 hover:text-slate-900 rounded-xl hover:bg-slate-100 transition-colors cursor-pointer"
            >
              <svg className={`w-4 h-4 ${refreshing ? "animate-spin text-indigo-600" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
            </button>

            {/* Candidate Avatar Monogram */}
            <button
              type="button"
              onClick={() => onSelectTab("profile")}
              title={`Logged in as ${candidateName || "Dilip Singh"}. Click to view profile.`}
              className="flex items-center group cursor-pointer"
            >
              <div className="size-9 rounded-xl bg-gradient-to-tr from-indigo-600 via-violet-600 to-purple-600 text-white font-black flex items-center justify-center text-xs shadow-md shadow-indigo-500/20 ring-2 ring-indigo-100 group-hover:ring-indigo-300 transition-all">
                {candidateName ? candidateName.split(" ").map(n => n[0]).slice(0, 2).join("").toUpperCase() : "DS"}
              </div>
            </button>
          </div>
        </div>

        {/* Mobile Navigation Strip */}
        <div className="flex md:hidden items-center justify-around py-2.5 border-t border-slate-200 text-xs font-bold bg-white/95">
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
          <button
            type="button"
            onClick={() => onSelectTab("inbox")}
            className={`py-1 px-2.5 rounded-lg transition-colors cursor-pointer ${currentTab === "inbox" ? "bg-indigo-600 text-white" : "text-slate-600"}`}
          >
            Inbox
          </button>
          <button
            type="button"
            onClick={() => onSelectTab("profile")}
            className={`py-1 px-2.5 rounded-lg transition-colors cursor-pointer ${currentTab === "profile" ? "bg-indigo-600 text-white" : "text-slate-600"}`}
          >
            Profile
          </button>
        </div>
      </div>
    </header>
  );
}

