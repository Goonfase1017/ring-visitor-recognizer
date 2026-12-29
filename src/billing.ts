/**
 * Plan entitlement (who gets the paid features).
 *
 * Ring sells Visitor Recognizer (US$5/month per location) through the Ring Billing System. Before the
 * app is published, nobody can buy it: Ring's Subscriptions API returns no active subscription for
 * staging users and for Ring's certification reviewers (Ring docs: billing.html#testing-subscriptions,
 * developer-faq Q7). Ring QA asks paid apps to give reviewers the full app with the subscription gate
 * bypassed, while still showing the no-plan state clearly.
 *
 * Rules, in order:
 *  1. BILLING_ENFORCEMENT=off (the default until the app is published): every linked customer has
 *     full access. The dashboard says so and still shows the price and how billing will work.
 *  2. Ring certification reviewers always have full access: a linked Ring account whose email is on a
 *     reviewer domain (default developer.ring.com and any subdomain, e.g. certagent.developer.ring.com)
 *     or listed in REVIEWER_EMAILS.
 *  3. An active paid subscription or active trial from Ring's Subscriptions API.
 *  4. If Ring's Subscriptions API cannot be reached, access stays on (fail open), so a Ring outage
 *     never cuts off a paying customer (Program Requirements 2.16).
 *  5. Otherwise: no access to the paid features; the dashboard tells the customer to subscribe in the
 *     Ring Appstore.
 * To start charging at publish: set BILLING_ENFORCEMENT=on in the Render environment and redeploy.
 */
import { CONFIG } from "./config";

export type AccessReason = "prerelease" | "reviewer" | "paid" | "trial" | "status_unavailable" | "ended" | "none" | "not_linked";

export interface PlanSub { subType: string; status: string; expiresAt: string | null }

export function enforcementOn(): boolean {
  return CONFIG.BILLING_ENFORCEMENT === "on";
}

/** True when the email belongs to a Ring certification reviewer (reviewer domain or explicit list). */
export function isReviewerEmail(email: string | undefined | null): boolean {
  const e = (email ?? "").trim().toLowerCase();
  const at = e.lastIndexOf("@");
  if (at < 1) return false;
  if (CONFIG.REVIEWER_EMAILS.includes(e)) return true;
  const domain = e.slice(at + 1);
  return CONFIG.REVIEWER_EMAIL_DOMAINS.some((d) => domain === d || domain.endsWith("." + d));
}

/**
 * Decides access for one customer. `subs` is null when Ring's Subscriptions API could not be read.
 * `ringEmails` are the emails of the customer's active Ring links.
 */
export function decideAccess(input: { linked: boolean; ringEmails: string[]; subs: PlanSub[] | null }): { access: boolean; reason: AccessReason } {
  if (!input.linked) return { access: !enforcementOn(), reason: "not_linked" };
  if (!enforcementOn()) return { access: true, reason: "prerelease" };
  if (input.ringEmails.some(isReviewerEmail)) return { access: true, reason: "reviewer" };
  if (input.subs === null) return { access: true, reason: "status_unavailable" };
  const active = input.subs.filter((s) => s.status === "active");
  if (active.some((s) => s.subType === "paid")) return { access: true, reason: "paid" };
  if (active.some((s) => s.subType === "trial")) return { access: true, reason: "trial" };
  return { access: false, reason: input.subs.length ? "ended" : "none" };
}
