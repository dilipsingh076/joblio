import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  clearActiveProfile,
  configureAuthHandling,
  getActiveProfile,
  jobsFrom,
  setActiveProfile,
  type AuthSessionResponse,
  type AuthStatus,
  type CvStatus,
  type Health,
  type Job,
  type ProfileRecord,
  type Stats,
} from "./api";
import { AuthScreen } from "./components/AuthScreen";
import { Button, Card } from "./primitives";
import { PipelineView } from "./views/PipelineView";
import { Header, type TabKey } from "./components/Header";
import { ToastProvider, useToast } from "./components/Toast";
import { DashboardView } from "./views/DashboardView";
import { JobsView } from "./views/JobsView";
import { DraftsView } from "./views/DraftsView";
import { InboxView } from "./views/InboxView";
import { ProfileView } from "./views/ProfileView";
import { LinkedInView } from "./views/LinkedInView";
import { OutreachView } from "./views/OutreachView";
import { JobDrawer } from "./components/JobDrawer";
import { CompanyProfileView } from "./components/CompanyProfileView";
import { CreateCompanyModal } from "./components/CreateCompanyModal";
import { BulkSendModal, type BulkSendRequest } from "./components/BulkSendModal";
import {
  REPLY_INITIAL_SCAN_DELAY_MS,
  REPLY_SCAN_INTERVAL_MS,
  collectNewReplies,
  formatUnreadTitle,
  loadSeenReplies,
  replyCompanyName,
  saveSeenReplies,
} from "./replyNotifications";

const COMPANY_HIDDEN_TABS = new Set<TabKey>(["linkedin", "outreach"]);
const INBOX_REFRESH_INTERVAL_MS = 30_000;
const INBOX_FOCUS_REFRESH_COOLDOWN_MS = 10_000;

