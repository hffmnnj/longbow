import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";
import {
  DEFAULT_SETTINGS,
  SettingsSchema,
  type JournalEntry,
  type OrderRecord,
  type Report,
  type ReportKind,
} from "@rh/shared";
import type { Clock, ManagedBuyCancelClaim, ManagedEquityClaim, OptionApprovalReceipt, Store } from "../ports.ts";
import { summarizeReport } from "../reports/ids.ts";

/**
 * App state in one SQLite file, synchronous via node:sqlite with WAL.
 * JSON columns hold the shared zod-validated shapes; ids are randomUUIDs.
 */
export interface OwnerMessage {
  id: string;
  at: number;
  text: string;
}

export interface OwnerMessageStore {
  addOwnerMessage(message: Omit<OwnerMessage, "id">): OwnerMessage;
  ownerMessagesSince(since: number): OwnerMessage[];
}

export function openStore(path: string, _clock: Clock, { reuseReplayReads = false } = {}): Store & OwnerMessageStore {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS journal (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      cycle_id TEXT,
      action TEXT NOT NULL,
      symbol TEXT,
      summary TEXT NOT NULL,
      rationale TEXT NOT NULL,
      confidence REAL,
      evidence TEXT NOT NULL,
      order_id TEXT,
      regime TEXT
    );
    CREATE INDEX IF NOT EXISTS journal_at ON journal (at DESC);
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS orders_created ON orders (created_at DESC);
    CREATE TABLE IF NOT EXISTS option_approval_receipts (
      order_id TEXT PRIMARY KEY REFERENCES orders(id),
      account_pin TEXT NOT NULL,
      approval_id TEXT NOT NULL,
      UNIQUE (account_pin, approval_id)
    );
    CREATE TABLE IF NOT EXISTS after_hours_equity_pins (
      order_id TEXT PRIMARY KEY REFERENCES orders(id),
      account_pin TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS managed_equity_claims (
      order_id TEXT PRIMARY KEY REFERENCES orders(id),
      ref_id TEXT NOT NULL UNIQUE,
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS managed_buy_cancel_attempts (
      confirmation_id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('prepared', 'requested', 'unconfirmed', 'not_sent')),
      body TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS managed_buy_cancel_one_send
      ON managed_buy_cancel_attempts(order_id) WHERE state <> 'not_sent';
    CREATE TABLE IF NOT EXISTS owner_messages (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS owner_messages_at ON owner_messages (at DESC);
    CREATE TABLE IF NOT EXISTS equity_marks (
      et_date TEXT PRIMARY KEY,
      day_start REAL NOT NULL,
      day_high REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      at INTEGER NOT NULL,
      body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS reports_at ON reports (at DESC);
  `);
  // Additive migration: the latest observed equity of the day, so charts plot a close rather than the high.
  const markColumns = db.prepare("PRAGMA table_info(equity_marks)").all() as { name: string }[];
  if (!markColumns.some((column) => column.name === "day_last")) db.exec("ALTER TABLE equity_marks ADD COLUMN day_last REAL");

  // The replay watcher issues these reads every simulated minute. Reuse the
  // statements, not the results, so status and settings changes stay visible.
  const selectSettings = "SELECT value FROM kv WHERE key = 'settings'";
  const selectOrder = "SELECT body FROM orders WHERE id = ?";
  const selectOrdersSince = "SELECT body FROM orders WHERE created_at >= ? ORDER BY created_at ASC";
  const replayReads = reuseReplayReads ? {
    settings: db.prepare(selectSettings),
    order: db.prepare(selectOrder),
    ordersSince: db.prepare(selectOrdersSince),
  } : undefined;

  const getSettings = (): ReturnType<Store["getSettings"]> => {
    const row = (replayReads?.settings ?? db.prepare(selectSettings)).get() as
      | { value: string }
      | undefined;
    if (row === undefined) {
      db.prepare("INSERT INTO kv (key, value) VALUES ('settings', ?)").run(JSON.stringify(DEFAULT_SETTINGS));
      return structuredClone(DEFAULT_SETTINGS);
    }
    const parsed: unknown = JSON.parse(row.value);
    // Merge new default fields over the stored row so upgrades add keys cheaply.
    const stored = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
    const storedRisk = typeof stored["risk"] === "object" && stored["risk"] !== null ? (stored["risk"] as Record<string, unknown>) : {};
    const storedSystemOne =
      typeof stored["systemOne"] === "object" && stored["systemOne"] !== null ? (stored["systemOne"] as Record<string, unknown>) : {};
    const storedCrypto = typeof stored["crypto"] === "object" && stored["crypto"] !== null ? (stored["crypto"] as Record<string, unknown>) : {};
    const merged = {
      ...structuredClone(DEFAULT_SETTINGS),
      ...stored,
      risk: { ...structuredClone(DEFAULT_SETTINGS.risk), ...storedRisk },
      systemOne: { ...structuredClone(DEFAULT_SETTINGS.systemOne), ...storedSystemOne },
      crypto: { ...structuredClone(DEFAULT_SETTINGS.crypto), ...storedCrypto },
    };
    return SettingsSchema.parse(merged);
  };

  const patchSettings: Store["patchSettings"] = (patch) => {
    const current = getSettings();
    const next = SettingsSchema.parse({
      ...current,
      ...patch,
      risk: { ...current.risk, ...(patch.risk ?? {}) },
      systemOne: { ...current.systemOne, ...(patch.systemOne ?? {}) },
      crypto: { ...current.crypto, ...(patch.crypto ?? {}) },
    });
    db.prepare("INSERT INTO kv (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
      JSON.stringify(next),
    );
    return next;
  };

  const rowToJournal = (row: Record<string, unknown>): JournalEntry => ({
    id: row["id"] as string,
    at: row["at"] as number,
    ...(row["cycle_id"] != null ? { cycleId: row["cycle_id"] as string } : {}),
    action: row["action"] as JournalEntry["action"],
    ...(row["symbol"] != null ? { symbol: row["symbol"] as string } : {}),
    summary: row["summary"] as string,
    rationale: row["rationale"] as string,
    ...(row["confidence"] != null ? { confidence: row["confidence"] as number } : {}),
    evidence: JSON.parse(row["evidence"] as string) as string[],
    ...(row["order_id"] != null ? { orderId: row["order_id"] as string } : {}),
    ...(row["regime"] != null ? { regime: row["regime"] as string } : {}),
  });

  function transaction<T>(work: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = work();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  return {
    getSettings,
    patchSettings,

    addOwnerMessage(message) {
      const full: OwnerMessage = { ...message, id: randomUUID() };
      db.prepare("INSERT INTO owner_messages (id, at, text) VALUES (?, ?, ?)")
        .run(full.id, full.at, full.text);
      return full;
    },

    ownerMessagesSince(since) {
      const rows = db.prepare("SELECT id, at, text FROM owner_messages WHERE at >= ? ORDER BY at DESC")
        .all(since) as unknown as OwnerMessage[];
      return rows.map(({ id, at, text }) => ({ id, at, text }));
    },

    addJournal(entry) {
      const full: JournalEntry = { ...entry, id: randomUUID() };
      db.prepare(
        `INSERT INTO journal (id, at, cycle_id, action, symbol, summary, rationale, confidence, evidence, order_id, regime)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        full.id,
        full.at,
        full.cycleId ?? null,
        full.action,
        full.symbol ?? null,
        full.summary,
        full.rationale,
        full.confidence ?? null,
        JSON.stringify(full.evidence),
        full.orderId ?? null,
        full.regime ?? null,
      );
      return full;
    },

    listJournal(limit: number): JournalEntry[] {
      const rows = db
        .prepare("SELECT * FROM journal ORDER BY at DESC LIMIT ?")
        .all(Math.max(0, Math.floor(limit))) as Record<string, unknown>[];
      return rows.map(rowToJournal);
    },

    addOrder(order) {
      const full: OrderRecord = { ...order, id: randomUUID() };
      db.prepare("INSERT INTO orders (id, created_at, body) VALUES (?, ?, ?)").run(
        full.id,
        full.createdAt,
        JSON.stringify(full),
      );
      return full;
    },

    updateOrder(id, patch) {
      const current = this.getOrder(id);
      if (current === undefined) throw new Error(`Order not found: ${id}`);
      const next: OrderRecord = { ...current, ...patch, id: current.id, createdAt: current.createdAt };
      db.prepare("UPDATE orders SET body = ? WHERE id = ?").run(JSON.stringify(next), id);
      return next;
    },

    getOrder(id: string): OrderRecord | undefined {
      const row = (replayReads?.order ?? db.prepare(selectOrder)).get(id) as
        | { body: string }
        | undefined;
      return row === undefined ? undefined : (JSON.parse(row.body) as OrderRecord);
    },

    listOrders(limit: number): OrderRecord[] {
      const rows = db
        .prepare("SELECT body FROM orders ORDER BY created_at DESC LIMIT ?")
        .all(Math.max(0, Math.floor(limit))) as { body: string }[];
      return rows.map((row) => JSON.parse(row.body) as OrderRecord);
    },

    ordersSince(since: number): OrderRecord[] {
      const rows = (replayReads?.ordersSince ?? db.prepare(selectOrdersSince))
        .all(since) as { body: string }[];
      return rows.map((row) => JSON.parse(row.body) as OrderRecord);
    },

    optionApprovals: {
      get(orderId) {
        return db.prepare("SELECT account_pin AS accountPin, approval_id AS approvalId FROM option_approval_receipts WHERE order_id = ?")
          .get(orderId) as OptionApprovalReceipt | undefined;
      },
      save(orderId, receipt) {
        db.prepare("INSERT INTO option_approval_receipts (order_id, account_pin, approval_id) VALUES (?, ?, ?)")
          .run(orderId, receipt.accountPin, receipt.approvalId);
      },
    },

    afterHoursEquityPins: {
      get(orderId) {
        const row = db.prepare("SELECT account_pin FROM after_hours_equity_pins WHERE order_id = ?").get(orderId);
        return row?.account_pin as string | undefined;
      },
      save(orderId, accountPin) {
        db.prepare("INSERT INTO after_hours_equity_pins (order_id, account_pin) VALUES (?, ?)").run(orderId, accountPin);
      },
    },
    managedEquity: {
      get(orderId) {
        const row = db.prepare("SELECT body FROM managed_equity_claims WHERE order_id = ?").get(orderId);
        return row ? JSON.parse(row.body as string) as ManagedEquityClaim : undefined;
      },
      list() {
        return (db.prepare("SELECT body FROM managed_equity_claims").all() as { body: string }[])
          .map(({ body }) => JSON.parse(body) as ManagedEquityClaim);
      },
      claim(order, claim) {
        return transaction(() => {
          const row = db.prepare(selectOrder).get(order.id);
          if (order.id !== claim.orderId || order.status !== "pending_approval" || row?.body !== JSON.stringify(order)) {
            throw new Error("Managed equity order changed before claim");
          }
          db.prepare("INSERT INTO managed_equity_claims (order_id, ref_id, body) VALUES (?, ?, ?)")
            .run(order.id, claim.refId, JSON.stringify(claim));
          const claimed: OrderRecord = { ...order, status: "triggering" };
          db.prepare("UPDATE orders SET body = ? WHERE id = ?").run(JSON.stringify(claimed), order.id);
          return claimed;
        });
      },
      apply(orderId, patch, parent, progress) {
        function replace(id: string, changes: typeof patch) {
          const row = db.prepare(selectOrder).get(id);
          if (!row) throw new Error("Managed equity order is missing");
          const current = JSON.parse(row.body as string) as OrderRecord;
          const updated = { ...current, ...changes, id, createdAt: current.createdAt };
          db.prepare("UPDATE orders SET body = ? WHERE id = ?").run(JSON.stringify(updated), id);
          return updated;
        }
        return transaction(() => {
          if (progress?.confirmedBrokerOrderId !== undefined && (patch.brokerOrderId !== progress.confirmedBrokerOrderId ||
              db.prepare("SELECT 1 FROM managed_equity_claims WHERE order_id = ? AND json_extract(body, '$.confirmedBrokerOrderId') <> ?")
                .get(orderId, progress.confirmedBrokerOrderId))) throw new Error("Managed broker receipt does not match");
          if (patch.brokerOrderId !== undefined &&
              db.prepare("SELECT id FROM orders WHERE id <> ? AND json_extract(body, '$.brokerOrderId') = ?")
                .get(orderId, patch.brokerOrderId)) throw new Error("Broker order reference is already attributed");
          const order = replace(orderId, patch);
          if (parent) replace(parent.id, parent.patch);
          if (progress !== undefined) {
            db.prepare("UPDATE managed_equity_claims SET body = json_patch(body, ?) WHERE order_id = ?")
              .run(JSON.stringify(progress), orderId);
          }
          return order;
        });
      },
    },
    managedBuyCancels: {
      active(orderId) {
        const row = db.prepare("SELECT body, state FROM managed_buy_cancel_attempts WHERE order_id = ? AND state <> 'not_sent'").get(orderId);
        return row ? { ...JSON.parse(row.body as string) as ManagedBuyCancelClaim, state: row.state as ManagedBuyCancelClaim["state"] } : undefined;
      },
      consume(orderId, confirmationId) {
        // Consume even a refusal so repeating an old HTTP confirmation
        // cannot authorize a new attempt after the controls change.
        return db.prepare("INSERT INTO managed_buy_cancel_attempts VALUES (?, ?, 'not_sent', '{}') ON CONFLICT(confirmation_id) DO NOTHING")
          .run(confirmationId, orderId).changes === 1;
      },
      claim(order, entry, cancel) {
        return transaction(() => {
          const saved = db.prepare(selectOrder).get(order.id);
          const claim = db.prepare("SELECT body FROM managed_equity_claims WHERE order_id = ?").get(order.id);
          if (order.id !== entry.orderId || order.id !== cancel.orderId || saved?.body !== JSON.stringify(order) ||
              claim?.body !== JSON.stringify(entry) || order.brokerOrderId !== cancel.brokerOrderId ||
              entry.confirmedBrokerOrderId !== cancel.brokerOrderId || entry.accountPin !== cancel.accountPin ||
              entry.payloadDigest !== cancel.payloadDigest || entry.route !== cancel.route ||
              JSON.stringify(entry.ticket) !== JSON.stringify(cancel.ticket)) return "changed";
          if (db.prepare("SELECT 1 FROM managed_buy_cancel_attempts WHERE order_id = ? AND state <> 'not_sent'").get(order.id)) return "duplicate";
          const { state, ...body } = cancel;
          if (state !== "prepared") throw new Error("Invalid initial cancellation state");
          if (db.prepare("UPDATE managed_buy_cancel_attempts SET state = ?, body = ? WHERE confirmation_id = ? AND order_id = ? AND state = 'not_sent' AND body = '{}'")
            .run(state, JSON.stringify(body), cancel.confirmationId, order.id).changes !== 1) throw new Error("Cancellation confirmation missing");
          return "claimed";
        });
      },
      finish(confirmationId, state) {
        if (db.prepare("UPDATE managed_buy_cancel_attempts SET state = ? WHERE confirmation_id = ? AND state = 'prepared'")
          .run(state, confirmationId).changes !== 1) throw new Error("Managed buy cancellation claim changed");
      },
    },

    markEquity(_at: number, etDate: string, equity: number): void {
      const row = db.prepare("SELECT day_start, day_high FROM equity_marks WHERE et_date = ?").get(etDate) as
        | { day_start: number; day_high: number }
        | undefined;
      if (row === undefined) {
        db.prepare("INSERT INTO equity_marks (et_date, day_start, day_high, day_last) VALUES (?, ?, ?, ?)").run(
          etDate,
          equity,
          equity,
          equity,
        );
      } else {
        // First observation of the day stays the day start; the high only rises; the last always moves.
        db.prepare("UPDATE equity_marks SET day_high = MAX(day_high, ?), day_last = ? WHERE et_date = ?").run(equity, equity, etDate);
      }
    },

    equityMarks(etDate: string): { dayStart?: number; monthPeak?: number } {
      const row = db.prepare("SELECT day_start FROM equity_marks WHERE et_date = ?").get(etDate) as
        | { day_start: number }
        | undefined;
      const month = etDate.slice(0, 7);
      const peak = db
        .prepare("SELECT MAX(day_high) AS peak FROM equity_marks WHERE et_date LIKE ?")
        .get(`${month}%`) as { peak: number | null } | undefined;
      return {
        ...(row !== undefined ? { dayStart: row.day_start } : {}),
        ...(peak?.peak != null ? { monthPeak: peak.peak } : {}),
      };
    },

    equitySeries(): { etDate: string; dayStart: number; dayHigh: number; dayLast: number }[] {
      const rows = db
        .prepare("SELECT et_date, day_start, day_high, day_last FROM equity_marks ORDER BY et_date ASC")
        .all() as { et_date: string; day_start: number; day_high: number; day_last: number | null }[];
      return rows.map((row) => ({
        etDate: row.et_date,
        dayStart: row.day_start,
        dayHigh: row.day_high,
        dayLast: row.day_last ?? row.day_high,
      }));
    },

    saveReport(report: Report): void {
      db.prepare(
        "INSERT INTO reports (id, kind, at, body) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, at = excluded.at, body = excluded.body",
      ).run(report.id, report.kind, report.at, JSON.stringify(report));
    },

    report(id: string): Report | undefined {
      const row = db.prepare("SELECT body FROM reports WHERE id = ?").get(id) as
        | { body: string }
        | undefined;
      return row === undefined ? undefined : (JSON.parse(row.body) as Report);
    },

    reports(query: { kind?: ReportKind; limit: number }): ReturnType<Store["reports"]> {
      const limit = Math.min(100, Math.max(1, Math.floor(query.limit)));
      const rows =
        query.kind === undefined
          ? (db.prepare("SELECT body FROM reports ORDER BY at DESC LIMIT ?").all(limit) as { body: string }[])
          : (db.prepare("SELECT body FROM reports WHERE kind = ? ORDER BY at DESC LIMIT ?").all(query.kind, limit) as {
              body: string;
            }[]);
      return rows.map((row) => summarizeReport(JSON.parse(row.body) as Report));
    },
  };
}
