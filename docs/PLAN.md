# Joblio feature plan

Ordered by the damage each gap does today. Sizes are rough: S, M, L.

## Why this order
In a review of 41 unsent letters, many claimed experience the CV does not have
(embedded hardware, ROS, Java, sales campaigns), and several ignored what the post
asked for. The claim check passed most of them.

## Phase 1 — do not send a bad application
| # | Feature | Size | Done when | State |
|---|---------|------|-----------|-------|
| 1.1 | Show what the post asks for (subject line, own form, location, language) | S | warning on the job before sending | **built** |
| 1.2 | Apply a required subject line automatically | S | subject follows the post's format | **built** |
| 1.3 | Letters assembled from CV facts; the model writes at most one linking sentence | M | no sentence about experience that is not from the CV or answers file | **built** (no model sentence; `LETTER_STYLE=ai` turns AI writing back on) |
| 1.4 | Bulk send holds jobs with a location, language or form rule, and lists them | S | nothing held is sent without opening it | **built** |

## Phase 2 — work the replies
| # | Feature | Size | Done when | State |
|---|---------|------|-----------|-------|
| 2.1 | Sort replies: interview, question, rejection, automatic | M | Inbox groups them; rules first, you can correct | **built** |
| 2.2 | Stages: Interview, Offer, Rejected, with next-action date | M | a pipeline view and a "due today" list | **built** |
| 2.3 | Scan Spam and other folders as well as Inbox | S | a reply in Spam is found | **built** |

## Phase 3 — spend effort on jobs you can get
| # | Feature | Size | Done when | State |
|---|---------|------|-----------|-------|
| 3.1 | Hard rules lower the match score (on-site abroad, language, other profession) | M | such jobs are never drafted automatically | **built** |
| 3.2 | Profile settings for location, sponsorship need, languages | S | used by 3.1 | **built** |

## Phase 4 — learn what works
| # | Feature | Size | Done when | State |
|---|---------|------|-----------|-------|
| 4.1 | Reply and bounce rate by source, role and match band | M | a small report on the Dashboard | **built** |
| 4.2 | Check an address's domain accepts mail before sending | S | dead domains are flagged, not sent | **built** |

## Not planned
Automatic sending without review, and applying through third-party sites on your behalf.