function hashToTab(): TabKey {
  const raw = window.location.hash.replace(/^#/, "");
  if (raw === "jobs" || raw === "drafts" || raw === "inbox" || raw === "pipeline" || raw === "linkedin" || raw === "outreach" || raw === "profile") {
    return raw;
  }
  return "dashboard";
}

interface MainAppProps {
  authEmail?: string;
  onLogout?: () => void;
}

function MainApp({ authEmail, onLogout }: MainAppProps) {
  const { toast } = useToast();
  const [profiles, setProfiles] = useState<ProfileRecord[]>([]);
  const [activeProfileId, setActiveProfileIdState] = useState<string>(() => getActiveProfile());
  const [createCompanyOpen, setCreateCompanyOpen] = useState(false);

  const [jobs, setJobs] = useState<Job[]>([]);
  const [health, setHealth] = useState<Health>();
  const [stats, setStats] = useState<Stats>();
  const [cv, setCv] = useState<CvStatus>();
  const [candidateName, setCandidateName] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [currentTab, setCurrentTab] = useState<TabKey>(hashToTab);
  const [selectedJob, setSelectedJob] = useState<Job | null>(null);
  const [reviewQueueIds, setReviewQueueIds] = useState<string[]>([]);
  const [draftsTabRequest, setDraftsTabRequest] = useState<{
    tab: "ready" | "fix" | "website" | "todo";
    seq: number;
  } | null>(null);
  const [bulkSendRequest, setBulkSendRequest] = useState<BulkSendRequest | null>(null);
  const [bulkSendRunning, setBulkSendRunning] = useState(false);
  const [bulkSendFinishedSeq, setBulkSendFinishedSeq] = useState(0);
  const [unreadReplies, setUnreadReplies] = useState(0);
  const refreshSeq = useRef(0);
  const baseTitleRef = useRef(document.title);
  const replyScanInFlightRef = useRef(false);
  const lastInboxRefreshAtRef = useRef(0);
  const profilesRef = useRef<ProfileRecord[]>([]);
  const activeProfileIdRef = useRef(activeProfileId);
  const jobsRef = useRef<Job[]>([]);
  const currentTabRef = useRef<TabKey>(currentTab);
  const refreshRef = useRef<(quiet?: boolean) => Promise<void>>(async () => {});
  const toastRef = useRef(toast);

  const activeProfile =
    profiles.find((p) => p.id === activeProfileId) ??
    profiles.find((p) => p.id === "me") ??
    null;
  const isCompany = activeProfile?.type === "company";

  const loadProfilesList = useCallback(async (): Promise<ProfileRecord[]> => {
    const { profiles: list } = await api.profiles();
    setProfiles(list);
    return list;
  }, []);

  const refresh = useCallback(
    async (quiet = false, targetProfileId?: string, knownProfiles?: ProfileRecord[]) => {
      const seq = ++refreshSeq.current;
      if (!quiet) setRefreshing(true);
      try {
        const list = knownProfiles ?? (await loadProfilesList());
        let id = targetProfileId ?? activeProfileId;
        if (!list.some((p) => p.id === id)) {
          id = list.find((p) => p.id === "me")?.id ?? list[0]?.id ?? "me";
          setActiveProfile(id);
          setActiveProfileIdState(id);
        }
        const record = list.find((p) => p.id === id);
        const companyMode = record?.type === "company";

        if (companyMode) {
          const [jobsPayload, healthPayload, statsPayload] = await Promise.all([
            api.jobs(),
            api.health(),
            api.stats(),
          ]);
          if (seq !== refreshSeq.current) return;
          setJobs(jobsFrom(jobsPayload));
          setHealth(healthPayload);
          setStats(statsPayload);
          setCv(undefined);
          setCandidateName(record?.name ?? "");
        } else {
          const [jobsPayload, healthPayload, statsPayload, cvPayload, senderPayload] =
            await Promise.all([
              api.jobs(),
              api.health(),
              api.stats(),
              api.cv(),
              api.sender().catch(() => ({ name: "", email: "" })),
            ]);
          if (seq !== refreshSeq.current) return;
          setJobs(jobsFrom(jobsPayload));
          setHealth(healthPayload);
          setStats(statsPayload);
          setCv(cvPayload);
          setCandidateName(senderPayload?.name || "");
        }
      } catch (err) {
        if (seq !== refreshSeq.current) return;
        toast(err instanceof Error ? err.message : "Could not reach the server.", "error");
      } finally {
        if (seq === refreshSeq.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [activeProfileId, loadProfilesList, toast],
  );

  useEffect(() => {
    void refresh(true);
  }, [refresh]);

  profilesRef.current = profiles;
  activeProfileIdRef.current = activeProfileId;
  jobsRef.current = jobs;
  currentTabRef.current = currentTab;
  refreshRef.current = refresh;
  toastRef.current = toast;

  useEffect(() => {
    if (currentTab === "inbox") setUnreadReplies(0);
  }, [currentTab]);

  useEffect(() => {
    if (currentTab !== "inbox") return;

    const quietRefresh = () => {
      lastInboxRefreshAtRef.current = Date.now();
      void refreshRef.current(true);
    };

    quietRefresh();

    const interval = window.setInterval(() => {
      if (document.hidden) return;
      quietRefresh();
    }, INBOX_REFRESH_INTERVAL_MS);

    const onFocusOrVisibility = () => {
      if (document.hidden || currentTabRef.current !== "inbox") return;
      if (Date.now() - lastInboxRefreshAtRef.current < INBOX_FOCUS_REFRESH_COOLDOWN_MS) return;
      quietRefresh();
    };

    document.addEventListener("visibilitychange", onFocusOrVisibility);
    window.addEventListener("focus", onFocusOrVisibility);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onFocusOrVisibility);
      window.removeEventListener("focus", onFocusOrVisibility);
    };
  }, [currentTab]);

  useEffect(() => {
    document.title = formatUnreadTitle(baseTitleRef.current, unreadReplies);
  }, [unreadReplies]);

  useEffect(() => {
    const baseTitle = baseTitleRef.current;
    return () => {
      document.title = baseTitle;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    const checkReplies = async () => {
      if (cancelled || replyScanInFlightRef.current) return;
      replyScanInFlightRef.current = true;
      try {
        let profileList = profilesRef.current;
        if (profileList.length === 0) {
          try {
            profileList = (await api.profiles()).profiles;
          } catch {
            return;
          }
        }
        if (cancelled || profileList.length === 0) return;

        const succeeded: Array<{ profileId: string; replies: Awaited<ReturnType<typeof api.scanInbox>>["replies"] }> = [];
        for (const profile of profileList) {
          if (cancelled) return;
          try {
            const res = await api.scanInbox(undefined, profile.id);
            succeeded.push({ profileId: profile.id, replies: res.replies ?? [] });
          } catch {
            // Silent when mailbox is unconfigured or server is offline.
          }
        }
        if (cancelled || succeeded.length === 0) return;

        const seen = loadSeenReplies(window.localStorage);
        const { newReplies, nextSeenKeys, isFirstRun } = collectNewReplies(succeeded, seen);
        saveSeenReplies(nextSeenKeys, window.localStorage);

        if (isFirstRun || newReplies.length === 0) return;

        void refreshRef.current(true);

        const jobsByProfile = new Map<string, Map<string, Job>>();
        jobsByProfile.set(
          activeProfileIdRef.current,
          new Map(jobsRef.current.map((job) => [job.id, job])),
        );

        for (const { profileId, match } of newReplies) {
          if (!jobsByProfile.has(profileId)) {
            try {
              const profileJobs = jobsFrom(await api.jobs(profileId));
              jobsByProfile.set(profileId, new Map(profileJobs.map((job) => [job.id, job])));
            } catch {
              jobsByProfile.set(profileId, new Map());
            }
          }
          const company = replyCompanyName(match, jobsByProfile.get(profileId)?.get(match.jobId)?.company);
          const message = `Reply from ${company}`;
          toastRef.current(message, "info");

          if (typeof Notification !== "undefined" && Notification.permission === "granted") {
            try {
              const notification = new Notification(message, {
                body: match.subject || match.role || "New reply in your inbox",
              });
              notification.onclick = () => {
                window.focus();
                window.location.hash = "inbox";
                setCurrentTab("inbox");
                notification.close();
              };
            } catch {
              // Ignore browser Notification failures.
            }
          }
        }

        if (currentTabRef.current !== "inbox") {
          setUnreadReplies((count) => count + newReplies.length);
        }
      } finally {
        replyScanInFlightRef.current = false;
      }
    };

    const initialTimer = window.setTimeout(() => void checkReplies(), REPLY_INITIAL_SCAN_DELAY_MS);
    const interval = window.setInterval(() => void checkReplies(), REPLY_SCAN_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    if (isCompany && COMPANY_HIDDEN_TABS.has(currentTab)) {
      window.location.hash = "dashboard";
      setCurrentTab("dashboard");
    }
  }, [isCompany, currentTab]);

  useEffect(() => {
    const onHash = () => {
      const next = hashToTab();
      if (isCompany && COMPANY_HIDDEN_TABS.has(next)) {
        window.location.hash = "dashboard";
        setCurrentTab("dashboard");
        return;
      }
      setCurrentTab(next);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [isCompany]);

  const handleSelectTab = (tab: TabKey) => {
    const target = isCompany && COMPANY_HIDDEN_TABS.has(tab) ? "dashboard" : tab;
    window.location.hash = target;
    setCurrentTab(target);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handleOpenJob = (job: Job, queue?: Job[]) => {
    setSelectedJob(job);
    setReviewQueueIds(queue && queue.length > 0 ? queue.map((q) => q.id) : []);
  };

  const handleOpenReviewQueue = (queue: Job[]) => {
    if (queue.length === 0) return;
    setSelectedJob(queue[0]!);
    setReviewQueueIds(queue.map((q) => q.id));
  };

  const handleOpenNoEmailDrafts = () => {
    setDraftsTabRequest((prev) => ({ tab: "website", seq: (prev?.seq ?? 0) + 1 }));
    handleSelectTab("drafts");
  };

  const handleOpenBulkSend = useCallback((jobIds: string[]) => {
    setBulkSendRequest((prev) => ({ jobIds, seq: (prev?.seq ?? 0) + 1 }));
  }, []);

  const handleBulkSendFinished = useCallback(() => {
    setBulkSendFinishedSeq((prev) => prev + 1);
    void refresh(true);
  }, [refresh]);

  const handleSwitchProfile = (nextId: string, overrideTab?: TabKey, overrideList?: ProfileRecord[]) => {
    const list = overrideList ?? profiles;
    const nextRecord = list.find((p) => p.id === nextId);
    const nextIsCompany = nextRecord?.type === "company";

    // Clear previous profile's state immediately so nothing leaks across profiles during transition.
    setSelectedJob(null);
    setReviewQueueIds([]);
    setDraftsTabRequest(null);
    setBulkSendRequest(null);
    setBulkSendRunning(false);
    setJobs([]);
    setStats(undefined);
    setCv(undefined);
    setHealth(undefined);
    setLoading(true);

    setActiveProfile(nextId);
    setActiveProfileIdState(nextId);

    const desiredTab = overrideTab ?? currentTab;
    const safeTab = nextIsCompany && COMPANY_HIDDEN_TABS.has(desiredTab) ? "dashboard" : desiredTab;
    if (safeTab !== currentTab) {
      window.location.hash = safeTab;
      setCurrentTab(safeTab);
    }
  };

  const handleCompanyCreated = (created: ProfileRecord) => {
    const nextList = [...profiles.filter((p) => p.id !== created.id), created];
    setProfiles(nextList);
    handleSwitchProfile(created.id, "profile", nextList);
  };

  const handleCompanySaved = (updated: ProfileRecord) => {
    setProfiles((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
    if (activeProfileId === updated.id) setCandidateName(updated.name);
  };

  const activeSelectedJob = selectedJob
    ? (jobs.find((j) => j.id === selectedJob.id) ?? selectedJob)
    : null;
  const reviewIndex = activeSelectedJob ? reviewQueueIds.indexOf(activeSelectedJob.id) : -1;
  const inReviewQueue = reviewIndex >= 0;
  const nextReviewJob = inReviewQueue
    ? reviewQueueIds
        .slice(reviewIndex + 1)
        .map((id) => jobs.find((j) => j.id === id))
        .find((j): j is Job => j !== undefined && j.status === "DRAFTED" && Boolean(j.contactEmail) && !j.sentAt)
    : undefined;

  return (
    <div className="min-h-screen bg-slate-50/80 text-slate-900 flex flex-col font-sans relative overflow-x-hidden">
      <div className="relative z-10 flex flex-col min-h-screen">
        <Header
          currentTab={currentTab}
          onSelectTab={handleSelectTab}
          health={health}
          stats={stats}
          cv={cv}
          candidateName={isCompany ? activeProfile?.name : candidateName}
          authEmail={authEmail}
          onLogout={onLogout}
          profiles={profiles}
          activeProfile={activeProfile}
          onSwitchProfile={(id) => handleSwitchProfile(id)}
          onNewCompany={() => setCreateCompanyOpen(true)}
          onRefresh={() => void refresh()}
          refreshing={refreshing}
        />

        <main className="flex-1 mx-auto max-w-[1600px] w-full px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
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
                  jobs={isCompany ? jobs : jobs.filter((j) => !j.stale && !j.appliedBefore)}
                  health={health}
                  stats={stats}
                  cv={cv}
                  isCompany={isCompany}
                  bulkSendRunning={bulkSendRunning}
                  bulkSendFinishedSeq={bulkSendFinishedSeq}
                  onOpenBulkSend={handleOpenBulkSend}
                  onNavigate={handleSelectTab}
                  onSelectJob={handleOpenJob}
                  onReviewQueue={handleOpenReviewQueue}
                  onOpenNoEmailDrafts={handleOpenNoEmailDrafts}
                  onRefresh={() => void refresh(true)}
                />
              )}

              {currentTab === "jobs" && (
                <JobsView
                  jobs={jobs}
                  health={health}
                  isCompany={isCompany}
                  onSelectJob={handleOpenJob}
                  onReviewQueue={handleOpenReviewQueue}
                  onOpenNoEmailDrafts={handleOpenNoEmailDrafts}
                  onRefresh={() => void refresh(true)}
                />
              )}

              {currentTab === "drafts" && (
                <DraftsView
                  jobs={jobs}
                  health={health}
                  isCompany={isCompany}
                  tabRequest={draftsTabRequest}
                  bulkSendRunning={bulkSendRunning}
                  bulkSendFinishedSeq={bulkSendFinishedSeq}
                  onOpenBulkSend={handleOpenBulkSend}
                  onSelectJob={handleOpenJob}
                  onReviewQueue={handleOpenReviewQueue}
                  onOpenNoEmailDrafts={handleOpenNoEmailDrafts}
                  onRefresh={() => void refresh(true)}
                />
              )}

              {currentTab === "inbox" && (
                <InboxView
                  key={activeProfile?.id ?? "me"}
                  isCompany={isCompany}
                  companyName={activeProfile?.name}
                  jobs={jobs}
                  health={health}
                  onRefresh={() => void refresh(true)}
                  onSelectJob={(j) => setSelectedJob(j)}
                  onNavigate={handleSelectTab}
                />
              )}

              {currentTab === "pipeline" && <PipelineView jobs={jobs} onRefresh={() => void refresh(true)} />}

              {!isCompany && currentTab === "linkedin" && (
                <LinkedInView jobs={jobs} candidateName={candidateName} onRefresh={() => void refresh(true)} />
              )}

              {!isCompany && currentTab === "outreach" && <OutreachView accounts={health?.smtpAccounts} />}

              {currentTab === "profile" &&
                (isCompany && activeProfile ? (
                  <CompanyProfileView profile={activeProfile} onSaved={handleCompanySaved} />
                ) : (
                  <ProfileView
                    health={health}
                    cv={cv}
                    onRefresh={() => void refresh(true)}
                  />
                ))}
            </>
          )}
        </main>

        {/* Global Slide-over Drawer for Job Inspection, Ollama Drafting, and Sending */}
        <JobDrawer
          job={activeSelectedJob}
          onClose={() => {
            setSelectedJob(null);
            setReviewQueueIds([]);
          }}
          health={health}
          cv={cv}
          isCompany={isCompany}
          reviewPosition={inReviewQueue ? reviewIndex + 1 : undefined}
          reviewTotal={inReviewQueue ? reviewQueueIds.length : undefined}
          nextDraft={nextReviewJob}
          onNextDraft={nextReviewJob ? () => setSelectedJob(nextReviewJob) : undefined}
          onExitQueue={inReviewQueue ? () => setReviewQueueIds([]) : undefined}
          onUpdated={() => void refresh(true)}
        />

        <CreateCompanyModal
          open={createCompanyOpen}
          onClose={() => setCreateCompanyOpen(false)}
          onCreated={handleCompanyCreated}
        />

        <BulkSendModal
          profileId={activeProfileId}
          profileReady={activeProfile !== null}
          request={bulkSendRequest}
          health={health}
          isCompany={isCompany}
          onRunningChange={setBulkSendRunning}
          onFinished={handleBulkSendFinished}
        />
      </div>
    </div>
  );
}

export function App() {
  const [authStatus, setAuthStatus] = useState<AuthStatus>({ state: "checking" });
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [checkSeq, setCheckSeq] = useState(0);

  const handleUnauthorized = useCallback(() => {
    clearActiveProfile();
    setAuthNotice("Your session has expired. Please log in again.");
    setAuthStatus((prev) => ({
      state: "unauthenticated",
      signup:
        prev.state === "authenticated" || prev.state === "unauthenticated"
          ? prev.signup
          : "closed",
    }));
  }, []);

  useEffect(() => {
    let cancelled = false;
    setAuthError(null);

    api
      .me()
      .then((status) => {
        if (cancelled) return;
        if (status.state === "local") {
          configureAuthHandling({ hosted: false, onUnauthorized: null });
          setAuthNotice(null);
          setAuthStatus({ state: "local" });
          return;
        }
        configureAuthHandling({ hosted: true, onUnauthorized: handleUnauthorized });
        setAuthStatus(status);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setAuthError(err instanceof Error ? err.message : "Could not reach the server.");
      });

    return () => {
      cancelled = true;
    };
  }, [checkSeq, handleUnauthorized]);

  const handleAuthSuccess = useCallback(
    (session: AuthSessionResponse) => {
      clearActiveProfile();
      setAuthNotice(null);
      configureAuthHandling({ hosted: true, onUnauthorized: handleUnauthorized });
      setAuthStatus({
        state: "authenticated",
        user: session.user,
        signup: session.signup,
      });
    },
    [handleUnauthorized],
  );

  const handleLogout = useCallback(() => {
    const prevSignup =
      authStatus.state === "authenticated" || authStatus.state === "unauthenticated"
        ? authStatus.signup
        : "closed";
    void api.logout().catch(() => {});
    clearActiveProfile();
    configureAuthHandling({ hosted: true, onUnauthorized: handleUnauthorized });
    setAuthNotice(null);
    setAuthStatus({ state: "unauthenticated", signup: prevSignup });
  }, [authStatus, handleUnauthorized]);

  if (authError) {
    return (
      <div className="min-h-screen bg-slate-50/80 text-slate-900 flex items-center justify-center px-4 py-12 font-sans">
        <Card variant="elevated" radius="3xl" padding="panel" className="w-full max-w-md space-y-4 text-center">
          <h1 className="font-black text-xl text-slate-900">Unable to connect</h1>
          <p className="text-sm text-slate-600">{authError}</p>
          <Button
            variant="primary-strong"
            size="compact-tall-black"
            onClick={() => setCheckSeq((seq) => seq + 1)}
          >
            Retry
          </Button>
        </Card>
      </div>
    );
  }

  if (authStatus.state === "checking") {
    return (
      <div className="min-h-screen bg-slate-50/80 text-slate-900 flex items-center justify-center px-4 py-12 font-sans">
        <div className="w-full max-w-md h-64 rounded-3xl bg-white border border-slate-200 shadow-sm animate-pulse" />
      </div>
    );
  }

  if (authStatus.state === "unauthenticated") {
    return (
      <AuthScreen
        signupMode={authStatus.signup}
        notice={authNotice}
        onSuccess={handleAuthSuccess}
      />
    );
  }

  if (authStatus.state === "authenticated") {
    return (
      <ToastProvider>
        <MainApp
          key={authStatus.user.id}
          authEmail={authStatus.user.email}
          onLogout={handleLogout}
        />
      </ToastProvider>
    );
  }

  return (
    <ToastProvider>
      <MainApp />
    </ToastProvider>
  );
}
