/** The follow-up a company sends when a pitch gets no answer. Used for the preview and the real send. */
export function companyFollowUpMessage(
  job: { company?: string; role?: string },
  companyName: string,
): { subject: string; body: string } {
  return {
    subject: `Re: ${job.role || job.company}`,
    body: `Hi ${job.company} team,\n\nI am following up on our note about ${job.role || "your work"}. If it is useful, we would be glad to share how we can help.\n\nBest regards,\nTeam ${companyName}`,
  };
}
