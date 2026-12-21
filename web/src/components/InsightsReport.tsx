import { useEffect, useState } from "react";
import { api, type Insights } from "../api";

const rate = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : "–");

/** Reply and bounce rates for what has been sent. Reloads when the numbers it is based on change. */
export function InsightsReport({ version }: { version: string }) {
  const [data, setData] = useState<Insights | null>(null);

  useEffect(() => {
    api.insights().then(setData).catch(() => setData(null));
  }, [version]);

  if (!data?.total.sent) return null;

  const table = (title: string, rows: Insights["bySource"]) => (
    <table className="w-full text-xs">
      <thead>
        <tr className="text-slate-500 text-right">
          <th className="text-left font-bold text-slate-700 py-1">{title}</th>
          <th className="font-medium">Sent</th>
          <th className="font-medium">Replied</th>
          <th className="font-medium">Positive</th>
          <th className="font-medium">Bounced</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.label} className="border-t border-slate-100 text-right text-slate-700">
            <td className="text-left py-1">{r.label}</td>
            <td>{r.sent}</td>
            <td>{rate(r.replied, r.sent)} ({r.replied})</td>
            <td>{r.positive}</td>
            <td>{rate(r.bounced, r.sent)} ({r.bounced})</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  const { total } = data;
  return (
    <details className="rounded-2xl bg-white border border-slate-200 p-4">
      <summary className="cursor-pointer text-sm font-bold text-slate-900">
        What gets replies: {total.sent} sent, {rate(total.replied, total.sent)} replied, {total.positive} positive, {rate(total.bounced, total.sent)} bounced
      </summary>
      <div className="mt-3 grid gap-4 lg:grid-cols-3 items-start">
        {table("By source", data.bySource)}
        {table("By role", data.byRole)}
        {table("By match today", data.byMatch)}
      </div>
      <p className="mt-2 text-xs text-slate-500">
        Match is scored with today's rules, not the score at the time you sent. Small groups swing a lot.
      </p>
    </details>
  );
}
