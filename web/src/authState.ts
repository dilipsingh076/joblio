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
