import { useEffect, useState } from "react";
import type { SmtpAccount } from "../api";
import { Select } from "../primitives";

const KEY = "joblio-smtp-account";

/** The mailbox to send from, remembered between screens. */
export function useAccount(accounts: SmtpAccount[] | undefined): [string, (id: string) => void] {
  const [id, setId] = useState(() => localStorage.getItem(KEY) ?? "1");
  // A remembered account may since have been removed from .env.
  const known = !accounts || accounts.some((a) => a.id === id);
  useEffect(() => localStorage.setItem(KEY, id), [id]);
  return [known ? id : "1", setId];
}

export function AccountSelect({
  accounts,
  value,
  onChange,
}: {
  accounts: SmtpAccount[] | undefined;
  value: string;
  onChange: (id: string) => void;
}) {
  return (
    <label className="flex items-center gap-2 text-xs font-bold text-slate-700 min-w-0">
      <span className="shrink-0">Send from</span>
      <Select
        variant="clean"
        size="sm"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="min-w-0 max-w-full"
      >
        {(accounts ?? []).map((a) => (
          <option key={a.id} value={a.id} disabled={!!a.problem}>
            {a.from}
            {a.problem ? " (check .env)" : ""}
          </option>
        ))}
      </Select>
    </label>
  );
}
