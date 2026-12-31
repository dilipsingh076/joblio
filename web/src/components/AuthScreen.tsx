import { useState, type FormEvent } from "react";
import { api, type AuthSessionResponse, type SignupMode } from "../api";
import { Button, Card, Field, Input, Tabs } from "../primitives";

type AuthMode = "login" | "signup";

interface AuthScreenProps {
  signupMode: SignupMode;
  notice?: string | null;
  onSuccess: (session: AuthSessionResponse) => void;
}

export function AuthScreen({ signupMode, notice, onSuccess }: AuthScreenProps) {
  const canSignup = signupMode !== "closed";
  const [mode, setMode] = useState<AuthMode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeMode: AuthMode = canSignup ? mode : "login";
  const isSignup = activeMode === "signup";
  const needsInviteCode = isSignup && signupMode === "invite";

  const switchMode = (next: AuthMode) => {
    if (next === activeMode || submitting) return;
    setMode(next);
    setPassword("");
    setError(null);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;

    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setError("Email is required.");
      return;
    }
    if (!password) {
      setError("Password is required.");
      return;
    }
    if (needsInviteCode && !inviteCode.trim()) {
      setError("Invite code is required.");
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const session = isSignup
        ? await api.signup(trimmedEmail, password, needsInviteCode ? inviteCode.trim() : undefined)
        : await api.login(trimmedEmail, password);
      setPassword("");
      setInviteCode("");
      onSuccess(session);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : isSignup
            ? "Could not create your account."
            : "Could not log in.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50/80 text-slate-900 flex flex-col items-center justify-center px-4 py-12 font-sans">
      <div className="w-full max-w-md space-y-6">
        <div className="flex flex-col items-center text-center gap-2">
          <div className="relative flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-tr from-indigo-600 via-violet-600 to-purple-600 text-white shadow-md shadow-indigo-500/25 ring-1 ring-indigo-200">
            <span className="font-black text-lg">J</span>
          </div>
          <h1 className="font-black text-2xl tracking-tight text-slate-900">Joblio</h1>
          <p className="text-sm text-slate-600">
            {isSignup ? "Create your account to get started." : "Log in to continue to your workspace."}
          </p>
        </div>

        <Card
          variant="elevated"
          radius="3xl"
          padding="panel"
          className="shadow-xl shadow-slate-200/60 space-y-5"
        >
          {canSignup && (
            <Tabs>
              <Tabs.List tone="slate" className="grid grid-cols-2 w-full">
                <Tabs.Tab
                  active={activeMode === "login"}
                  tone="slate"
                  disabled={submitting}
                  onClick={() => switchMode("login")}
                  className="justify-center w-full"
                >
                  Log in
                </Tabs.Tab>
                <Tabs.Tab
                  active={activeMode === "signup"}
                  tone="slate"
                  disabled={submitting}
                  onClick={() => switchMode("signup")}
                  className="justify-center w-full"
                >
                  Sign up
                </Tabs.Tab>
              </Tabs.List>
            </Tabs>
          )}

          {notice && (
            <div
              role="status"
              className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs font-semibold text-amber-800"
            >
              {notice}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <Field label="Email" htmlFor="auth-email">
              <Input
                id="auth-email"
                type="email"
                autoComplete="email"
                required
                autoFocus
                disabled={submitting}
                variant="subtle"
                size="lg"
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </Field>

            <Field
              label="Password"
              htmlFor="auth-password"
              hint={isSignup ? "At least 10 characters." : undefined}
            >
              <Input
                id="auth-password"
                type="password"
                autoComplete={isSignup ? "new-password" : "current-password"}
                required
                minLength={isSignup ? 10 : undefined}
                disabled={submitting}
                variant="subtle"
                size="lg"
                placeholder={isSignup ? "Create a password" : "Enter your password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>

            {needsInviteCode && (
              <Field label="Invite code" htmlFor="auth-invite-code">
                <Input
                  id="auth-invite-code"
                  type="text"
                  autoComplete="one-time-code"
                  required
                  disabled={submitting}
                  variant="subtle"
                  size="lg"
                  mono
                  placeholder="Enter your invite code"
                  value={inviteCode}
                  onChange={(e) => setInviteCode(e.target.value)}
                />
              </Field>
            )}

            {error && (
              <div
                role="alert"
                className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs font-semibold text-rose-700"
              >
                {error}
              </div>
            )}

            <Button
              type="submit"
              variant="primary-strong"
              size="compact-tall-black"
              loading={submitting}
              className="w-full"
            >
              {submitting
                ? isSignup
                  ? "Creating account..."
                  : "Logging in..."
                : isSignup
                  ? "Create account"
                  : "Log in"}
            </Button>
          </form>
        </Card>
      </div>
    </div>
  );
}
