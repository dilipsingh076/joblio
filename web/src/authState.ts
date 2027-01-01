/**
 * Pure helpers for hosted-mode authentication state and 401 handling in the browser.
 *
 * Kept free of DOM and Node globals so both the Vite bundle and `node:test` can import it.
 */

export const PROFILE_STORAGE_KEY = "joblio-profile";

export type SignupMode = "invite" | "open" | "closed";

export interface AuthUserSummary {
  id: string;
  email: string;
}

export interface AuthProfileSummary {
  id: string;
  name: string;
  type: string;
}

export interface AuthSessionResponse {
  hosted: true;
  user: AuthUserSummary;
  profiles: AuthProfileSummary[];
  signup: SignupMode;
}

export type AuthMeResponse = { hosted: false } | AuthSessionResponse;

export type AuthStatus =
  | { state: "checking" }
  | { state: "local" }
  | { state: "unauthenticated"; signup: SignupMode }
  | { state: "authenticated"; user: AuthUserSummary; signup: SignupMode };

export interface StorageRemoveLike {
  removeItem(key: string): void;
}

export interface ProfileStorage extends StorageRemoveLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * The profile this browser tab works on.
 *
 * It belongs to the tab: another tab switching profile must never change where this one drafts,
 * sends or deletes. The shared storage only remembers the last choice, as the start for a new tab.
 * Storages are passed as functions because merely touching them can throw (private browsing).
 */
export function createTabProfile(tab: () => ProfileStorage, shared: () => ProfileStorage) {
  let current: string | undefined;
  const attempt = <T>(action: () => T): T | undefined => {
    try {
      return action();
    } catch {
      return undefined;
    }
  };
  const read = (storage: () => ProfileStorage) =>
    attempt(() => storage().getItem(PROFILE_STORAGE_KEY)?.trim()) || undefined;

  return {
    get(): string {
      if (current === undefined) {
        const resolved = read(tab) ?? read(shared) ?? "me";
        current = resolved;
        attempt(() => tab().setItem(PROFILE_STORAGE_KEY, resolved));
      }
      return current;
    },
    set(id: string): void {
      const next = id.trim() || "me";
      current = next;
      attempt(() => tab().setItem(PROFILE_STORAGE_KEY, next));
      attempt(() => shared().setItem(PROFILE_STORAGE_KEY, next));
    },
    clear(): void {
      current = undefined;
      attempt(() => clearStoredProfile(tab()));
      attempt(() => clearStoredProfile(shared()));
    },
  };
}

export function normalizeSignupMode(value: unknown): SignupMode {
  if (value === "open" || value === "invite" || value === "closed") return value;
  return "closed";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isAuthPath(path: string): boolean {
  const pathname = path.split("?")[0] ?? path;
  return pathname === "/api/auth" || pathname.startsWith("/api/auth/");
}

/**
 * Only non-auth API 401 responses in hosted mode should switch the UI back to login.
 * Local mode never triggers this, and auth endpoints (e.g. bad password on login)
 * surface their inline error instead.
 */
export function shouldTriggerUnauthorized(
  path: string,
  status: number,
  hostedMode: boolean,
): boolean {
  return hostedMode && status === 401 && !isAuthPath(path);
}

/**
 * Ensures parallel 401 responses after a session expires trigger the logout
 * transition only once until reset (e.g. after logging back in).
 */
export function createUnauthorizedNotifier(onUnauthorized: () => void): {
  notify: () => boolean;
  reset: () => void;
} {
  let fired = false;
  return {
    notify(): boolean {
      if (fired) return false;
      fired = true;
      onUnauthorized();
      return true;
    },
    reset(): void {
      fired = false;
    },
  };
}

export function parseAuthMeResult(status: number, body: unknown): AuthStatus {
  const data = isRecord(body) ? body : {};

  if (status >= 200 && status < 300) {
    if (data.hosted === false) {
      return { state: "local" };
    }
    if (
      data.hosted === true &&
      isRecord(data.user) &&
      typeof data.user.id === "string" &&
      typeof data.user.email === "string"
    ) {
      return {
        state: "authenticated",
        user: { id: data.user.id, email: data.user.email },
        signup: normalizeSignupMode(data.signup),
      };
    }
  }

  if (status === 401) {
    return {
      state: "unauthenticated",
      signup: normalizeSignupMode(data.signup),
    };
  }

  return { state: "unauthenticated", signup: "closed" };
}

export function clearStoredProfile(storage?: StorageRemoveLike): void {
  if (!storage) return;
  try {
    storage.removeItem(PROFILE_STORAGE_KEY);
  } catch {
    // Ignore storage failures (e.g. private browsing).
  }
}
