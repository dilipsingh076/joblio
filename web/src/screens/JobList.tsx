import { useMemo, useState } from "react";
import { relevanceOf, routeOf, type Job, type Relevance, type Route } from "../api";
import { Button, Icon, Pill } from "../ui";

/**
 * The openings, and what can be done with each.
 *
 * ── What this had to fix from the old screen ───────────────────────────────────
 *
 * The old list was a table with an editable cell per field, and it answered the wrong question well:
 * it showed you every value and left you to work out which rows you could act on. Measured on this
 * feed, 27 of 257 openings publish an address — so "can this be emailed" is the question, and reading
 * 257 tags to answer it is the wrong way round.
 *
 * So: the split is stated once at the top, the route is a filter, and each row says in words what
 * applying to it involves rather than naming a mechanism.
 */

const PAGE = 30;

type RouteFilter = "any" | "mail" | "form";

const ROUTE_LABEL: Record<Route, { short: string; long: string }> = {
  mail: {
    short: "Sends from your mail",
    long: "This listing published an address, so solo can send the letter for you.",
  },
  form: {
    short: "Paste into their form",
    long:
      "No address published — most listings do not publish one. The letter still gets written; you " +
      "paste it into the employer's form, which is a copy rather than an evening of writing.",
  },
  none: {
    short: "No way in published",
    long: "Neither an address nor a link, so there is nothing to apply to yet.",
  },
};

