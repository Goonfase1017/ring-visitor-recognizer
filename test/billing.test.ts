import { HMAC_KEY } from "./env";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { Browser, MockRing, hiddenValue, startApp } from "./helpers";
import { computeNonce } from "../src/ring/nonce";
import { CONFIG } from "../src/config";
import { decideAccess, isReviewerEmail } from "../src/billing";

const cfg = CONFIG as { BILLING_ENFORCEMENT: string };
const ring = new MockRing();
let app: Awaited<ReturnType<typeof startApp>>;

const NOPLAN = { accountId: "ava1.ring.account.NOP", email: "nora@example.com", code: "c-nop", access: "acc-nop", refresh: "ref-nop", devices: [{ id: "ava1.ring.device.NOP1", name: "Nora Door" }], image: "FACES:alice", subscriptions: [] as unknown[] };
const REVIEWER = { accountId: "ava1.ring.account.REV", email: "qa.tester7@certagent.developer.ring.com", code: "c-rev", access: "acc-rev", refresh: "ref-rev", devices: [{ id: "ava1.ring.device.REV1", name: "QA Door" }], image: "FACES:alice", subscriptions: [] as unknown[] };
const DOWN = { accountId: "ava1.ring.account.DWN", email: "dan@example.com", code: "c-dwn", access: "acc-dwn", refresh: "ref-dwn", devices: [{ id: "ava1.ring.device.DWN1", name: "Dan Door" }], image: "FACES:alice", subscriptions: "error" as const };

before(async () => {
  await ring.start();
  app = await startApp();
  ring.accounts.push(NOPLAN, REVIEWER, DOWN);
});
after(async () => {
  cfg.BILLING_ENFORCEMENT = "off";
  await app.close();
  await ring.stop();
});

async function link(browser: Browser, acct: { code: string; accountId: string }, partnerEmail: string) {
  assert.equal((await fetch(`${app.base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `code=${acct.code}&client_id=test-client` })).status, 200);
  const time = String(Date.now());
  const page = await browser.get(`/ring/link?nonce=${computeNonce(time, acct.accountId, HMAC_KEY)}&time=${time}`);
  const res = await browser.form("/ring/link/signup", {
    _csrf: hiddenValue(page.text, "_csrf"), nonce: hiddenValue(page.text, "nonce"), time: hiddenValue(page.text, "time"),
    email: partnerEmail, password: "correct horse battery", agree: "yes",
  });
  assert.equal(res.status, 200, res.text);
  assert.match(res.text, /Account linked successfully/);
}

test("reviewer email detection: Ring reviewer domains and subdomains only", () => {
  assert.equal(isReviewerEmail("qa@certagent.developer.ring.com"), true);
  assert.equal(isReviewerEmail("QA@Developer.Ring.com"), true);
  assert.equal(isReviewerEmail("someone@ring.com"), false);
  assert.equal(isReviewerEmail("x@developer.ring.com.evil.com"), false);
  assert.equal(isReviewerEmail("x@notdeveloper.ring.com"), false);
  assert.equal(isReviewerEmail(""), false);
});

test("access rules: pre-release full access, then paid/trial/reviewer/fail-open when enforcement is on", () => {
  cfg.BILLING_ENFORCEMENT = "off";
  assert.deepEqual(decideAccess({ linked: true, ringEmails: ["a@example.com"], subs: [] }), { access: true, reason: "prerelease" });
  cfg.BILLING_ENFORCEMENT = "on";
  assert.deepEqual(decideAccess({ linked: true, ringEmails: ["a@example.com"], subs: [] }), { access: false, reason: "none" });
  assert.deepEqual(decideAccess({ linked: true, ringEmails: ["a@example.com"], subs: [{ subType: "paid", status: "inactive", expiresAt: null }] }), { access: false, reason: "ended" });
  assert.deepEqual(decideAccess({ linked: true, ringEmails: ["a@example.com"], subs: [{ subType: "paid", status: "active", expiresAt: null }] }), { access: true, reason: "paid" });
  assert.deepEqual(decideAccess({ linked: true, ringEmails: ["a@example.com"], subs: [{ subType: "trial", status: "active", expiresAt: null }] }), { access: true, reason: "trial" });
  assert.deepEqual(decideAccess({ linked: true, ringEmails: ["r@certagent.developer.ring.com"], subs: [] }), { access: true, reason: "reviewer" });
  assert.deepEqual(decideAccess({ linked: true, ringEmails: ["a@example.com"], subs: null }), { access: true, reason: "status_unavailable" });
  cfg.BILLING_ENFORCEMENT = "off";
});

test("end to end: no-plan account has full access before publishing; gated after; reviewer and Ring outage keep access", async () => {
  cfg.BILLING_ENFORCEMENT = "off";
  const nora = new Browser(app.base);
  await link(nora, NOPLAN, "nora.partner@example.com");
  const rev = new Browser(app.base);
  await link(rev, REVIEWER, "ring.reviewer@example.com");
  const dan = new Browser(app.base);
  await link(dan, DOWN, "dan.partner@example.com");

  // Pre-release (default): Subscriptions API says no plan, but every feature works.
  let plan = await nora.api("GET", "/subscription");
  assert.equal(plan.json.enforcement, "off");
  assert.equal(plan.json.access, true);
  assert.equal(plan.json.reason, "prerelease");
  assert.deepEqual(plan.json.subscriptions, []);
  assert.ok(!plan.text.includes("nora@example.com"), "Ring email never sent to the browser");
  assert.equal((await nora.api("GET", "/events")).status, 200);
  assert.equal((await nora.api("GET", "/events/changes")).status, 200);
  assert.equal((await nora.api("POST", "/consent", { agree: true, version: "2026-11-14" })).status, 200);

  // After publishing (BILLING_ENFORCEMENT=on): the no-plan account gets 402 on paid features...
  cfg.BILLING_ENFORCEMENT = "on";
  const nora2 = new Browser(app.base); // fresh user id so the plan cache is not reused
  ring.accounts.push({ ...NOPLAN, accountId: "ava1.ring.account.NOP2", code: "c-nop2", access: "acc-nop2", refresh: "ref-nop2", devices: [{ id: "ava1.ring.device.NOP2", name: "Nora 2" }] });
  await link(nora2, { code: "c-nop2", accountId: "ava1.ring.account.NOP2" }, "nora2.partner@example.com");
  plan = await nora2.api("GET", "/subscription");
  assert.equal(plan.json.access, false);
  assert.equal(plan.json.reason, "none");
  const ev = await nora2.api("GET", "/events");
  assert.equal(ev.status, 402);
  assert.equal(ev.json.error, "subscription_required");
  assert.equal((await nora2.api("POST", "/consent", { agree: true, version: "2026-11-14" })).status, 402);
  // ...but can always export and delete their data.
  assert.equal((await nora2.api("GET", "/export")).status, 200);

  // Ring certification reviewer (Ring email on certagent.developer.ring.com) keeps full access.
  plan = await rev.api("GET", "/subscription");
  assert.equal(plan.json.access, true);
  assert.equal(plan.json.reason, "reviewer");
  assert.equal((await rev.api("GET", "/events")).status, 200);

  // Subscriptions API down: fail open.
  plan = await dan.api("GET", "/subscription");
  assert.equal(plan.json.available, false);
  assert.equal(plan.json.access, true);
  assert.equal((await dan.api("GET", "/events")).status, 200);
  cfg.BILLING_ENFORCEMENT = "off";
});
