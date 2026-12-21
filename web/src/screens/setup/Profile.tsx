import { useEffect, useState } from "react";
import { api, type Sender } from "../../api";
import { Button, Field, Panel, Problem } from "../../ui";

/**
 * Who the letters are from.
 *
 * ── Why this had no screen until now ──────────────────────────────────────────
 *
 * Every application is signed with this and sent from this address, and the only way to set it was
 * to hand-write profile/sender.json. So a fresh install produced unsigned letters with no reply
 * address, and nothing in the app said why — the one screen that could have explained it did not
 * exist.
 *
 * Name and email are required because each has a job: the name signs the letter, the address is
 * where a reply lands. The rest are optional and appear in the signature only when filled.
 */
export function Profile({ onSaved }: { onSaved: () => void }) {
  const [sender, setSender] = useState<Sender>();
  const [original, setOriginal] = useState<string>("");
  const [failure, setFailure] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  const load = () => {
    void api
      .sender()
      .then((value) => {
        const filled: Sender = { links: {}, ...value };
        setSender(filled);
        setOriginal(JSON.stringify(filled));
      })
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error.message : "Could not read your details."),
      );
  };
  useEffect(load, []);

  if (failure && !sender) return <Problem why={failure} retry={load} />;
  if (!sender) return <p className="text-sm text-neutral-500">Loading…</p>;

  const dirty = JSON.stringify(sender) !== original;
  const ready = sender.name.trim() !== "" && sender.email.trim() !== "";

  const set = (patch: Partial<Sender>) => setSender((current) => ({ ...current!, ...patch }));

  const setLink = (name: string, value: string) =>
    setSender((current) => ({ ...current!, links: { ...(current!.links ?? {}), [name]: value } }));

  const save = async () => {
    setSaving(true);
    setFailure(undefined);
    try {
      // Empty links are dropped rather than written as blank entries in the signature.
      const links = Object.fromEntries(
        Object.entries(sender.links ?? {}).filter(([, href]) => href.trim() !== ""),
      );
      const next = await api.saveSender({ ...sender, links });
      const filled: Sender = { links: {}, ...next };
      setSender(filled);
      setOriginal(JSON.stringify(filled));
      setSaved(true);
      window.setTimeout(() => setSaved(false), 2200);
      onSaved();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not save.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      {failure ? <Problem why={failure} /> : null}

      <Panel title="Your details">
        <p className="mt-1.5 text-sm text-neutral-600 dark:text-neutral-400">
          These sign every letter and decide where a reply goes. Nothing here leaves your machine
          except as part of an application you send.
        </p>

        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <Field
            label="Full name"
            help="Signs the letter, exactly as written."
            id="sender-full-name"
            value={sender.name}
            onChange={(value) => set({ name: value })}
            placeholder="Your full name"
            required
          />
          <Field
            label="Email"
            help="The From address, and where replies arrive."
            id="sender-email"
            value={sender.email}
            onChange={(value) => set({ email: value })}
            placeholder="you@example.com"
            required
          />
          <Field
            label="Phone"
            help="Optional. Appears in the signature."
            id="sender-phone"
            value={sender.phone ?? ""}
            onChange={(value) => set({ phone: value })}
            placeholder="+91 76651 35229"
          />
          <Field
            label="Location"
            help="Optional. Recruiters read this before the letter."
            id="sender-location"
            value={sender.location ?? ""}
            onChange={(value) => set({ location: value })}
            placeholder="Thane, Maharashtra"
          />
        </div>

        <h3 className="mt-5 text-sm font-medium">Links</h3>
        <p className="mt-0.5 text-xs text-neutral-500">
          Optional. Left blank, they are simply left out of the signature.
        </p>
        <div className="mt-2 grid gap-4 sm:grid-cols-2">
          {["LinkedIn", "GitHub", "Portfolio"].map((name) => (
            <Field
              key={name}
              id={"sender-link-" + name.toLowerCase()}
              label={name}
              value={sender.links?.[name] ?? ""}
              onChange={(value) => setLink(name, value)}
              placeholder={`https://…`}
            />
          ))}
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-3 border-t border-neutral-200 pt-3 dark:border-neutral-800">
          <Button kind="primary" onClick={() => void save()} disabled={saving || !dirty || !ready}>
            {saving ? "Saving…" : saved ? "Saved ✓" : "Save details"}
          </Button>
          {!ready ? (
            <span className="text-sm text-amber-700 dark:text-amber-500">
              A name and an email are needed before anything can be sent.
            </span>
          ) : dirty ? (
            <span className="text-sm text-neutral-500">Unsaved changes</span>
          ) : null}
        </div>
      </Panel>
    </div>
  );
}
