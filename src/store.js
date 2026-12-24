// All persistent data lives in one SQLite-backed Durable Object ("main").
import { DurableObject } from "cloudflare:workers";

export class Store extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS rules (
        id TEXT PRIMARY KEY, data TEXT NOT NULL, created INTEGER, updated INTEGER);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, rule_id TEXT, type TEXT,
        ig_user TEXT, username TEXT, detail TEXT);
      CREATE INDEX IF NOT EXISTS events_rule ON events(rule_id, type);
      CREATE TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY, ts INTEGER);
      CREATE TABLE IF NOT EXISTS users (
        ig_user TEXT PRIMARY KEY, username TEXT, last_rule TEXT, updated INTEGER);
      CREATE TABLE IF NOT EXISTS pending (
        comment_id TEXT PRIMARY KEY, rule_id TEXT, ig_user TEXT, username TEXT, text TEXT, media_id TEXT, ts INTEGER);
    `);
    try { this.sql.exec("ALTER TABLE users ADD COLUMN followed_at INTEGER"); } catch {}
  }

  // ---- settings ----
  getSettings() {
    const out = {};
    for (const r of this.sql.exec("SELECT key, value FROM settings")) out[r.key] = r.value;
    return out;
  }
  setSettings(obj) {
    for (const [k, v] of Object.entries(obj)) {
      if (v === null || v === undefined) this.sql.exec("DELETE FROM settings WHERE key=?", k);
      else this.sql.exec("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)", k, String(v));
    }
    return this.getSettings();
  }

  // ---- rules ----
  listRules() {
    return [...this.sql.exec("SELECT id, data, created, updated FROM rules ORDER BY created DESC")]
      .map((r) => ({ ...JSON.parse(r.data), id: r.id, created: r.created, updated: r.updated }));
  }
  getRule(id) {
    const r = [...this.sql.exec("SELECT id, data FROM rules WHERE id=?", id)][0];
    return r ? { ...JSON.parse(r.data), id: r.id } : null;
  }
  saveRule(rule) {
    const now = Date.now();
    const id = rule.id || crypto.randomUUID().slice(0, 8);
    const { id: _i, created: _c, updated: _u, stats: _s, ...data } = rule;
    const exists = [...this.sql.exec("SELECT 1 FROM rules WHERE id=?", id)].length > 0;
    if (exists) this.sql.exec("UPDATE rules SET data=?, updated=? WHERE id=?", JSON.stringify(data), now, id);
    else this.sql.exec("INSERT INTO rules(id,data,created,updated) VALUES(?,?,?,?)", id, JSON.stringify(data), now, now);
    return this.getRule(id);
  }
  deleteRule(id) {
    this.sql.exec("DELETE FROM rules WHERE id=?", id);
    return true;
  }
  // ---- 補送隊伍：沒送出的留言，照留言時間排隊 ----
  addPending(r) {
    this.sql.exec("INSERT OR IGNORE INTO pending(comment_id,rule_id,ig_user,username,text,media_id,ts) VALUES(?,?,?,?,?,?,?)",
      r.comment_id, r.rule_id, r.ig_user, r.username, r.text, r.media_id, r.ts || Date.now());
  }
  removePending(commentId) { this.sql.exec("DELETE FROM pending WHERE comment_id=?", commentId); }
  listPending(ruleId) {
    return [...(ruleId ? this.sql.exec("SELECT * FROM pending WHERE rule_id=? ORDER BY ts", ruleId) : this.sql.exec("SELECT * FROM pending ORDER BY ts"))];
  }
  unmarkSeen(key) {
    this.sql.exec("DELETE FROM seen WHERE key=?", key);
  }

  // ---- dedupe ----
  markSeen(key) {
    const hit = [...this.sql.exec("SELECT 1 FROM seen WHERE key=?", key)].length > 0;
    if (hit) return false;
    this.sql.exec("INSERT INTO seen(key,ts) VALUES(?,?)", key, Date.now());
    return true;
  }

  // ---- users (who got which rule last) ----
  touchUser(igUser, username, ruleId) {
    this.sql.exec(
      `INSERT INTO users(ig_user,username,last_rule,updated) VALUES(?,?,?,?)
       ON CONFLICT(ig_user) DO UPDATE SET username=COALESCE(excluded.username, users.username),
       last_rule=COALESCE(excluded.last_rule, users.last_rule), updated=excluded.updated`,
      igUser, username || null, ruleId || null, Date.now());
  }
  markFollowed(igUser) {
    this.sql.exec(
      `INSERT INTO users(ig_user,updated,followed_at) VALUES(?,?,?)
       ON CONFLICT(ig_user) DO UPDATE SET followed_at=excluded.followed_at`, igUser, Date.now(), Date.now());
  }
  getUser(igUser) {
    return [...this.sql.exec("SELECT * FROM users WHERE ig_user=?", igUser)][0] || null;
  }

  // ---- events / stats ----
  log(ev) {
    this.sql.exec(
      "INSERT INTO events(ts,rule_id,type,ig_user,username,detail) VALUES(?,?,?,?,?,?)",
      Date.now(), ev.rule_id || null, ev.type, ev.ig_user || null, ev.username || null,
      ev.detail ? String(ev.detail).slice(0, 500) : null);
  }
  hasEvent(ruleId, type, igUser) {
    return [...this.sql.exec(
      "SELECT 1 FROM events WHERE rule_id=? AND type=? AND ig_user=? LIMIT 1", ruleId, type, igUser)].length > 0;
  }
  listEvents(limit = 100) {
    return [...this.sql.exec("SELECT * FROM events ORDER BY id DESC LIMIT ?", Math.min(limit, 500))];
  }
  stats() {
    const out = {};
    for (const r of this.sql.exec(
      `SELECT rule_id, type, COUNT(*) AS n, COUNT(DISTINCT ig_user) AS u
       FROM events WHERE rule_id IS NOT NULL GROUP BY rule_id, type`)) {
      (out[r.rule_id] ||= {})[r.type] = { n: r.n, u: r.u };
    }
    return out;
  }
  prune() {
    const cutoff = Date.now() - 90 * 864e5;
    this.sql.exec("DELETE FROM seen WHERE ts < ?", Date.now() - 14 * 864e5);
    this.sql.exec("DELETE FROM events WHERE ts < ? AND type IN ('error','skip')", cutoff);
    this.sql.exec("DELETE FROM events WHERE ts < ?", Date.now() - 365 * 864e5);
    this.sql.exec("DELETE FROM users WHERE updated < ?", Date.now() - 365 * 864e5);
    return true;
  }
}
