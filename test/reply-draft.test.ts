import assert from "node:assert/strict";
import { test } from "node:test";
import { keepLinks } from "../src/inbox.js";
import {
  copiesTheirWords,
  messageOnly,
  stillHinglish,
  transcript,
  unsupportedNumbers,
  unverifiedExperience,
} from "../src/reply-draft.js";

test("figures the model made up are caught", () => {
  assert.deepEqual(unsupportedNumbers("Tuesday at 4 works, budget 5000", "Tuesday 4 baje"), ["5000"]);
  assert.deepEqual(unsupportedNumbers("See you at 4", "at 4"), []);
});

test("an HTML link keeps its address", () => {
  assert.equal(keepLinks('<a href="https://x.com/a?b=1&amp;c=2">Book a slot</a>'), "Book a slot (https://x.com/a?b=1&c=2)");
  assert.equal(keepLinks('<a href="https://x.com">https://x.com</a>'), "https://x.com");
  assert.equal(keepLinks('<a href="javascript:alert(1)">no</a>'), '<a href="javascript:alert(1)">no</a>');
});

test("a draft that parrots their message is caught", () => {
  const theirs = "We have received your application and will carefully review it soon.";
  assert.equal(copiesTheirWords("Hi. We have received your application and will carefully review it.", theirs), true);
  assert.equal(copiesTheirWords("Thanks, please share a time for a call.", theirs), false);
});

test("greeting and sign-off are stripped from the model's message", () => {
  assert.equal(messageOnly("Hi Acme team,\n\nTuesday works.\n\nBest regards,\nTeam X"), "Tuesday works.");
  assert.equal(messageOnly("Tuesday works."), "Tuesday works.");
});

test("untranslated Hinglish is noticed", () => {
  assert.equal(stillHinglish("Hum ye kaam kar sakte hain"), true);
  assert.equal(stillHinglish("Yes, we can take on this work."), false);
});

test("the conversation is labelled by who wrote what", () => {
  const out = transcript([{ direction: "out", text: "our pitch" }, { direction: "in", text: "tell us more" }]);
  assert.equal(out, "US: our pitch\n\nTHEM: tell us more");
});

test("claimed experience using unverified terms from their text is caught", () => {
  const theirs = "Have you done anything like this before? We need an AI-powered application with CRM functionalities and automated workflows.";
  const facts = "Services: AI-powered applications, workflow automation, React, Node.js.";
  const reply = "Yes, we have experience in building AI-powered applications that integrate CRM functionalities and automate workflows.";
  assert.deepEqual(unverifiedExperience(reply, theirs, facts), ["CRM"]);
  assert.deepEqual(unverifiedExperience("We have integrated crm systems for clients.", theirs, facts), ["crm"]);
  assert.deepEqual(unverifiedExperience("Our experience with Shopify helps us ship fast.", "We need Shopify integration.", facts), ["Shopify"]);
  assert.deepEqual(unverifiedExperience("We have built HubSpot connectors before.", "We need HubSpot.", facts), ["HubSpot"]);
});

test("legitimate experience claims, allowed terms, and ordinary words pass", () => {
  const theirs = "We need an AI-powered application with CRM integration and automated workflows.";
  const facts = "Services: AI-powered applications, workflow automation, React, REST APIs.";
  // Supported claim using facts, plus discussing CRM without claiming past experience.
  assert.deepEqual(
    unverifiedExperience(
      "Yes, we have built AI-powered applications and REST APIs. We would be glad to discuss your CRM requirements.",
      theirs,
      facts,
    ),
    [],
  );
  // Term explicitly typed by the user in instruction or currentDraft is allowed.
  assert.deepEqual(
    unverifiedExperience("Yes, we have built CRM tools.", theirs, `${facts}\nMention our CRM work`),
    [],
  );
  // Ordinary words shared with their text do not trigger false positives.
  assert.deepEqual(
    unverifiedExperience(
      "We have built applications and automated workflows for teams.",
      theirs,
      "Services: web software.",
    ),
    [],
  );
  // Negated claim is not flagged.
  assert.deepEqual(
    unverifiedExperience(
      "We do not have experience with CRM, but we have built React web apps.",
      theirs,
      facts,
    ),
    [],
  );
});
