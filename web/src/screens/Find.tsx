import { useEffect, useState } from "react";
import { api, type FetchResult, type Source, type Stats } from "../api";
import type { StepKey } from "../flow";
import { Button, Nothing, PageHead, Panel, Problem } from "../ui";

/**
 * Step 2 — getting openings in.
 *
 * ── Why this previews before it saves ─────────────────────────────────────────
 *
 * Fetching straight into the tracker is how it filled up with roles nobody would ever apply to: an
 * early run put housekeeping and nursing posts next to engineering ones, and they were only noticed
 * after letters had been written for them. So a fetch shows what it found, how much of it is outside
 * your field, and saves only when asked. The out-of-field count is shown rather than silently
 * dropped — it is a judgement about your CV, and it should be arguable.
 */
export function Find({
  stats,
  onSaved,
  go,
}: {
  stats?: Stats;
  onSaved: () => void;
  go: (key: StepKey) => void;
}) {
  const [sources, setSources] = useState<Source[]>();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [match, setMatch] = useState("");
  const [remoteOnly, setRemoteOnly] = useState(false);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState<"preview" | "save" | undefined>();
  const [found, setFound] = useState<FetchResult>();
  const [failure, setFailure] = useState<string>();
  const [savedNote, setSavedNote] = useState<string>();

  useEffect(() => {
    void api
      .sources()
      .then((payload) => {
        setSources(payload.sources);
        // Everything that needs no API key is on by default — the set that works on a fresh clone.
        setPicked(new Set(payload.sources.filter((source) => !source.needsKey).map((s) => s.key)));
      })
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error.message : "Could not list the sources."),
      );
  }, []);

  const toggle = (key: string) =>
    setPicked((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const run = async (save: boolean) => {
    setBusy(save ? "save" : "preview");
    setFailure(undefined);
    setSavedNote(undefined);
    try {
      const result = await api.fetchSources({
        keys: [...picked],
        save,
        remoteOnly,
        match: match.trim() || undefined,
        consent,
      });
      setFound(result);
      if (save) {
        const added = result.saved?.added ?? 0;
        const updated = result.saved?.updated ?? 0;
        setSavedNote(
          added === 0 && updated === 0
            ? "Nothing new — every one of these was already in your list."
            : `Saved ${added} new opening${added === 1 ? "" : "s"}${updated > 0 ? `, refreshed ${updated}` : ""}.`,
        );
        onSaved();
      }
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "That fetch did not work.");
    } finally {
      setBusy(undefined);
    }
  };

  if (failure && !sources) return <Problem why={failure} retry={() => window.location.reload()} />;

  return (
    <div className="space-y-6">
      <PageHead title="Find openings">
        Pull listings from the sources you pick. Nothing is saved until you say so.
        {stats?.total ? (
          <span className="text-neutral-500"> You have {stats.total} saved already.</span>
        ) : null}
      </PageHead>

      <Panel title="Where to look">
        {sources === undefined ? (
          <p className="mt-2 text-sm text-neutral-500">Loading sources…</p>
        ) : (
          <ul className="mt-3 grid gap-2 sm:grid-cols-2">
            {sources.map((source) => (
              <li key={source.key}>
                <label
                  className={`flex cursor-pointer gap-2.5 rounded-md border p-2.5 transition-colors ${
                    picked.has(source.key)
                      ? "border-indigo-300 bg-indigo-50 dark:border-indigo-900 dark:bg-indigo-950/40"
                      : "border-neutral-200 hover:bg-neutral-50 dark:border-neutral-800 dark:hover:bg-neutral-800/50"
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={picked.has(source.key)}
                    onChange={() => toggle(source.key)}
                    className="mt-0.5"
                  />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium">
                      {source.label}
                      {/* The one property that decides whether solo can send for you, said up front. */}
                      {source.carriesEmail ? (
                        <span className="ml-1.5 text-xs font-normal text-indigo-700 dark:text-indigo-400">
                          publishes addresses
                        </span>
                      ) : null}
                      {source.needsKey ? (
                        <span className="ml-1.5 text-xs font-normal text-neutral-500">needs an API key</span>
                      ) : null}
                      {source.readsMailbox ? (
                        <span className="ml-1.5 text-xs font-normal text-amber-700 dark:text-amber-500">
                          opens your mailbox
                        </span>
                      ) : null}
                    </span>
                    <span className="mt-0.5 block text-xs text-neutral-500">{source.description}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-neutral-200 pt-3 dark:border-neutral-800">
          <input
            value={match}
            onChange={(event) => setMatch(event.target.value)}
            placeholder="Words that must appear (optional)"
            aria-label="Keyword filter"
            className="w-64 rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-sm placeholder:text-neutral-400 dark:border-neutral-700 dark:bg-neutral-900"
          />
          <label className="flex items-center gap-2 text-sm text-neutral-600 dark:text-neutral-400">
            <input type="checkbox" checked={remoteOnly} onChange={() => setRemoteOnly((v) => !v)} />
            Remote only
          </label>

          {/*
            Asked for separately, and off by default.
            Reading a personal mailbox is the most invasive thing this app can do, and it used to
            happen as a side effect of picking "everything" — the source ran whether or not anyone
            had agreed to it. Only Indeed and LinkedIn alert senders are opened, and only listings
            are kept, but that is a promise to make before the fact rather than after.
          */}
          {sources?.some((source) => source.readsMailbox && picked.has(source.key)) ? (
            <label className="flex items-center gap-2 text-sm text-amber-800 dark:text-amber-400">
              <input type="checkbox" checked={consent} onChange={() => setConsent((v) => !v)} />
              Yes, open my Indeed and LinkedIn alert emails
            </label>
          ) : null}

          <div className="ml-auto flex gap-2">
            <Button icon="search" onClick={() => void run(false)} disabled={busy !== undefined || picked.size === 0}>
              {busy === "preview" ? "Looking…" : "See what's there"}
            </Button>
            <Button
              kind="primary"
              icon="plus"
              onClick={() => void run(true)}
              disabled={busy !== undefined || picked.size === 0}
              title="Writes the in-field listings into your tracker"
            >
              {busy === "save" ? "Saving…" : "Fetch and save"}
            </Button>
          </div>
        </div>
        {picked.size === 0 ? (
          <p className="mt-2 text-xs text-amber-700 dark:text-amber-500">Pick at least one source.</p>
        ) : null}
      </Panel>

      {failure ? <Problem why={failure} /> : null}

      {found ? <Result found={found} savedNote={savedNote} go={go} /> : null}
    </div>
  );
}

function Result({
  found,
  savedNote,
  go,
}: {
  found: FetchResult;
  savedNote?: string;
  go: (key: StepKey) => void;
}) {
  const unrelated = found.listings.length - found.savable;

  if (found.listings.length === 0) {
    return (
      <Nothing title="Nothing came back">
        The sources answered but had no listings matching those filters. A narrower keyword or
        "remote only" is the usual cause.
      </Nothing>
    );
  }

  return (
    <Panel>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold">
          {found.listings.length} found · {found.savable} in your field
        </h2>
        {found.duplicates > 0 ? (
          <span className="text-xs text-neutral-500">
            {found.duplicates} were the same job from more than one source
          </span>
        ) : null}
      </div>

      {savedNote ? (
        <p className="mt-2 rounded-md bg-green-50 px-3 py-2 text-sm text-green-800 dark:bg-green-950/40 dark:text-green-300">
          {savedNote}
        </p>
      ) : null}

      {/* Per-source outcome, because "12 found" hides that one source erred and returned nothing. */}
      <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-neutral-500">
        {found.perSource.map((entry) => (
          <li key={entry.key}>
            <span className="text-neutral-700 dark:text-neutral-300">{entry.label}</span>{" "}
            {entry.error ? (
              <span className="text-red-700 dark:text-red-400">failed — {entry.error}</span>
            ) : (
              <>
                {entry.kept} kept of {entry.found}
              </>
            )}
          </li>
        ))}
      </ul>

      {unrelated > 0 ? (
        <p className="mt-3 text-sm text-neutral-600 dark:text-neutral-400">
          {unrelated} were left out as outside your field — nothing in your CV speaks to them. Saving
          keeps only the {found.savable}.
        </p>
      ) : null}

      <ul className="mt-3 divide-y divide-neutral-200 border-t border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
        {found.listings.slice(0, 10).map((listing) => (
          <li key={listing.id} className="flex items-baseline gap-2 py-2 text-sm">
            <span className="min-w-0 flex-1 truncate">
              <span className={listing.unrelated ? "text-neutral-400 line-through" : ""}>
                {listing.role}
              </span>
              <span className="text-neutral-500"> · {listing.company}</span>
            </span>
            <span className="shrink-0 text-xs text-neutral-500">
              {listing.contactEmail ? "has address" : "form only"}
            </span>
          </li>
        ))}
      </ul>
      {found.listings.length > 10 ? (
        <p className="mt-2 text-xs text-neutral-500">
          …and {found.listings.length - 10} more. The list is on the Write step once saved.
        </p>
      ) : null}

      {savedNote ? (
        <div className="mt-4 border-t border-neutral-200 pt-3 dark:border-neutral-800">
          <Button kind="primary" icon="arrow" onClick={() => go("write")}>
            Next: write the letters
          </Button>
        </div>
      ) : null}
    </Panel>
  );
}
