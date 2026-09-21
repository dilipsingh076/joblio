import { useCallback, useEffect, useState } from "react";
import { api, jobsFrom, type CvStatus, type Health, type Job, type Stats } from "./api";
import { Header, type TabKey } from "./components/Header";
import { ToastProvider, useToast } from "./components/Toast";
import { DashboardView } from "./views/DashboardView";
import { JobsView } from "./views/JobsView";
import { DraftsView } from "./views/DraftsView";
import { InboxView } from "./views/InboxView";
import { ProfileView } from "./views/ProfileView";
import { JobDrawer } from "./components/JobDrawer";

function hashToTab(): TabKey {
  const raw = window.location.hash.replace(/^#/, "");
  if (raw === "jobs" || raw === "drafts" || raw === "inbox" || raw === "profile") {
    return raw;
  }
  return "dashboard";
}

function MainApp() {
  const { toast } = useToast();
  const [jobs, setJobs] = useState<Job[]>([]);
  const [health, setHealth] = useState<Health>();
  const [stats, setStats] = useState<Stats>();
  const [cv, setCv] = useState<CvStatus>();
  const [candidateName, setCandidateName] = useState<string>("Dilip Singh");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [currentTab, setCurrentTab] = useState<TabKey>(hashToTab);
  const [selectedJob, setSelectedJob] = useState<Job | null>(null);

  const refresh = useCallback(async (quiet = false) => {
    if (!quiet) setRefreshing(true);
    try {
      const [jobsPayload, healthPayload, statsPayload, cvPayload, senderPayload] =
        await Promise.all([
          api.jobs(),
          api.health(),
          api.stats(),
          api.cv(),
          api.sender().catch(() => ({ name: "Dilip Singh", email: "" })),
        ]);
      setJobs(jobsFrom(jobsPayload));
      setHealth(healthPayload);
      setStats(statsPayload);
      setCv(cvPayload);
      if (senderPayload?.name) setCandidateName(senderPayload.name);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not reach the server.", "error");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [toast]);

  useEffect(() => {
    void refresh(true);
  }, [refresh]);

  useEffect(() => {
    const onHash = () => setCurrentTab(hashToTab());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const handleSelectTab = (tab: TabKey) => {
    window.location.hash = tab;
    setCurrentTab(tab);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  return (
    <div className="min-h-screen bg-slate-50/80 text-slate-900 flex flex-col font-sans relative overflow-x-hidden">
      {/* Dynamic Ambient Background Glows */}
      <div className="pointer-events-none fixed inset-0 z-0 overflow-hidden">
        <div className="absolute -top-32 left-1/2 -translate-x-1/2 w-[1000px] h-[500px] bg-gradient-to-b from-indigo-200/35 via-violet-100/30 to-transparent blur-[120px]" />
        <div className="absolute top-1/4 -left-32 w-96 h-96 bg-emerald-100/40 blur-[120px] rounded-full" />
        <div className="absolute top-2/3 -right-32 w-96 h-96 bg-purple-100/40 blur-[120px] rounded-full" />
      </div>

      <div className="relative z-10 flex flex-col min-h-screen">
        <Header
          currentTab={currentTab}
          onSelectTab={handleSelectTab}
          health={health}
          stats={stats}
          cv={cv}
          candidateName={candidateName}
          onRefresh={() => void refresh()}
          refreshing={refreshing}
        />

        <main className="flex-1 mx-auto max-w-7xl w-full px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
          {loading ? (
            <div className="space-y-4 max-w-4xl mx-auto py-12">
              <div className="h-40 rounded-3xl bg-white border border-slate-200 shadow-sm animate-pulse" />
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                <div className="h-24 rounded-2xl bg-white border border-slate-200 shadow-sm animate-pulse" />
                <div className="h-24 rounded-2xl bg-white border border-slate-200 shadow-sm animate-pulse" />
                <div className="h-24 rounded-2xl bg-white border border-slate-200 shadow-sm animate-pulse" />
                <div className="h-24 rounded-2xl bg-white border border-slate-200 shadow-sm animate-pulse" />
              </div>
            </div>
          ) : (
            <>
              {currentTab === "dashboard" && (
                <DashboardView
                  jobs={jobs}
                  health={health}
                  stats={stats}
                  cv={cv}
                  onNavigate={handleSelectTab}
                  onSelectJob={(j) => setSelectedJob(j)}
                  onRefresh={() => void refresh(true)}
                />
              )}

              {currentTab === "jobs" && (
                <JobsView
                  jobs={jobs}
                  health={health}
                  onSelectJob={(j) => setSelectedJob(j)}
                  onRefresh={() => void refresh(true)}
                />
              )}

              {currentTab === "drafts" && (
                <DraftsView
                  jobs={jobs}
                  health={health}
                  onSelectJob={(j) => setSelectedJob(j)}
                  onRefresh={() => void refresh(true)}
                />
              )}

              {currentTab === "inbox" && (
                <InboxView
                  jobs={jobs}
                  health={health}
                  onRefresh={() => void refresh(true)}
                />
              )}

              {currentTab === "profile" && (
                <ProfileView
                  health={health}
                  cv={cv}
                  onRefresh={() => void refresh(true)}
                />
              )}
            </>
          )}
        </main>

        {/* Global Slide-over Drawer for Job Inspection, Ollama Drafting, and Sending */}
        <JobDrawer
          job={selectedJob}
          onClose={() => setSelectedJob(null)}
          health={health}
          cv={cv}
          onUpdated={() => void refresh(true)}
        />
      </div>
    </div>
  );
}

export function App() {
  return (
    <ToastProvider>
      <MainApp />
    </ToastProvider>
  );
}
