import { useEffect, useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { ApiError } from "../lib/api";
import { getCached } from "../lib/cachedFetch";
import { localDb } from "../db/localDb";
import { undoLastSale } from "../lib/sync";
import { useAuth } from "../context/AuthContext";
import { PAYMENT_METHODS, PAYMENT_METHOD_LABELS, type PaymentMethod } from "../lib/paymentMethods";
import type { SaleHistoryRow } from "../types/reports";
import { Card } from "./ui";
import { RefundModal } from "./RefundModal";

const currencyFmt = new Intl.NumberFormat("en-KE", { style: "currency", currency: "KES" });

// Calendar-day key in the viewer's local timezone (not UTC), so a sale made
// at 11pm and one made just after midnight land in different day groups
// exactly when a human would expect, not when UTC happens to roll over.
function dayKeyFor(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// Renders a "YYYY-MM-DD" day key as a full local date label — used for the
// empty state when a date picked on the calendar has no sales. Parsed as
// y/m/d components (not `new Date(dayKey)`) so it's built from the same
// local-calendar-day meaning as dayKeyFor, not reinterpreted as UTC midnight.
function formatDayKey(dayKey: string): string {
  const [year, month, day] = dayKey.split("-").map(Number);
  return new Date(year, month - 1, day).toLocaleDateString("en-KE", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

interface SalesHistoryPanelProps {
  cashierId: string;
  employeeName: string;
  // Shown under the "Sales history" heading — defaults to a line that makes
  // sense for the Reports "Employees" drill-down; pass something else (or
  // omit) for the self-service "My Sales" context.
  description?: string;
  // Present only for the Reports drill-down, which can be collapsed back
  // into the employee list. The self-service page has nothing to collapse
  // into, so it omits this and no ✕ renders.
  onClose?: () => void;
}

// A single employee's complete sale-by-sale history: a payment-method
// filter, a calendar date picker (jumping straight to any day instead of
// scrolling a mixed list), and a tap-to-expand line-item + customer
// breakdown per sale. Shared between the Reports "Employees" tab (any
// employee an admin/manager selects) and the self-service "My Sales" page
// (every employee's own history, permission-free — see GET /api/sales'
// server-side scoping for the authorization half of that).
export function SalesHistoryPanel({ cashierId, employeeName, description, onClose }: SalesHistoryPanelProps) {
  const { user } = useAuth();
  const isAdmin = user?.role === "ADMIN";
  // Only meaningful when viewing your own history (My Sales) — a sale
  // still sitting in this device's local queue is only known to belong to
  // whoever is currently logged in (see PendingSale.authToken); it would be
  // wrong to attribute it to some other employee an admin is looking up in
  // the Reports drill-down.
  const isOwnHistory = cashierId === user?.id;
  const canRefund = user?.role === "ADMIN" || !!user?.permissions?.MAKE_SALES;
  const [sales, setSales] = useState<SaleHistoryRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [cachedAt, setCachedAt] = useState<string | null>(null);
  const [paymentFilter, setPaymentFilter] = useState<PaymentMethod | "">("");
  // Which row is expanded to show its line items + customer — at most one
  // at a time, collapsed by default so the table stays scannable.
  const [expandedSaleId, setExpandedSaleId] = useState<string | null>(null);
  // Which sale the refund modal is open for — separate from expandedSaleId
  // so opening it doesn't collapse the row underneath.
  const [refundingSale, setRefundingSale] = useState<SaleHistoryRow | null>(null);
  // Bumped after a refund completes to force the fetch effect below to
  // re-run and pick up the sale's new (lower) total and refund history.
  const [refreshTick, setRefreshTick] = useState(0);
  // Which permanently-failed unsynced sale is mid-delete — admin-only (see
  // handleDeleteFailedSale), since there's no refund path for a sale that
  // never reached the server in the first place.
  const [deletingFailedId, setDeletingFailedId] = useState<string | null>(null);

  // Only reset the expanded row when actually switching employee/filter —
  // not on a post-refund refreshTick bump, which should leave whatever the
  // cashier was looking at open so they can see the updated remaining
  // refundable quantity right away.
  useEffect(() => {
    setExpandedSaleId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cashierId, paymentFilter]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const params = new URLSearchParams({ cashierId });
    if (paymentFilter) params.set("paymentMethod", paymentFilter);
    const path = `/api/sales?${params.toString()}`;
    // getCached tries the network first and falls back to this device's
    // last successful fetch of this exact query when offline — the same
    // pattern Dashboard/Reports use — so a previously-viewed history is
    // still there with no connection.
    getCached<SaleHistoryRow[]>(path)
      .then((res) => {
        if (cancelled) return;
        setSales(res.data);
        setStale(res.stale);
        setCachedAt(res.cachedAt);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : "Couldn't load sales history");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cashierId, paymentFilter, refreshTick]);

  // Sales rung up on this device that the server doesn't know about yet —
  // without this, a sale made while offline wouldn't show up in "My Sales"
  // at all until it syncs, which defeats the point of checking your own
  // history *while* offline.
  const unsyncedSales = useLiveQuery(
    () => localDb.pendingSales.where("syncStatus").anyOf("pending", "error").toArray(),
    [],
    []
  );

  // Refunds queued on this device that haven't confirmed synced yet — so a
  // refund just processed shows up in the "already refunded" total right
  // away instead of only once its own background sync lands.
  const unsyncedRefunds = useLiveQuery(
    () => localDb.pendingRefunds.where("syncStatus").anyOf("pending", "error").toArray(),
    [],
    []
  );
  const pendingRefundTotalBySale = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of unsyncedRefunds) {
      map.set(r.saleId, (map.get(r.saleId) ?? 0) + r.total);
    }
    return map;
  }, [unsyncedRefunds]);

  const mergedSales = useMemo(() => {
    if (!isOwnHistory || unsyncedSales.length === 0) return sales;
    const overlay: SaleHistoryRow[] = unsyncedSales
      // A shared device can have another employee's sale still sitting
      // unsynced in this same local queue — without this, viewing your own
      // "My Sales" would merge in whatever *anyone else* rang up on this
      // device before it synced, as if it were yours. A legacy row queued
      // before cashierId existed has no way to verify authorship, so it
      // still falls back to showing up here (the old behavior).
      .filter((s) => (s.cashierId ? s.cashierId === user?.id : true))
      .filter((s) => !paymentFilter || s.paymentMethod === paymentFilter)
      .map((s) => ({
        id: s.clientId,
        createdAt: s.createdAt,
        // The server hasn't assigned a real enteredAt yet — "now" is the
        // best local estimate until this sale actually syncs (same
        // estimate-until-sync caveat as its total/items below).
        enteredAt: new Date().toISOString(),
        isBackdated: !!s.backdated,
        total: s.items.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0),
        paymentMethod: s.paymentMethod,
        status: "COMPLETED",
        items: s.items.map((i) => ({
          id: i.productId,
          name: i.name,
          quantity: i.quantity,
          unitPrice: i.unitPrice,
          lineTotal: i.unitPrice * i.quantity,
        })),
        customer: s.customerName ? { name: s.customerName } : null,
        splitPayments: s.splitPayments?.map((p, i) => ({ id: `${s.clientId}-split-${i}`, method: p.method, amount: p.amount })),
        syncFailed: s.syncStatus === "error" ? s.syncError || "Rejected by the server" : undefined,
      }));
    return [...overlay, ...sales].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }, [sales, unsyncedSales, isOwnHistory, paymentFilter, user?.id]);

  // A fetch failure (typically: genuinely offline, and this device has never
  // fetched — so never cached — this exact query before) shouldn't hide the
  // sales sitting right there in this device's own local queue. Only treat
  // it as a hard error when there's truly nothing local to fall back to.
  const showData = !error || mergedSales.length > 0;

  // Groups the (already newest-first) sales history into per-day sections —
  // a long-tenured employee's "complete history" can span months, so a
  // calendar picker below jumps straight to a day instead of scrolling
  // through every day at once.
  const salesByDay = useMemo(() => {
    const todayKey = dayKeyFor(new Date());
    const yesterdayKey = dayKeyFor(new Date(Date.now() - 86_400_000));
    const groups = new Map<string, SaleHistoryRow[]>();
    for (const s of mergedSales) {
      const key = dayKeyFor(new Date(s.createdAt));
      (groups.get(key) ?? groups.set(key, []).get(key)!).push(s);
    }
    return Array.from(groups.entries()).map(([dayKey, daySales]) => ({
      dayKey,
      dayLabel:
        dayKey === todayKey
          ? "Today"
          : dayKey === yesterdayKey
            ? "Yesterday"
            : new Date(daySales[0].createdAt).toLocaleDateString("en-KE", {
                weekday: "long",
                day: "numeric",
                month: "long",
                year: "numeric",
              }),
      sales: daySales,
    }));
  }, [mergedSales]);

  // Which day's sales are on screen. Snaps to the most recent day whenever
  // the underlying sales change (a different employee, or the payment
  // filter changes what's in range).
  const [selectedDayKey, setSelectedDayKey] = useState<string | null>(null);
  useEffect(() => {
    setSelectedDayKey(salesByDay[0]?.dayKey ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mergedSales]);
  const activeDay = salesByDay.find((g) => g.dayKey === selectedDayKey) ?? null;

  // Admin-only: how the selected day's total breaks down by payment method
  // — scoped to whichever day the date picker above has on screen (plus
  // whatever payment filter is applied), not the employee's entire history.
  // Not shown to the employee viewing their own history via "My Sales".
  const paymentTotals = useMemo(() => {
    if (!isAdmin || !activeDay) return [];
    const totals = new Map<string, { total: number; count: number }>();
    for (const s of activeDay.sales) {
      const entry = totals.get(s.paymentMethod) ?? { total: 0, count: 0 };
      entry.total += Number(s.total);
      entry.count += 1;
      totals.set(s.paymentMethod, entry);
    }
    return Array.from(totals.entries())
      .map(([method, v]) => ({ method, ...v }))
      .sort((a, b) => b.total - a.total);
  }, [activeDay, isAdmin]);

  // A permanently-failed sale (see the syncFailed banner below) will never
  // reach the server on its own — there's no void/refund endpoint to call
  // since the server has never heard of it. undoLastSale already handles
  // exactly this case for a still-local sale: it restores the stock and
  // drops the local queue row, with nothing to contact server-side. Admin
  // only, since this is a data-correction tool, not an everyday cashier action.
  async function handleDeleteFailedSale(clientId: string) {
    if (
      !window.confirm(
        "Delete this sale? It never reached the server, so this just cancels it on this device and restores the stock. You can ring it up again from Checkout once the underlying sync problem is fixed."
      )
    ) {
      return;
    }
    setDeletingFailedId(clientId);
    const result = await undoLastSale(clientId);
    setDeletingFailedId(null);
    if (!result.ok) {
      alert(result.message ?? "Couldn't delete this sale — try again.");
    }
  }

  return (
    <>
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="font-display text-[15px] font-bold text-brand-ink">Sales history</div>
          <div className="text-xs text-brand-inkMuted">
            {description ?? `${employeeName} · complete history, not limited to any period filter`}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {salesByDay.length > 0 && (
            <input
              type="date"
              value={selectedDayKey ?? ""}
              min={salesByDay[salesByDay.length - 1]?.dayKey}
              max={salesByDay[0]?.dayKey}
              onChange={(e) => setSelectedDayKey(e.target.value || null)}
              aria-label="Pick a date"
              className="rounded-lg border border-brand-border px-3 py-2 text-sm"
            />
          )}
          <select
            value={paymentFilter}
            onChange={(e) => setPaymentFilter(e.target.value as PaymentMethod | "")}
            className="rounded-lg border border-brand-border px-3 py-2 text-sm"
          >
            <option value="">All payment methods</option>
            {PAYMENT_METHODS.map((m) => (
              <option key={m} value={m}>
                {PAYMENT_METHOD_LABELS[m]}
              </option>
            ))}
          </select>
          {onClose && (
            <button onClick={onClose} aria-label="Close sales history" className="text-sm text-brand-inkMuted hover:text-brand-ink">
              ✕
            </button>
          )}
        </div>
      </div>

      {!error && stale && (
        <div className="rounded-lg bg-brand-warnBg px-3 py-2 text-sm font-medium text-brand-warn">
          Offline — showing sales from {cachedAt ? new Date(cachedAt).toLocaleString("en-KE") : "the last time this device was online"}
          {isOwnHistory ? ", plus anything you've sold on this device since" : ""}. Will update automatically once you're back online.
        </div>
      )}

      {/* A fetch failure with nothing at all cached yet (e.g. this device has
          never opened its own sales history while online before going
          offline) would otherwise hide even the sales sitting right there in
          this device's local queue — showData falls back to those instead of
          blanking the whole panel whenever there's at least something local
          to show. */}
      {error && mergedSales.length > 0 && (
        <div className="rounded-lg bg-brand-warnBg px-3 py-2 text-sm font-medium text-brand-warn">
          Offline, and this device has no saved copy of your sales history yet — showing only what you've sold on this
          device since. Will update automatically once you're back online.
        </div>
      )}

      {isAdmin && !loading && showData && paymentTotals.length > 0 && (
        <div className="flex flex-col gap-2 border-b border-brand-border pb-3">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-brand-inkMuted">
            Payment totals — {activeDay?.dayLabel}
          </div>
          <div className="flex flex-wrap gap-2">
            {paymentTotals.map((t) => (
              <div key={t.method} className="rounded-lg bg-brand-bg px-3 py-2">
                <div className="text-[10.5px] font-semibold uppercase tracking-wide text-brand-inkMuted">
                  {PAYMENT_METHOD_LABELS[t.method as PaymentMethod] ?? t.method}
                </div>
                <div className="text-sm font-bold text-brand-ink">{currencyFmt.format(t.total)}</div>
                <div className="text-[11px] text-brand-inkMuted">
                  {t.count} sale{t.count === 1 ? "" : "s"}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {error && mergedSales.length === 0 && <div className="text-sm font-medium text-brand-warn">{error}</div>}
      {showData && loading && <div className="text-sm text-brand-inkMuted">Loading…</div>}
      {showData && !loading && activeDay && (
        <div className="overflow-x-auto">
          <div className="min-w-[600px]">
            <div className="mb-1.5 flex items-baseline gap-2 rounded-md bg-brand-bg px-2 py-1.5">
              <span className="text-[12.5px] font-bold text-brand-ink">{activeDay.dayLabel}</span>
              <span className="text-[11px] text-brand-inkMuted">
                {activeDay.sales.length} sale{activeDay.sales.length === 1 ? "" : "s"}
                {/* Day aggregate is only meaningful as a cash-management figure
                    for whoever's allowed to see the whole store's take — an
                    employee viewing their own "My Sales" doesn't need (or, per
                    store policy, get to see) how much they personally rang up
                    in aggregate, just the per-sale amounts below. An admin
                    looking at their own history, or anyone drilling into
                    another employee's history from Reports, still sees it. */}
                {(isAdmin || !isOwnHistory) && (
                  <> · {currencyFmt.format(activeDay.sales.reduce((sum, s) => sum + Number(s.total), 0))}</>
                )}
              </span>
            </div>
            <div className="grid grid-cols-[0.7fr_0.7fr_0.9fr_1.1fr_0.9fr] gap-2 border-b border-brand-border pb-2 text-[11.5px] font-semibold text-brand-inkMuted">
              <span>TIME</span>
              <span>ITEMS</span>
              <span>TOTAL</span>
              <span>PAYMENT</span>
              <span>STATUS</span>
            </div>
            {activeDay.sales.map((s) => {
              const createdAt = new Date(s.createdAt);
              const expanded = expandedSaleId === s.id;
              // s.total already nets out every refund the server has
              // actually applied (see the Refund model comment) — a refund
              // still sitting in this device's local queue hasn't reached
              // the server yet, so it's subtracted here separately to show
              // the true current total without waiting for that sync.
              const syncedRefundedTotal = (s.refunds ?? []).reduce((sum, r) => sum + Number(r.total), 0);
              const pendingRefundedTotal = pendingRefundTotalBySale.get(s.id) ?? 0;
              const netTotal = Number(s.total) - pendingRefundedTotal;
              const refundedTotal = syncedRefundedTotal + pendingRefundedTotal;
              const originalTotal = Number(s.total) + syncedRefundedTotal;
              // Refunding only makes sense for a still-COMPLETED sale (a
              // VOIDED one never happened as far as revenue is concerned,
              // and a fully REFUNDED one has nothing left to give back).
              // Works for an unsynced overlay row too (`s.refunds ===
              // undefined`) — RefundModal shrinks what's still queued to
              // sync instead of recording a refund against a sale the
              // server hasn't seen yet (see refundPendingSale).
              const canOfferRefund = canRefund && s.status === "COMPLETED";
              return (
                <div key={s.id} className="border-b border-brand-border/60">
                  <button
                    onClick={() => setExpandedSaleId(expanded ? null : s.id)}
                    aria-expanded={expanded}
                    className={`grid w-full grid-cols-[0.7fr_0.7fr_0.9fr_1.1fr_0.9fr] items-center gap-2 py-2.5 text-left text-sm hover:bg-brand-bg ${
                      expanded ? "bg-brand-bg" : ""
                    }`}
                  >
                    <span className="text-brand-inkMuted">
                      {createdAt.toLocaleTimeString("en-KE", { hour: "numeric", minute: "2-digit" })}
                      {s.isBackdated && (
                        <span className="ml-1 rounded-full bg-brand-warnBg px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-brand-warn">
                          Backdated
                        </span>
                      )}
                    </span>
                    <span>{s.items.reduce((n, i) => n + i.quantity, 0)}</span>
                    <span className="font-semibold text-brand-ink">{currencyFmt.format(netTotal)}</span>
                    <span className="text-brand-inkMuted">{PAYMENT_METHOD_LABELS[s.paymentMethod as PaymentMethod] ?? s.paymentMethod}</span>
                    {s.syncFailed ? (
                      <span
                        title={`Sync failed, and will keep failing until this is fixed: ${s.syncFailed}`}
                        className="w-fit rounded-full bg-brand-warnBg px-2.5 py-1 text-[11.5px] font-bold text-brand-warn"
                      >
                        SYNC FAILED
                      </span>
                    ) : (
                      <span className="w-fit rounded-full bg-brand-accent/20 px-2.5 py-1 text-[11.5px] font-bold text-brand-accentText">
                        {s.status}
                      </span>
                    )}
                  </button>
                  {expanded && (
                    <div className="mb-2 rounded-lg bg-brand-bg px-3 py-3 text-sm">
                      {s.syncFailed && (
                        <div className="mb-2 flex flex-col gap-2 rounded-lg bg-brand-warnBg px-3 py-2 text-xs font-medium text-brand-warn">
                          <div>
                            This sale hasn't reached the server yet — every sync attempt so far has been rejected with: "{s.syncFailed}". It's
                            only visible on this device, and won't count toward any report elsewhere, until that's fixed.
                          </div>
                          {isAdmin && (
                            <button
                              onClick={() => void handleDeleteFailedSale(s.id)}
                              disabled={deletingFailedId === s.id}
                              className="w-fit rounded-md bg-white px-2 py-1 font-semibold text-brand-warn hover:bg-brand-warnBg disabled:opacity-60"
                            >
                              {deletingFailedId === s.id ? "Deleting…" : "Delete this sale (restores stock, ring it up again in Checkout)"}
                            </button>
                          )}
                        </div>
                      )}
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <div className="text-xs font-semibold text-brand-inkMuted">
                          Sold to <span className="text-brand-ink">{s.customer?.name ?? "Walk-in customer (no name recorded)"}</span>
                        </div>
                        {canOfferRefund && (
                          <button
                            onClick={() => setRefundingSale(s)}
                            className="w-fit rounded-md px-2 py-1 text-xs font-semibold text-brand-warn hover:bg-brand-warnBg"
                          >
                            Refund
                          </button>
                        )}
                      </div>
                      {s.paymentMethod === "SPLIT" && s.splitPayments && s.splitPayments.length > 0 && (
                        <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs font-semibold text-brand-inkMuted">
                          {s.splitPayments.map((p) => (
                            <span key={p.id}>
                              {PAYMENT_METHOD_LABELS[p.method as PaymentMethod] ?? p.method}:{" "}
                              <span className="text-brand-ink">{currencyFmt.format(Number(p.amount))}</span>
                            </span>
                          ))}
                        </div>
                      )}
                      {s.isBackdated && (
                        <div className="mb-2 text-xs font-semibold text-brand-warn">
                          Dated to {createdAt.toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })} — actually entered{" "}
                          {new Date(s.enteredAt).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })}
                        </div>
                      )}
                      {refundedTotal > 0 && (
                        <div className="mb-2 text-xs font-semibold text-brand-warn">
                          {currencyFmt.format(refundedTotal)} refunded
                          {pendingRefundedTotal > 0 ? " (still syncing)" : ""} — original sale was{" "}
                          {currencyFmt.format(originalTotal)}
                        </div>
                      )}
                      <div className="grid grid-cols-[2fr_0.6fr_0.9fr_0.9fr] gap-2 border-b border-brand-border/60 pb-1.5 text-[11px] font-semibold text-brand-inkMuted">
                        <span>ITEM</span>
                        <span>QTY</span>
                        <span>UNIT PRICE</span>
                        <span>LINE TOTAL</span>
                      </div>
                      {s.items.map((item) => (
                        <div key={item.id} className="grid grid-cols-[2fr_0.6fr_0.9fr_0.9fr] gap-2 border-b border-brand-border/40 py-1.5 text-[13px]">
                          <span className="text-brand-ink">{item.name}</span>
                          <span className="text-brand-inkMuted">{item.quantity}</span>
                          <span className="text-brand-inkMuted">{currencyFmt.format(Number(item.unitPrice))}</span>
                          <span className="font-semibold text-brand-ink">{currencyFmt.format(Number(item.lineTotal))}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
      {showData && !loading && !activeDay && (
        <div className="py-6 text-sm text-brand-inkMuted">
          {mergedSales.length === 0
            ? `No sales${paymentFilter ? ` paid by ${PAYMENT_METHOD_LABELS[paymentFilter]}` : ""} yet.`
            : `No sales${paymentFilter ? ` paid by ${PAYMENT_METHOD_LABELS[paymentFilter]}` : ""} on ${
                selectedDayKey ? formatDayKey(selectedDayKey) : "this date"
              }.`}
        </div>
      )}
      {showData && !loading && activeDay && (
        <div className="text-xs text-brand-inkMuted">Tap a sale to see the items sold and which customer it went to.</div>
      )}
    </Card>
    {refundingSale && (
      <RefundModal
        sale={refundingSale}
        onClose={() => setRefundingSale(null)}
        onRefunded={() => setRefreshTick((t) => t + 1)}
      />
    )}
    </>
  );
}
