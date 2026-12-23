import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const PRIORITIES = ["P1", "P2", "P3", "P4"] as const;
export const CATEGORIES = ["security", "network", "server", "email", "access", "hardware", "software", "request"] as const;
export const STATUSES = ["new", "triaged", "escalated"] as const;
export const TEAMS = ["security", "senior_tech", "management"] as const;

export type Priority = (typeof PRIORITIES)[number];
export type Category = (typeof CATEGORIES)[number];
export type Status = (typeof STATUSES)[number];
export type Team = (typeof TEAMS)[number];

export interface Ticket {
  id: string;
  client: string;
  requester: string;
  created_at: string;
  subject: string;
  body: string;
  status: Status;
  priority: Priority | null;
  category: Category | null;
  escalated_to: Team | null;
}
export interface Runbook { id: string; title: string; body: string }
export interface AuditEntry {
  seq: number;
  at: string;
  actor: "agent" | "human";
  action: string;
  ticket_id: string;
  detail: string;
  hash: string;
}

const GENESIS = "0".repeat(64);
const seedFile = (name: string) =>
  JSON.parse(readFileSync(new URL(`../data/${name}.json`, import.meta.url), "utf8")) as unknown;

/** All storage lives here. Every write and its audit entry share one transaction. */
export class Desk {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY, client TEXT NOT NULL, requester TEXT NOT NULL, created_at TEXT NOT NULL,
        subject TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new',
        priority TEXT, category TEXT, escalated_to TEXT);
      CREATE VIRTUAL TABLE IF NOT EXISTS runbooks USING fts5(id UNINDEXED, title, body, tokenize='porter');
      CREATE TABLE IF NOT EXISTS audit (
        seq INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
        ticket_id TEXT NOT NULL, detail TEXT NOT NULL, hash TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit
        BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit
        BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;`);
    this.transaction(() => this.seedIfEmpty());
  }

  private seedIfEmpty(): void {
    if ((this.db.prepare("SELECT count(*) AS n FROM tickets").get() as { n: number }).n > 0) return;
    const ticket = this.db.prepare(
      "INSERT INTO tickets (id, client, requester, created_at, subject, body) VALUES (?, ?, ?, ?, ?, ?)");
    for (const t of seedFile("tickets") as Ticket[])
      ticket.run(t.id, t.client, t.requester, t.created_at, t.subject, t.body);
    const runbook = this.db.prepare("INSERT INTO runbooks (id, title, body) VALUES (?, ?, ?)");
    for (const r of seedFile("runbooks") as Runbook[]) runbook.run(r.id, r.title, r.body);
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listTickets(filter: { status?: Status; priority?: Priority; client?: string }, limit: number, offset: number) {
    const where: string[] = [];
    const args: string[] = [];
    for (const key of ["status", "priority", "client"] as const) {
      const value = filter[key];
      if (value !== undefined) {
        where.push(`${key} = ? COLLATE NOCASE`);
        args.push(value);
      }
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const { total } = this.db.prepare(`SELECT count(*) AS total FROM tickets ${clause}`).get(...args) as { total: number };
    const tickets = this.db
      .prepare(`SELECT * FROM tickets ${clause} ORDER BY priority IS NULL, priority, created_at LIMIT ? OFFSET ?`)
      .all(...args, limit, offset) as unknown as Ticket[];
    return { total, tickets };
  }

  getTicket(id: string): Ticket {
    const ticket = this.db.prepare("SELECT * FROM tickets WHERE id = ?").get(id) as Ticket | undefined;
    if (!ticket) throw new Error(`No ticket ${id}. Use desk_list_tickets to see valid IDs.`);
    return ticket;
  }

  searchRunbooks(query: string, limit: number): Runbook[] {
    // Quote each word so user text can never be read as FTS5 query syntax.
    const words = query.match(/[\p{L}\p{N}]+/gu) ?? [];
    if (words.length === 0) return [];
    return this.db
      .prepare("SELECT id, title, body FROM runbooks WHERE runbooks MATCH ? ORDER BY bm25(runbooks, 0, 3, 1) LIMIT ?")
      .all(words.map(word => `"${word}"`).join(" OR "), limit) as unknown as Runbook[];
  }

  triage(id: string, priority: Priority, category: Category, reason: string): Ticket {
    return this.transaction(() => {
      const before = this.getTicket(id);
      if (before.status === "escalated")
        throw new Error(`${id} is already escalated to ${before.escalated_to}. A person owns it now, so it can't be re-triaged.`);
      this.db.prepare("UPDATE tickets SET status = 'triaged', priority = ?, category = ? WHERE id = ?").run(priority, category, id);
      this.appendAudit("agent", "triaged", id, { from: before.priority, to: priority, category, reason });
      return this.getTicket(id);
    });
  }

  escalate(id: string, team: Team, reason: string): Ticket {
    return this.transaction(() => {
      this.assertCanEscalate(id);
      this.db.prepare("UPDATE tickets SET status = 'escalated', escalated_to = ? WHERE id = ?").run(team, id);
      this.appendAudit("human", "escalation_approved", id, { team, reason });
      return this.getTicket(id);
    });
  }

  assertCanEscalate(id: string): Ticket {
    const ticket = this.getTicket(id);
    if (ticket.status === "escalated") throw new Error(`${id} is already escalated to ${ticket.escalated_to}.`);
    if (ticket.status === "new") throw new Error(`${id} has no priority yet. Call desk_triage_ticket first.`);
    return ticket;
  }

  record(actor: AuditEntry["actor"], action: string, ticketId: string, detail: object): void {
    this.transaction(() => this.appendAudit(actor, action, ticketId, detail));
  }

  /** Each hash covers the entry and the hash before it, so editing an old entry breaks every later one. */
  private appendAudit(actor: AuditEntry["actor"], action: string, ticketId: string, detail: object): void {
    const last = this.db.prepare("SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1").get() as
      | { seq: number; hash: string } | undefined;
    const entry = {
      seq: (last?.seq ?? 0) + 1, at: new Date().toISOString(), actor, action, ticket_id: ticketId, detail: JSON.stringify(detail)
    };
    this.db.prepare("INSERT INTO audit VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(entry.seq, entry.at, actor, action, ticketId, entry.detail, hashEntry(last?.hash ?? GENESIS, entry));
  }

  auditLog(ticketId?: string): AuditEntry[] {
    const sql = `SELECT * FROM audit ${ticketId ? "WHERE ticket_id = ?" : ""} ORDER BY seq`;
    return this.db.prepare(sql).all(...(ticketId ? [ticketId] : [])) as unknown as AuditEntry[];
  }

  /** Returns the first entry that doesn't match its hash, or null when the log is intact. */
  firstBrokenEntry(): number | null {
    let previous = GENESIS;
    let expectedSeq = 1;
    for (const entry of this.auditLog()) {
      if (entry.seq !== expectedSeq || entry.hash !== hashEntry(previous, entry)) return entry.seq;
      previous = entry.hash;
      expectedSeq++;
    }
    return null;
  }
}

function hashEntry(previous: string, e: Omit<AuditEntry, "hash">): string {
  return createHash("sha256")
    .update(JSON.stringify([previous, e.seq, e.at, e.actor, e.action, e.ticket_id, e.detail]))
    .digest("hex");
}