export function JobList({ jobs, onReload }: { jobs: Job[]; onReload: () => void }) {
  const [route, setRoute] = useState<RouteFilter>("any");
  const [match, setMatch] = useState<Relevance | "any">("any");
  const [search, setSearch] = useState("");
  const [showing, setShowing] = useState(PAGE);
  const [showHeld, setShowHeld] = useState(false);

  const { inField, heldBack, byRoute } = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const matching = jobs.filter(
      (job) =>
        needle === "" ||
        job.role.toLowerCase().includes(needle) ||
        job.company.toLowerCase().includes(needle),
    );

    /**
     * Out-of-field roles are shown, last, behind a disclosure.
     *
     * Not hidden: an early version of this project sent applications to housekeeping, nursing and
     * data-entry roles, so the gate matters — but silently dropping rows is how somebody stops
     * believing the list. They are here to be disagreed with.
     */
    const held = matching.filter((job) => job.fit?.likelyMismatch);
    /**
     * The relevance filter sits on top of the in-field gate, not instead of it.
     *
     * The gate answers "may this be applied to at all" and clears nearly everything on an
     * engineering feed. This answers the question that is actually left — how close is it to *my*
     * work — and the list arrives ordered by it.
     */
    const field = matching
      .filter((job) => !job.fit?.likelyMismatch)
      .filter((job) => match === "any" || relevanceOf(job) === match);

    return {
      inField: field,
      heldBack: held,
      byRoute: {
        mail: field.filter((job) => routeOf(job) === "mail"),
        form: field.filter((job) => routeOf(job) !== "mail"),
      },
    };
  }, [jobs, search]);

  const shown = route === "mail" ? byRoute.mail : route === "form" ? byRoute.form : inField;
  const visible = shown.slice(0, showing);

  const pick = (next: RouteFilter) => {
    setRoute(next);
    setShowing(PAGE);
  };

  return (
    <div className="space-y-5">
      <header>
        <h2 className="text-lg font-semibold tracking-tight">Openings</h2>
        <p className="mt-1.5 text-sm text-neutral-600 dark:text-neutral-400">
          <strong className="font-medium text-neutral-900 dark:text-neutral-100">{inField.length}</strong> in
          your field
          {heldBack.length > 0 ? (
            <span className="text-neutral-500">, {heldBack.length} held back</span>
          ) : null}
          .
        </p>
        {/*
          The split, stated before it is discovered one row at a time. Somebody reading a list in a tool
          that emails applications will assume every row can be emailed, and then find that most cannot.
        */}
        {inField.length > 0 ? (
          <p className="mt-1 text-sm text-neutral-500">
            <strong className="font-medium text-neutral-700 dark:text-neutral-300">
              {byRoute.mail.length}
            </strong>{" "}
            solo can send from your own mail. The other{" "}
            <strong className="font-medium text-neutral-700 dark:text-neutral-300">
              {byRoute.form.length}
            </strong>{" "}
            publish a form — those still get a written letter, you paste it in.
          </p>
        ) : null}
      </header>

      <div className="flex flex-wrap items-center gap-2">
        {inField.length > 0 ? (
          <div className="flex rounded-md border border-neutral-300 p-0.5 dark:border-neutral-700">
            {(
              [
                ["any", `All ${inField.length}`],
                ["mail", `From your mail ${byRoute.mail.length}`],
                ["form", `Their form ${byRoute.form.length}`],
              ] as Array<[RouteFilter, string]>
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => pick(value)}
                aria-pressed={route === value}
                className={`rounded px-2.5 py-1 text-sm transition-colors ${
                  route === value
                    ? "bg-indigo-600 text-white shadow-sm"
                    : "text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        ) : null}

        <div className="flex rounded-lg p-0.5 ring-1 ring-neutral-300 dark:ring-neutral-700">
          {(
            [
              ["any", "Any match"],
              ["strong", "Strong"],
              ["some", "Some"],
              ["none", "No overlap"],
            ] as Array<[Relevance | "any", string]>
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              onClick={() => {
                setMatch(value);
                setShowing(PAGE);
              }}
              aria-pressed={match === value}
              title="How much of this role appears in your CV"
              className={`rounded px-2.5 py-1 text-sm transition-colors ${
                match === value
                  ? "bg-indigo-600 text-white shadow-sm"
                  : "text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <input
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setShowing(PAGE);
          }}
          placeholder="Search role or company"
          aria-label="Search openings"
          className="w-56 rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-sm placeholder:text-neutral-400 dark:border-neutral-700 dark:bg-neutral-900"
        />

        <span className="ml-auto">
          <Button onClick={onReload} size="sm">
            Reload
          </Button>
        </span>
      </div>

      {shown.length === 0 ? (
        <Empty route={route} mail={byRoute.mail.length} form={byRoute.form.length} onPick={pick} />
      ) : (
        <ul className="space-y-2">
          {visible.map((job) => (
            <li key={job.id}>
              <Row job={job} />
            </li>
          ))}
        </ul>
      )}

      {shown.length > visible.length ? (
        <div className="flex flex-col items-center gap-1.5">
          <Button onClick={() => setShowing((count) => count + PAGE)}>
            Show {Math.min(PAGE, shown.length - visible.length)} more
          </Button>
          <span className="text-xs text-neutral-500">
            {visible.length} of {shown.length}
          </span>
        </div>
      ) : null}

      {heldBack.length > 0 ? (
        <section className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-neutral-200/80 dark:bg-neutral-900 dark:ring-neutral-800">
          <button
            type="button"
            onClick={() => setShowHeld((value) => !value)}
            className="flex w-full items-baseline justify-between gap-3 text-left"
          >
            <span>
              <span className="text-sm font-medium">
                {heldBack.length} held back as outside your field
              </span>
              <span className="mt-0.5 block text-sm text-neutral-500">
                Nothing in your CV speaks to these. They are here so you can disagree — not hidden.
              </span>
            </span>
            <span className="shrink-0 text-sm font-medium text-indigo-700 dark:text-indigo-400">
              {showHeld ? "Hide" : "Show"}
            </span>
          </button>

          {showHeld ? (
            <ul className="mt-4 space-y-2">
              {heldBack.slice(0, PAGE).map((job) => (
                <li key={job.id}>
                  <Row job={job} held />
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

function Row({ job, held = false }: { job: Job; held?: boolean }) {
  const route = routeOf(job);
  const label = ROUTE_LABEL[route];
  const sent = job.status === "SENT" || job.status === "REPLIED";

  return (
    <article
      className={`rounded-xl bg-white p-4 shadow-sm ring-1 ring-neutral-200/80 transition-shadow hover:shadow-md dark:bg-neutral-900 dark:ring-neutral-800 ${
        held ? "opacity-70" : ""
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <h3 className="min-w-0 text-base font-medium leading-snug">
          {/* Two lines, because some titles are three roles: "Head of Design Engineering, Software
              Engineer (multiple), Customer Success Engineer" is one real title in this feed. */}
          <span className="line-clamp-2">{job.role}</span>
        </h3>

        <div className="flex shrink-0 items-center gap-1.5">
          {sent ? <Pill tone="good" icon="check">{job.repliedAt ? "Replied" : "Applied"}</Pill> : null}
          {held ? <Pill tone="danger">Outside your field</Pill> : null}
          <Pill
            tone={route === "mail" ? "accent" : route === "form" ? "plain" : "warn"}
            icon={route === "mail" ? "mail" : route === "form" ? "form" : "alert"}
            title={label.long}
          >
            {label.short}
          </Pill>
        </div>
      </div>

      <p className="mt-1 truncate text-sm text-neutral-500">
        {job.company || "Company not named"}
        {job.location ? <span className="text-neutral-400"> · {job.location}</span> : null}
        <span className="text-neutral-400"> · {age(job.addedAt)}</span>
      </p>

      {/* Where this came from. A role and a company with no link is a claim you cannot check. */}
      {job.sourceUrl ? (
        <a
          href={job.sourceUrl}
          target="_blank"
          rel="noreferrer noopener"
          className="mt-1 inline-flex items-center gap-1 text-xs text-indigo-700 hover:underline dark:text-indigo-400"
        >
          <Icon name="external" className="size-3" />
          View the original listing
        </a>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
        {job.fit?.matched?.length ? (
          <span className="flex min-w-0 flex-wrap items-center gap-1">
            {job.fit.matched.slice(0, 4).map((word) => (
              <span
                key={word}
                className="rounded bg-neutral-100 px-1.5 py-0.5 font-mono text-xs text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400"
              >
                {word}
              </span>
            ))}
          </span>
        ) : (
          <span className="text-xs text-amber-600 dark:text-amber-500">
            nothing in this role appears in your CV
          </span>
        )}

        <span className="ml-auto flex shrink-0 items-center gap-2 text-xs text-neutral-500">
          {job.hasDraft ? "letter written" : "no letter yet"}
        </span>
      </div>
    </article>
  );
}

function Empty({
  route,
  mail,
  form,
  onPick,
}: {
  route: RouteFilter;
  mail: number;
  form: number;
  onPick: (next: RouteFilter) => void;
}) {
  /**
   * Three ways this list is empty, and they need different sentences. With "From your mail" selected
   * and nothing on that route, "you have applied to everything" would be false while form-route
   * openings sat there unapplied.
   */
  if (route === "mail" && form > 0) {
    return (
      <Nothing title="None of these publish an address">
        Nothing in your field can be emailed right now — the normal case, since most employers publish a
        form instead. The letter still gets written for each one.
        <button
          type="button"
          onClick={() => onPick("form")}
          className="mt-3 inline-flex rounded-lg bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white shadow-sm hover:bg-indigo-700"
        >
          Show the {form} with a form
        </button>
      </Nothing>
    );
  }
  if (route === "form" && mail > 0) {
    return (
      <Nothing title="These all publish an address">
        Every opening in your field can be emailed, so there is nothing to paste by hand.
        <button
          type="button"
          onClick={() => onPick("mail")}
          className="mt-3 inline-flex rounded-lg bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white shadow-sm hover:bg-indigo-700"
        >
          Show the {mail} you can email
        </button>
      </Nothing>
    );
  }
  return (
    <Nothing title="Nothing here yet">
      {/* Was `npm run fetch`. Fetching is a step in this app now, so the instruction is a place to go
          rather than a command to leave and type. */}
      <a href="#find" className="font-medium text-indigo-700 underline dark:text-indigo-400">
        Find some openings
      </a>{" "}
      to get started.
    </Nothing>
  );
}

function Nothing({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-neutral-200 bg-white px-6 py-10 text-center dark:border-neutral-800 dark:bg-neutral-900">
      <p className="text-base font-medium">{title}</p>
      <p className="mx-auto mt-1.5 max-w-prose text-sm text-neutral-600 dark:text-neutral-400">{children}</p>
    </div>
  );
}

/** "3d ago". Short, because it sits at the end of a dense line. */
function age(iso: string): string {
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000);
  if (days <= 0) return "today";
  if (days === 1) return "1d ago";
  if (days < 30) return `${days}d ago`;
  return `${Math.floor(days / 30)}mo ago`;
}
