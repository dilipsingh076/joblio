/**
 * Splits `/api/jobs/:id` and `/api/jobs/:id/<action>` into the job id and the action.
 *
 * An action may have two parts (`/followup/send`). Returns undefined for any other path.
 */
export function parseJobPath(path: string): { id: string; action?: string } | undefined {
  const match = /^\/api\/jobs\/([^/]+)((?:\/[a-z-]+){1,2})?$/.exec(path);
  if (!match) return undefined;
  return { id: decodeURIComponent(match[1]!), ...(match[2] ? { action: match[2] } : {}) };
}
