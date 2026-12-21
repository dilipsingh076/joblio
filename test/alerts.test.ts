import assert from "node:assert/strict";
import { test } from "node:test";
import { extractHtmlBody, parseAlert } from "../src/sources/alerts.js";

function toQp(input: string): string {
  const bytes = Buffer.from(input, "utf8");
  let out = "";
  for (const byte of bytes) {
    if (byte === 0x3d || byte > 0x7e) {
      out += `=${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    } else {
      out += String.fromCharCode(byte);
    }
  }
  return out;
}

function multipartQp(plainText: string, html: string, boundary = "=_Part_Test"): string {
  return [
    `From: alerts@linkedin.com`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    ``,
    `--${boundary}`,
    `Content-Type: text/plain; charset=UTF-8`,
    `Content-Transfer-Encoding: quoted-printable`,
    ``,
    toQp(plainText),
    `--${boundary}`,
    `Content-Type: text/html; charset=UTF-8`,
    `Content-Transfer-Encoding: quoted-printable`,
    ``,
    toQp(html),
    `--${boundary}--`,
    ``,
  ].join("\r\n");
}

function multipartBase64(plainText: string, html: string, boundary = "=_Part_B64"): string {
  return [
    `From: alert@in.indeed.com`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    ``,
    `--${boundary}`,
    `Content-Type: text/plain; charset=UTF-8`,
    `Content-Transfer-Encoding: quoted-printable`,
    ``,
    toQp(plainText),
    `--${boundary}`,
    `Content-Type: text/html; charset=UTF-8`,
    `Content-Transfer-Encoding: base64`,
    ``,
    Buffer.from(html, "utf8").toString("base64"),
    `--${boundary}--`,
    ``,
  ].join("\r\n");
}

test("decodes only text/html from quoted-printable multipart/alternative without mojibake", () => {
  const plainPart =
    "Fake Plain Role\nhttps://www.linkedin.com/comm/jobs/view/999/\nPlain Co · Remote";
  const htmlPart = `<h1>Your job alert for Full Stack Developer</h1>
<a href="https://www.linkedin.com/comm/jobs/search?keywords=fullstack">Your job alert for Full Stack Developer</a>
<table><tr><td>
<a href="https://www.linkedin.com/comm/jobs/view/111/"><img alt="Example Co"></a></td><td><a href="https://www.linkedin.com/comm/jobs/view/111/"><table><tbody><tr><td><a href="https://www.linkedin.com/comm/jobs/view/111/?trackingId=x"> FULL STACK DEVELOPER </a></td></tr><tr><td><p> Example Co &middot; Mumbai (On-site) </p></td></tr><tr><td><p> Easy Apply </p></td></tr></tbody></table></a>
</td></tr><tr><td>
<a href="https://www.linkedin.com/comm/jobs/view/111/?trackingId=dup"> FULL STACK DEVELOPER </a></td></tr><tr><td><p> Example Co · Mumbai (On-site) </p></td></tr><tr><td>
<a href="https://www.linkedin.com/comm/jobs/view/222/?trackingId=y"> Développeur Senior </a></td></tr><tr><td><p> Café Tech · Zürich – Remote </p></td></tr></table>`;

  const raw = multipartQp(plainPart, htmlPart);
  const decoded = extractHtmlBody(raw);

  assert.equal(decoded.includes("Fake Plain Role"), false);
  assert.equal(decoded.includes("Café Tech"), true);
  assert.equal(decoded.includes("Ã"), false);
  assert.equal(decoded.includes("Â"), false);

  const listings = parseAlert(decoded, "LinkedIn", Date.parse("2026-01-01T00:00:00Z"));
  assert.equal(listings.length, 2);

  const first = listings[0]!;
  assert.equal(first.role, "FULL STACK DEVELOPER");
  assert.equal(first.company, "Example Co");
  assert.equal(first.location, "Mumbai (On-site)");
  assert.equal(first.applyUrl, "https://www.linkedin.com/comm/jobs/view/111/");
  assert.equal(first.company.includes("<") || first.company.includes(">"), false);
  assert.equal((first.location ?? "").includes("<") || (first.location ?? "").includes(">"), false);

  const second = listings[1]!;
  assert.equal(second.role, "Développeur Senior");
  assert.equal(second.company, "Café Tech");
  assert.equal(second.location, "Zürich");
  assert.equal(second.applyUrl, "https://www.linkedin.com/comm/jobs/view/222/");
});

test("decodes split UTF-8 quoted-printable bytes via Buffer", () => {
  const raw = [
    `Content-Type: text/html; charset=UTF-8`,
    `Content-Transfer-Encoding: quoted-printable`,
    ``,
    `<p>Caf=C3=\r\n=A9 =C2=\r\n=B7 Z=C3=BCrich</p>`,
  ].join("\r\n");
  assert.equal(extractHtmlBody(raw), "<p>Café · Zürich</p>");
});

test("decodes base64 text/html part with non-ASCII text", () => {
  const html = `<h2><a href="https://in.indeed.com/rc/clk/dl?jk=b64">Développeur UI</a></h2><p>Café Co</p><p>Bengaluru, Karnataka</p>`;
  const raw = multipartBase64("Ignore plain text", html);
  const decoded = extractHtmlBody(raw);

  assert.equal(decoded.includes("Ignore plain text"), false);
  const listings = parseAlert(decoded, "Indeed", Date.parse("2026-01-01T00:00:00Z"));
  assert.equal(listings.length, 1);
  assert.equal(listings[0]!.role, "Développeur UI");
  assert.equal(listings[0]!.company, "Café Co");
  assert.equal(listings[0]!.location, "Bengaluru, Karnataka");
});

test("parses Indeed structure with and without logo, with rating, and keeps query string without jk/vjk", () => {
  const html = `<h1><a href="https://in.indeed.com/jobs?q=UI+Developer">25 new UI Developer jobs</a></h1>
<table><tr><td>
<h2><a href="https://in.indeed.com/rc/clk/dl?jk=abc&amp;from=ja">Senior UI Developer</a></h2></td></tr><tr><td><table><tr><td><img src="x" alt=" "/></td><td><table><tr><td><p>Example Co</p></td></tr><tr><td><p>Bengaluru, Karnataka</p></td></tr></table></td></tr></table><p>Easily apply</p><p>1 day ago</p>
</td></tr><tr><td>
<h2><a href="https://in.indeed.com/rc/clk/dl?from=ja&amp;token=xyz">Staff Frontend Engineer</a></h2></td></tr><tr><td><table><tr><td><table><tr><td><p>Rated Corp 4.2 ★</p></td></tr><tr><td><p>Hyderabad, Telangana</p></td></tr></table></td></tr></table><p>Easily apply</p><p>2 days ago</p>
</td></tr><tr><td>
<h2><a href="https://in.indeed.com/rc/clk/dl?vjk=def&amp;extra=1">React Engineer</a></h2></td></tr><tr><td><table><tr><td><p>Star Labs</p></td><td><p>4.5</p></td></tr><tr><td><p>Café Hub — Remote</p></td></tr></table>
</td></tr></table>`;

  const listings = parseAlert(extractHtmlBody(multipartQp("plain", html)), "Indeed", Date.parse("2026-01-01T00:00:00Z"));
  assert.equal(listings.length, 3);

  assert.equal(listings[0]!.role, "Senior UI Developer");
  assert.equal(listings[0]!.company, "Example Co");
  assert.equal(listings[0]!.location, "Bengaluru, Karnataka");
  assert.equal(listings[0]!.applyUrl, "https://in.indeed.com/rc/clk/dl?jk=abc");

  assert.equal(listings[1]!.role, "Staff Frontend Engineer");
  assert.equal(listings[1]!.company, "Rated Corp");
  assert.equal(listings[1]!.location, "Hyderabad, Telangana");
  assert.equal(listings[1]!.applyUrl, "https://in.indeed.com/rc/clk/dl?from=ja&token=xyz");

  assert.equal(listings[2]!.role, "React Engineer");
  assert.equal(listings[2]!.company, "Star Labs");
  assert.equal(listings[2]!.location, "Café Hub");
  assert.equal(listings[2]!.applyUrl, "https://in.indeed.com/rc/clk/dl?vjk=def");
});

test("never emits a listing whose company or location contains angle brackets", () => {
  const html = `
<h2><a href="https://in.indeed.com/rc/clk/dl?jk=bad1">Broken Company Role</a></h2><p>Bad &lt;Co&gt;</p><p>Mumbai</p>
<h2><a href="https://in.indeed.com/rc/clk/dl?jk=bad2">Broken Location Role</a></h2><p>Good Co</p><p>City &lt;broken</p>
<h2><a href="https://in.indeed.com/rc/clk/dl?jk=good">Good Role</a></h2><p>Clean Co</p><p>Pune, Maharashtra</p>
`;
  const listings = parseAlert(html, "Indeed", Date.parse("2026-01-01T00:00:00Z"));
  assert.equal(listings.length, 1);
  assert.equal(listings[0]!.company, "Clean Co");
  assert.equal(listings[0]!.location, "Pune, Maharashtra");
});
