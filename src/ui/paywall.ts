/**
 * Paid download. Filling in and checking the form stays free; the finished
 * PDF (and CSV) costs $15 for one week's report or $49 a month for every
 * week. Payment happens on Stripe Payment Links, which send the buyer back
 * here with ?paid=<kind>&session=<Checkout Session id>.
 *
 * The unlock is kept in this browser only and is not verified against Stripe:
 * this is a willingness-to-pay test, and the Stripe dashboard is the record
 * of who actually paid. If either link is missing from the build, the paywall
 * is off and downloads stay free.
 */

import { track } from "./analytics";

export const REPORT_LINK = (import.meta.env.VITE_STRIPE_REPORT_LINK as string | undefined) ?? "";
export const MONTHLY_LINK = (import.meta.env.VITE_STRIPE_MONTHLY_LINK as string | undefined) ?? "";
export const paywallOn = Boolean(REPORT_LINK && MONTHLY_LINK);

export const REPORT_PRICE = "$15";
export const MONTHLY_PRICE = "$49";

export type PlanKind = "report" | "monthly";

interface Unlock {
  kind: PlanKind;
  until: number;
}

const KEY = "wh347:unlock";
const DAY = 86_400_000;
/** One report: re-download or fix that week's report for a week. Monthly: a month and a couple of days' grace. */
const LENGTH: Record<PlanKind, number> = { report: 7 * DAY, monthly: 33 * DAY };

/** Kept in memory too, so an unlock still works for this page when storage is blocked. */
let memory: Unlock | null = null;

function read(): Unlock | null {
  if (memory && memory.until > Date.now()) return memory;
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const u = JSON.parse(raw) as Unlock;
    return u.until > Date.now() ? u : null;
  } catch {
    return null;
  }
}

export function isUnlocked(): boolean {
  return !paywallOn || read() !== null;
}

export function unlockedKind(): PlanKind | null {
  return read()?.kind ?? null;
}

/**
 * Reads the return from Stripe, stores the unlock and tidies the address bar.
 * Returns the plan just paid for, or null.
 */
export function captureReturn(): PlanKind | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(location.search);
  const kind = params.get("paid");
  if (kind !== "report" && kind !== "monthly") return null;
  // Stripe swaps {CHECKOUT_SESSION_ID} for a real id starting cs_; anything else was not a Stripe return.
  const session = params.get("session") ?? "";
  params.delete("paid");
  params.delete("session");
  const rest = params.toString();
  history.replaceState(null, "", `${location.pathname}${rest ? `?${rest}` : ""}${location.hash}`);
  if (!session.startsWith("cs_")) return null;
  memory = { kind, until: Date.now() + LENGTH[kind] };
  try {
    localStorage.setItem(KEY, JSON.stringify(memory));
  } catch {
    // Without storage the unlock lasts only for this page.
  }
  track("Paid", { plan: kind });
  return kind;
}

export function checkoutUrl(kind: PlanKind): string {
  return kind === "report" ? REPORT_LINK : MONTHLY_LINK;
}
