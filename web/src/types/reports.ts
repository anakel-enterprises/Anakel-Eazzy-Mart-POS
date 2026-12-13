// Shapes returned by /api/reports/*. Shared between the pages that fetch
// them (Dashboard, Reports) and lib/offlineStats.ts, which overlays locally
// queued-but-unsynced sales on top of them — keeping one definition here
// means the overlay code can't silently drift out of sync with what the
// pages actually render.

export interface DashboardData {
  todaysSalesTotal: number;
  todaysTransactionCount: number;
  weeklySales: { date: string; total: number }[];
  lowStock: { id: string; name: string; sku: string; stockQty: number; lowStockThreshold: number }[];
  recentSales: {
    id: string;
    total: number;
    paymentMethod: string;
    status: string;
    items: { quantity: number }[];
    cashier: { name: string };
    createdAt: string;
  }[];
}

export interface SalesSummary {
  totals: { _sum: { subtotal: number | null; taxTotal: number | null; total: number | null }; _count: number };
  byPaymentMethod: { paymentMethod: string; _sum: { total: number | null }; _count: number }[];
  topProducts: { productId: string; name: string; _sum: { quantity: number | null; lineTotal: number | null } }[];
}

export interface ProfitReport {
  revenue: number;
  cogs: number;
  grossProfit: number;
  byProduct: { productId: string; name: string; quantity: number; revenue: number; cost: number; profit: number }[];
}

export interface InventoryReport {
  productCount: number;
  totalUnits: number;
  retailValue: number;
  costValue: number;
  potentialProfit: number;
  products: { id: string; name: string; sku: string; stockQty: number; price: number; cost: number | null }[];
}

export interface FinanceReport {
  revenue: number;
  expenses: number;
  otherIncome: number;
  netCashFlow: number;
  creditOutstanding: number;
}

export interface CustomersReport {
  totalCustomers: number;
  creditOutstanding: number;
  topCustomers: { customerId: string; name: string; totalSpent: number; orderCount: number }[];
}

export interface SuppliersReport {
  totalOwed: number;
  suppliers: { id: string; name: string; balance: number }[];
}

export interface EmployeeRow {
  cashierId: string;
  name: string;
  totalSales: number;
  transactionCount: number;
}

// A single sale from GET /api/sales?cashierId=... — the detailed drill-down
// behind an employee's row in the Reports "Employees" tab.
export interface SaleHistoryItem {
  id: string;
  // Absent for the offline/unsynced overlay rows, which reuse `id` as a
  // productId stand-in since there's no real SaleItem yet (see the
  // SaleHistoryRow.refunds comment) — RefundModal falls back to `id` for
  // these (see `item.productId ?? item.id`), since it's the same value.
  productId?: string;
  name: string;
  quantity: number;
  unitPrice: string | number;
  lineTotal: string | number;
}

export interface RefundItemRow {
  id: string;
  saleItemId: string;
  quantity: number;
  unitPrice: string | number;
  lineTotal: string | number;
}

// One refund transaction against a sale — a sale can have several, one per
// visit a customer makes to return more of what they bought.
export interface RefundRow {
  id: string;
  method: string;
  total: string | number;
  reason: string | null;
  createdAt: string;
  items: RefundItemRow[];
}

// One payment method's share of a SPLIT sale's total — only ever present
// when paymentMethod is "SPLIT" (see the server's SalePayment model).
export interface SplitPaymentRow {
  id: string;
  method: string;
  amount: string | number;
}

export interface SaleHistoryRow {
  id: string;
  createdAt: string;
  // Always the real moment this sale was actually entered into the system —
  // for an ordinary sale this sits close to createdAt, but for a
  // deliberately backdated one (isBackdated) it's today, while createdAt is
  // whatever earlier date was chosen.
  enteredAt: string;
  isBackdated: boolean;
  total: string | number;
  paymentMethod: string;
  status: string;
  items: SaleHistoryItem[];
  customer: { name: string } | null;
  // The customer's id, distinct from `customer.name` above — needed to
  // queue an offline CREDIT refund against the right person (see
  // queueRefund/overlayCreditSales). Absent/null for a walk-in sale or for
  // the offline overlay rows (same reasoning as `refunds` below).
  customerId?: string | null;
  // Only present from GET /api/customers/:id/sales (the Credit Sales
  // drill-down) — every other SaleHistoryRow source is already scoped to
  // one cashier, so showing who rang it up would be redundant there.
  cashier?: { name: string };
  // Every refund ever processed against this sale. Undefined (not just
  // empty) for a sale still sitting in this device's unsynced-sales overlay
  // — it can't have any refunds yet since the sale itself hasn't reached
  // the server. RefundModal checks this to tell the two cases apart: an
  // unsynced sale is refunded by shrinking what's still queued to sync
  // (refundPendingSale) rather than recording a refund server-side.
  refunds?: RefundRow[];
  // The per-method breakdown for a SPLIT sale (e.g. how much was cash vs.
  // M-Pesa). Only ever meaningful when paymentMethod is "SPLIT" — absent
  // for every other payment method, and for a sale rung up offline before
  // this field existed.
  splitPayments?: SplitPaymentRow[];
  // Set only for an offline-overlay row whose sync has actually been
  // rejected by the server on every retry so far (as opposed to merely
  // still waiting for connectivity) — the reason why, so it can be shown
  // instead of a "COMPLETED" status that implies nothing is wrong.
  syncFailed?: string;
}

export interface ProfitLossReport {
  transactionCount: number;
  netSales: number;
  cogs: number;
  grossProfit: number;
  otherIncome: number;
  expensesByCategory: { category: string; amount: number }[];
  totalExpenses: number;
  netProfit: number;
}

export interface TimeseriesPoint {
  label: string;
  sales: number;
  expenses: number;
  profit: number;
}

export interface PeriodTotals {
  revenue: number;
  expenses: number;
  cogs: number;
  grossProfit: number;
  otherIncome: number;
  netProfit: number;
  grossMarginPct: number;
  netMarginPct: number;
}

export interface AnalyticsReport {
  current: PeriodTotals;
  previous: PeriodTotals | null;
  granularity: "day" | "month";
  trend: TimeseriesPoint[];
  topProducts: { name: string; revenue: number }[];
  topExpenseCategories: { category: string; amount: number }[];
}

// A customer with an outstanding balance, from GET /api/customers/credit —
// the Credit Sales page's list.
export interface CreditCustomer {
  id: string;
  name: string;
  phone: string | null;
  creditLimit: string | number;
  creditBalance: string | number;
  oldestDueDate: string | null;
}
