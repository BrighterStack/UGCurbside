// Read-only Toast client. Only the worker imports this; the web app never talks to Toast.
import type { ToastOrder } from "./map";

const PAGE_SIZE = 100;

/** Toast wants yyyy-MM-dd'T'HH:mm:ss.SSS+0000, not the "Z" form. */
export const toastTime = (date: Date) => date.toISOString().replace("Z", "+0000");

export class ToastClient {
  private token: { value: string; expiresAt: number } | null = null;
  private delivery = new Map<string, { at: number; guids: Set<string> }>();
  /** Why the dining options could not be read last time, or null if they could. */
  optionsProblem: string | null = null;

  constructor(
    private host: string,
    private clientId: string,
    private clientSecret: string,
  ) {}

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const res = await fetch(`${this.host}/authentication/v1/authentication/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        clientId: this.clientId,
        clientSecret: this.clientSecret,
        userAccessType: "TOAST_MACHINE_CLIENT",
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Toast login failed: HTTP ${res.status}`);
    const body = (await res.json()) as { token?: { accessToken?: string; expiresIn?: number } };
    if (!body.token?.accessToken) throw new Error("Toast login returned no access token");
    this.token = {
      value: body.token.accessToken,
      expiresAt: Date.now() + (body.token.expiresIn ?? 3600) * 1000,
    };
    return this.token.value;
  }

  /** Signs in to Toast, to prove the keys work. Throws with the reason if they do not. */
  async login(): Promise<void> {
    this.token = null;
    await this.accessToken();
  }

  /**
   * The ids of the restaurant's dining options that are delivery or dine-in, kept for an hour. If
   * Toast will not say (the keys may lack the config:read permission), the last known list is used,
   * or none: orders with a delivery state or a table are still left out either way.
   */
  async leftOutOptions(restaurantGuid: string): Promise<Set<string>> {
    const known = this.delivery.get(restaurantGuid);
    if (known && Date.now() - known.at < 60 * 60_000) return known.guids;
    try {
      const res = await fetch(`${this.host}/config/v2/diningOptions`, {
        headers: { Authorization: `Bearer ${await this.accessToken()}`, "Toast-Restaurant-External-ID": restaurantGuid },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const options = (await res.json()) as unknown;
      const guids = new Set(
        (Array.isArray(options) ? options : [])
          .filter((o): o is { guid: string; behavior: string } => typeof o?.guid === "string" && (o?.behavior === "DELIVERY" || o?.behavior === "DINE_IN"))
          .map((o) => o.guid),
      );
      this.delivery.set(restaurantGuid, { at: Date.now(), guids });
      this.optionsProblem = null;
      return guids;
    } catch (err) {
      const why = err instanceof Error ? err.message : "unknown error";
      if (!this.optionsProblem) console.error("could not read the dining options:", why);
      this.optionsProblem = /HTTP 40[13]/.test(why)
        ? "The Toast keys are not allowed to read dining options (they need the config:read permission), so dine-in orders are recognised only when they are on a table"
        : `Dining options could not be read (${why})`;
      // Ask again in 5 minutes rather than on every pass.
      const guids = known?.guids ?? new Set<string>();
      this.delivery.set(restaurantGuid, { at: Date.now() - 55 * 60_000, guids });
      return guids;
    }
  }

  private async ordersPage(restaurantGuid: string, params: Record<string, string>, page: number): Promise<ToastOrder[]> {
      const query = new URLSearchParams({ ...params, pageSize: String(PAGE_SIZE), page: String(page) });
      const res = await fetch(`${this.host}/orders/v2/ordersBulk?${query}`, {
        headers: {
          Authorization: `Bearer ${await this.accessToken()}`,
          "Toast-Restaurant-External-ID": restaurantGuid,
        },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 401) this.token = null;
      if (res.status === 429) throw new Error(`Toast rate limit hit; retry after ${res.headers.get("retry-after") ?? "?"}s`);
      if (!res.ok) throw new Error(`Toast ordersBulk failed: HTTP ${res.status}`);
      const batch = (await res.json()) as unknown;
      return Array.isArray(batch) ? (batch as ToastOrder[]) : [];
  }

  private async ordersBulk(restaurantGuid: string, params: Record<string, string>): Promise<ToastOrder[]> {
    const byGuid = new Map<string, ToastOrder>();
    const keep = (batch: ToastOrder[]) => batch.forEach((o) => o && typeof o.guid === "string" && byGuid.set(o.guid, o));
    for (let page = 1; page <= 50; page++) {
      const batch = await this.ordersPage(restaurantGuid, params, page);
      keep(batch);
      if (batch.length < PAGE_SIZE) break;
    }
    // Toast's docs do not say whether pages start at 0 or 1. Asking for page 0 as well costs one
    // request and makes both readings give the full list: if pages start at 1 it adds nothing new.
    try {
      keep(await this.ordersPage(restaurantGuid, params, 0));
    } catch (err) {
      if (err instanceof Error && /HTTP 401|rate limit/.test(err.message)) throw err;
    }
    return [...byGuid.values()];
  }

  /** Every order of one business date (yyyymmdd). */
  ordersForBusinessDate(restaurantGuid: string, businessDate: number): Promise<ToastOrder[]> {
    return this.ordersBulk(restaurantGuid, { businessDate: String(businessDate) });
  }

  /** Orders modified in a time window of at most one hour. */
  ordersModifiedBetween(restaurantGuid: string, start: Date, end: Date): Promise<ToastOrder[]> {
    return this.ordersBulk(restaurantGuid, { startDate: toastTime(start), endDate: toastTime(end) });
  }
}
