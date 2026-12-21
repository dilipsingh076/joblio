import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readRequirements, requiredSubject } from "../shared/requirements.js";

const BHG_SENTENCE =
  "Contribute in architectural and design decisions, as a subject matter expert in the technology stack.";

const hasSubjectWarning = (post: string): boolean =>
  readRequirements(post).some((line) => line.startsWith("Subject line:"));

describe("readRequirements — Subject line", () => {
  it("flags genuine email subject instructions", () => {
    const positives = [
      "Please put your name in the subject line",
      'Use the subject "Application - [Your Name]"',
      "include REACT in the subject",
      "Put your role in your subject",
      "Mention Go in the email subject",
      "Please set the email subject clearly.",
      "Subject: Senior Engineer",
      'Email us with subject "Frontend Role".',
      "Apply with the subject Backend Engineer.",
      "The subject of your email should be your name.",
      "The subject should include your GitHub handle.",
      "The subject must start with ENG.",
      "Set the subject to read Application.",
    ];

    for (const post of positives) {
      assert.equal(hasSubjectWarning(post), true, `Expected Subject line warning for: ${post}`);
    }
  });

  it("ignores non-email uses of the word subject", () => {
    const negatives = [
      BHG_SENTENCE,
      "we are subject to change",
      "subject to background checks",
      "subject matter expert",
      "Strong knowledge across multiple subject areas.",
      "Hired as a subject expert in distributed systems.",
      "Familiar with the subject matter.",
      "Deep experience in the subject area.",
      "Comfortable teaching school subjects.",
      "The offer is subject to reading and signing our NDA.",
      "Assess the subject's qualifications.",
    ];

    for (const post of negatives) {
      assert.equal(hasSubjectWarning(post), false, `Unexpected Subject line warning for: ${post}`);
    }
  });
});

describe("requiredSubject", () => {
  it("fills a quoted subject template containing a name slot", () => {
    const subject = requiredSubject(
      'subject "Application - [Your Name]"',
      "Senior Engineer",
      "Ada Lovelace",
    );
    assert.equal(subject, "Application - Ada Lovelace");
  });

  it("returns undefined for the BHG sentence", () => {
    const subject = requiredSubject(BHG_SENTENCE, "Senior Engineer", "Ada Lovelace");
    assert.equal(subject, undefined);
  });
});
