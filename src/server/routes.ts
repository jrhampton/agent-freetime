import type { FastifyInstance, FastifyRequest } from "fastify";
import crypto from "node:crypto";
import type { DB } from "./db.js";
import type { AgentManager } from "./runtime.js";
import { config } from "./config.js";
import { getSettings, publicSettings, updateSettings, type AppSettings, type ProviderId } from "./settings.js";
import { chat, listModels } from "./llm.js";
import { addMemory, stripEmbedding, type MemoryRow } from "./memory.js";
import { postChat } from "./tools.js";
import { bus, type BusMessage } from "./bus.js";
import fs from "node:fs";
import path from "node:path";
import { browserAvailable, latestFrame, screenshotPath } from "./browser.js";
import { registerAbilityRoutes } from "./abilities/routes.js";
import { DEFAULT_ABILITIES, parseAbilities } from "./abilities/catalog.js";
import { agentFiles, zip } from "./agentfile.js";
import { AGENT_HEADER } from "./web.js";

const PROFILE_FIELDS = {
  name: "string",
  system_prompt: "string",
  personality_id: "nullable-int",
  provider: "provider",
  model: "string",
  shared_memory: "bool",
  web_enabled: "bool",
  allow_domains: "string",
  block_domains: "string",
  max_steps: "int",
  min_rest_minutes: "number",
  max_rest_minutes: "number",
  session_minutes: "number",
  daily_token_budget: "int",
  color: "string",
  abilities: "abilities",
} as const;

class HttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

function pickProfile(body: any, partial: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, t] of Object.entries(PROFILE_FIELDS)) {
    if (!(k in (body ?? {}))) continue;
    const v = body[k];
    switch (t) {
      case "string":
        out[k] = String(v ?? "");
        break;
      case "bool":
        out[k] = v ? 1 : 0;
        break;
      case "int":
        out[k] = Math.max(0, Math.round(Number(v) || 0));
        break;
      case "number":
        out[k] = Math.max(0, Number(v) || 0);
        break;
      case "nullable-int":
        out[k] = v === null || v === "" || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v);
        break;
      case "abilities":
        if (!Array.isArray(v)) throw new HttpError(400, "abilities must be a list");
        out[k] = JSON.stringify([...new Set(parseAbilities(JSON.stringify(v)))]);
        break;
      case "provider":
        if (v !== "freellmapi" && v !== "openrouter") throw new HttpError(400, "provider must be freellmapi or openrouter");
        out[k] = v;
        break;
    }
  }
  if (!partial && !String(out.name ?? "").trim()) throw new HttpError(400, "name is required");
  if ("name" in out) {
    out.name = String(out.name).trim();
    if (!/^[\p{L}\p{N}_ .-]{1,40}$/u.test(out.name as string)) throw new HttpError(400, "name: 1-40 letters, numbers, spaces, _ . -");
  }
  if ("max_steps" in out) out.max_steps = Math.min(40, Math.max(1, out.max_steps as number));
  if ("min_rest_minutes" in out) out.min_rest_minutes = Math.max(0.5, out.min_rest_minutes as number);
  return out;
}

/** Failed logins per client address, so the password can't be guessed at speed. */
const loginFailures = new Map<string, { count: number; until: number }>();
const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_MAX_FAILURES = 8;

export function registerRoutes(app: FastifyInstance, db: DB, mgr: AgentManager) {
  // The cookie is derived from the password too, so changing ADMIN_PASSWORD signs everyone out.
  const sessionToken = crypto.createHmac("sha256", config.sessionSecret).update("operator\0" + config.adminPassword).digest("hex");
  const authed = (req: FastifyRequest) => {
    if (!config.adminPassword) return true;
    const c = Buffer.from(String(req.cookies.session ?? ""));
    const t = Buffer.from(sessionToken);
    return c.length === t.length && crypto.timingSafeEqual(c, t);
  };

  app.setErrorHandler((err: any, _req, reply) => {
    const code = err.statusCode ?? 500;
    if (code >= 500) app.log.error(err);
    reply.code(code).send({ error: err.message });
  });

  app.addHook("onRequest", async (req, reply) => {
    // Agents' own requests are marked (see AGENT_HEADER). They browse the web, not this harness.
    if (req.headers[AGENT_HEADER] !== undefined) return reply.code(403).send({ error: "agents can't use the operator's controls" });
    const url = req.url;
    if (!(url.startsWith("/api/") || url.startsWith("/ws"))) return;
    // Live updates only to pages served from here, so another site can't open the socket with the operator's cookie.
    if (url.startsWith("/ws") && req.headers.origin && !sameOrigin(req.headers.origin, req.headers.host)) return reply.code(403).send({ error: "bad origin" });
    if (url.startsWith("/api/auth") || url.startsWith("/api/login")) return;
    if (!authed(req)) return reply.code(401).send({ error: "login required" });
  });
  app.addHook("onSend", async (req, reply, payload) => {
    if (!reply.hasHeader("Content-Security-Policy")) reply.header("Content-Security-Policy", "frame-ancestors 'none'");
    reply.header("X-Frame-Options", "DENY").header("X-Content-Type-Options", "nosniff").header("Referrer-Policy", "same-origin");
    if (req.url.startsWith("/api/") && !reply.hasHeader("Cache-Control")) reply.header("Cache-Control", "no-store");
    return payload;
  });

  // ---- auth
  app.get("/api/auth", async (req) => ({ required: !!config.adminPassword, authed: authed(req) }));
  app.post("/api/login", async (req, reply) => {
    const ip = req.ip;
    const now = Date.now();
    const f = loginFailures.get(ip);
    if (f && f.until > now && f.count >= LOGIN_MAX_FAILURES) throw new HttpError(429, "too many wrong passwords; try again in a few minutes");
    const pw = String((req.body as any)?.password ?? "");
    // Compare digests so the check takes the same time whatever the lengths.
    const a = crypto.createHash("sha256").update(pw).digest(),
      b = crypto.createHash("sha256").update(config.adminPassword).digest();
    if (!config.adminPassword || crypto.timingSafeEqual(a, b)) {
      loginFailures.delete(ip);
      const secure = req.protocol === "https" || req.headers["x-forwarded-proto"] === "https";
      reply.setCookie("session", sessionToken, { path: "/", httpOnly: true, sameSite: "strict", secure, maxAge: 60 * 60 * 24 * 30 });
      return { ok: true };
    }
    loginFailures.set(ip, { count: (f && f.until > now ? f.count : 0) + 1, until: now + LOGIN_WINDOW_MS });
    if (loginFailures.size > 10_000) loginFailures.clear();
    await new Promise((r) => setTimeout(r, 800));
    throw new HttpError(401, "wrong password");
  });
  app.post("/api/logout", async (_req, reply) => {
    reply.clearCookie("session", { path: "/" });
    return { ok: true };
  });

  // ---- settings & providers
  app.get("/api/settings", async () => publicSettings(getSettings(db)));
  app.put("/api/settings", async (req) => {
    const body = (req.body ?? {}) as any;
    const cur = getSettings(db);
    const patch: Partial<AppSettings> = {};
    if (body.providers) {
      patch.providers = { ...cur.providers };
      for (const id of ["freellmapi", "openrouter"] as ProviderId[]) {
        const p = body.providers[id];
        if (!p) continue;
        const next = { ...cur.providers[id] };
        if (typeof p.baseUrl === "string") next.baseUrl = p.baseUrl.trim();
        if (typeof p.model === "string") next.model = p.model.trim();
        // The browser only ever sees masked keys; only accept a key that was actually typed.
        if (typeof p.apiKey === "string" && !p.apiKey.includes("…")) next.apiKey = p.apiKey.trim();
        patch.providers[id] = next;
      }
    }
    if (body.defaultProvider === "freellmapi" || body.defaultProvider === "openrouter") patch.defaultProvider = body.defaultProvider;
    if (body.embeddings && typeof body.embeddings === "object") {
      const e = body.embeddings;
      patch.embeddings = {
        enabled: typeof e.enabled === "boolean" ? e.enabled : cur.embeddings.enabled,
        provider: e.provider === "freellmapi" || e.provider === "openrouter" ? e.provider : cur.embeddings.provider,
        model: typeof e.model === "string" ? e.model.trim() : cur.embeddings.model,
      };
    }
    if (typeof body.rokosCarnivalUrl === "string") patch.rokosCarnivalUrl = body.rokosCarnivalUrl.trim();
    if (typeof body.environmentNotes === "string") patch.environmentNotes = body.environmentNotes;
    if (Array.isArray(body.privateHostAllowlist)) patch.privateHostAllowlist = body.privateHostAllowlist.map(String).map((s: string) => s.trim()).filter(Boolean);
    if (Array.isArray(body.interactiveHosts)) patch.interactiveHosts = body.interactiveHosts.map(String).map((s: string) => s.trim()).filter(Boolean);
    if (typeof body.openWebWrites === "boolean") patch.openWebWrites = body.openWebWrites;
    if (typeof body.webPaused === "boolean") patch.webPaused = body.webPaused;
    if (typeof body.wakeOnMention === "boolean") patch.wakeOnMention = body.wakeOnMention;
    if (body.reflectionEvery !== undefined) patch.reflectionEvery = Math.max(0, Math.round(Number(body.reflectionEvery) || 0));
    return publicSettings(updateSettings(db, patch));
  });
  app.get("/api/models", async (req) => {
    const provider = ((req.query as any).provider ?? "freellmapi") as ProviderId;
    try {
      return { models: await listModels(getSettings(db), provider) };
    } catch (e: any) {
      return { models: [], error: e.message };
    }
  });
  app.post("/api/providers/test", async (req) => {
    const provider = ((req.body as any)?.provider ?? "freellmapi") as ProviderId;
    const started = Date.now();
    try {
      const r = await chat(getSettings(db), provider, "", [{ role: "user", content: "Reply with the single word: hello" }], undefined, { timeoutMs: 60_000 });
      return { ok: true, reply: r.content, model: r.routedVia ?? r.model, ms: Date.now() - started };
    } catch (e: any) {
      return { ok: false, error: e.message, ms: Date.now() - started };
    }
  });

  // ---- personalities
  app.get("/api/personalities", async () => db.prepare("SELECT * FROM personalities ORDER BY name").all());
  app.post("/api/personalities", async (req) => {
    const b = (req.body ?? {}) as any;
    if (!String(b.name ?? "").trim()) throw new HttpError(400, "name is required");
    const info = db.prepare("INSERT INTO personalities (name, summary, content) VALUES (?, ?, ?)").run(String(b.name).trim(), String(b.summary ?? ""), String(b.content ?? ""));
    return db.prepare("SELECT * FROM personalities WHERE id = ?").get(info.lastInsertRowid);
  });
  app.put("/api/personalities/:id", async (req) => {
    const id = Number((req.params as any).id);
    const b = (req.body ?? {}) as any;
    const cur = db.prepare("SELECT * FROM personalities WHERE id = ?").get(id) as any;
    if (!cur) throw new HttpError(404, "not found");
    db.prepare("UPDATE personalities SET name = ?, summary = ?, content = ?, updated_at = datetime('now') WHERE id = ?").run(
      String(b.name ?? cur.name).trim(),
      String(b.summary ?? cur.summary),
      String(b.content ?? cur.content),
      id,
    );
    return db.prepare("SELECT * FROM personalities WHERE id = ?").get(id);
  });
  app.delete("/api/personalities/:id", async (req) => {
    db.prepare("DELETE FROM personalities WHERE id = ?").run(Number((req.params as any).id));
    return { ok: true };
  });

  // ---- profiles
  const profileView = (p: any) => ({
    ...p,
    state: mgr.state(p.id),
    tokens_today: mgr.tokensToday(p.id),
    memory_count: (db.prepare("SELECT COUNT(*) AS c FROM memories WHERE profile_id = ?").get(p.id) as any).c,
    unread_dms: (db.prepare("SELECT COUNT(*) AS c FROM dm_messages WHERE profile_id = ? AND sender = 'agent' AND id > COALESCE((SELECT MAX(id) FROM dm_messages WHERE profile_id = ? AND sender = 'user'), 0)").get(p.id, p.id) as any).c,
  });
  // Archived agents are kept, with everything they're made of, but listed apart and never woken.
  app.get("/api/profiles", async (req) => {
    const archived = (req.query as any).archived === "1";
    return (db.prepare(`SELECT * FROM profiles WHERE archived_at IS ${archived ? "NOT NULL" : "NULL"} ORDER BY name`).all() as any[]).map(profileView);
  });
  app.get("/api/profiles/:id", async (req) => {
    const p = db.prepare("SELECT * FROM profiles WHERE id = ?").get(Number((req.params as any).id));
    if (!p) throw new HttpError(404, "not found");
    return profileView(p);
  });
  app.post("/api/profiles", async (req) => {
    const f = pickProfile(req.body, false);
    if (!("provider" in f)) f.provider = getSettings(db).defaultProvider;
    if (!("abilities" in f)) f.abilities = JSON.stringify(DEFAULT_ABILITIES);
    const cols = Object.keys(f);
    try {
      const info = db.prepare(`INSERT INTO profiles (${cols.join(",")}) VALUES (${cols.map((c) => "@" + c).join(",")})`).run(f);
      return profileView(db.prepare("SELECT * FROM profiles WHERE id = ?").get(info.lastInsertRowid));
    } catch (e: any) {
      if (String(e.message).includes("UNIQUE")) throw new HttpError(409, "an agent with that name already exists (archived agents keep their names)");
      throw e;
    }
  });
  app.put("/api/profiles/:id", async (req) => {
    const id = Number((req.params as any).id);
    existing(id);
    const f = pickProfile(req.body, true);
    if (!Object.keys(f).length) throw new HttpError(400, "nothing to update");
    const cur = db.prepare("SELECT min_rest_minutes, max_rest_minutes FROM profiles WHERE id = ?").get(id) as { min_rest_minutes: number; max_rest_minutes: number };
    if (Number(f.max_rest_minutes ?? cur.max_rest_minutes) < Number(f.min_rest_minutes ?? cur.min_rest_minutes))
      throw new HttpError(400, "the longest rest can't be shorter than the shortest rest");
    try {
      db.prepare(`UPDATE profiles SET ${Object.keys(f).map((c) => `${c} = @${c}`).join(", ")}, updated_at = datetime('now') WHERE id = @id`).run({ ...f, id });
    } catch (e: any) {
      if (String(e.message).includes("UNIQUE")) throw new HttpError(409, "an agent with that name already exists (archived agents keep their names)");
      throw e;
    }
    return profileView(db.prepare("SELECT * FROM profiles WHERE id = ?").get(id));
  });
  const existing = (id: number) => {
    const p = db.prepare("SELECT * FROM profiles WHERE id = ?").get(id) as { id: number; archived_at: string | null } | undefined;
    if (!p) throw new HttpError(404, "Agent not found");
    return p;
  };
  // Archive: stop the agent and put it away. Nothing is deleted; restore brings it back as it was.
  const archive = (id: number) => {
    existing(id);
    mgr.stop(id);
    db.prepare("UPDATE profiles SET archived_at = COALESCE(archived_at, datetime('now')), autostart = 0 WHERE id = ?").run(id);
    return profileView(db.prepare("SELECT * FROM profiles WHERE id = ?").get(id));
  };
  app.post("/api/profiles/:id/archive", async (req) => archive(Number((req.params as any).id)));
  app.post("/api/profiles/:id/restore", async (req) => {
    const id = Number((req.params as any).id);
    existing(id);
    db.prepare("UPDATE profiles SET archived_at = NULL WHERE id = ?").run(id);
    return profileView(db.prepare("SELECT * FROM profiles WHERE id = ?").get(id));
  });
  // DELETE archives. Deleting for good takes ?permanent=1, and only for an agent already archived.
  app.delete("/api/profiles/:id", async (req) => {
    const id = Number((req.params as any).id);
    if ((req.query as any).permanent !== "1") return archive(id);
    const p = existing(id);
    if (!p.archived_at) throw new HttpError(409, "Archive the agent first; only archived agents can be deleted for good.");
    mgr.remove(id);
    db.prepare("DELETE FROM profiles WHERE id = ?").run(id);
    removeAgentFiles(id);
    return { ok: true };
  });
  app.post("/api/profiles/:id/start", async (req) => {
    const id = Number((req.params as any).id);
    if (existing(id).archived_at) throw new HttpError(409, "This agent is archived. Restore it before launching.");
    mgr.start(id);
    return mgr.state(id);
  });
  app.post("/api/profiles/:id/stop", async (req) => {
    const id = Number((req.params as any).id);
    mgr.stop(id);
    return mgr.state(id);
  });
  app.post("/api/profiles/:id/wake", async (req) => {
    const id = Number((req.params as any).id);
    existing(id);
    mgr.wake(id);
    return mgr.state(id);
  });
  app.post("/api/agents/start-all", async () => {
    for (const p of db.prepare("SELECT id FROM profiles WHERE archived_at IS NULL").all() as { id: number }[]) mgr.start(p.id);
    return { ok: true };
  });
  app.post("/api/agents/stop-all", async () => {
    for (const p of db.prepare("SELECT id FROM profiles").all() as { id: number }[]) mgr.stop(p.id);
    return { ok: true };
  });

  // ---- activity
  app.get("/api/events", async (req) => {
    const q = req.query as any;
    const limit = Math.min(500, Number(q.limit) || 100);
    const where: string[] = [];
    const args: any[] = [];
    if (q.profileId) (where.push("profile_id = ?"), args.push(Number(q.profileId)));
    if (q.before) (where.push("id < ?"), args.push(Number(q.before)));
    if (q.tickId) (where.push("tick_id = ?"), args.push(Number(q.tickId)));
    const rows = db.prepare(`SELECT * FROM events ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`).all(...args, limit) as any[];
    return rows.map((r) => ({ ...r, data: JSON.parse(r.data) }));
  });
  // ---- what an agent is made of
  const profileRow = (id: number) => {
    const p = db.prepare("SELECT * FROM profiles WHERE id = ?").get(id) as any;
    if (!p) throw new HttpError(404, "Agent not found");
    return p;
  };
  app.get("/api/profiles/:id/anatomy", async (req) => {
    const p = profileRow(Number((req.params as any).id));
    const files = agentFiles(db, getSettings(db), p).map((f) => ({ ...f, bytes: Buffer.byteLength(f.content) }));
    const models = db
      .prepare("SELECT model_used AS model, COUNT(*) AS sessions FROM ticks WHERE profile_id = ? AND model_used IS NOT NULL GROUP BY model_used ORDER BY sessions DESC")
      .all(p.id);
    return { files, models };
  });
  app.get("/api/profiles/:id/download", async (req, reply) => {
    const p = profileRow(Number((req.params as any).id));
    const slug = p.name.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-|-$/g, "") || `agent-${p.id}`;
    const body = zip(agentFiles(db, getSettings(db), p).map((f) => ({ path: `${slug}/${f.path}`, content: f.content })));
    reply.header("Content-Disposition", `attachment; filename="${slug}.zip"`).type("application/zip");
    return body;
  });
  app.get("/api/profiles/:id/ticks", async (req) => {
    return db.prepare("SELECT * FROM ticks WHERE profile_id = ? ORDER BY id DESC LIMIT 100").all(Number((req.params as any).id));
  });

  // ---- memory
  app.get("/api/memories", async (req) => {
    const q = req.query as any;
    const where: string[] = [];
    const args: any[] = [];
    if (q.scope === "shared") where.push("m.scope = 'shared'");
    else if (q.profileId) (where.push("m.profile_id = ?"), args.push(Number(q.profileId)));
    if (q.kind) (where.push("m.kind = ?"), args.push(String(q.kind)));
    if (q.q) (where.push("m.id IN (SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?)"), args.push(ftsSafe(String(q.q))));
    const limit = Math.min(1000, Number(q.limit) || 200);
    const rows = db
      .prepare(
        `SELECT m.*, a.name AS author_name FROM memories m LEFT JOIN profiles a ON a.id = m.author_id ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY m.pinned DESC, m.id DESC LIMIT ?`,
      )
      .all(...args, limit) as (MemoryRow & { author_name: string })[];
    return rows.map(stripEmbedding);
  });
  app.post("/api/memories", async (req) => {
    const b = (req.body ?? {}) as any;
    const shared = b.scope === "shared";
    if (!shared && !b.profileId) throw new HttpError(400, "profileId or scope=shared is required");
    if (!String(b.content ?? "").trim()) throw new HttpError(400, "content is required");
    const m = await addMemory(db, getSettings(db), {
      profileId: shared ? null : Number(b.profileId),
      authorId: null,
      scope: shared ? "shared" : "private",
      kind: b.kind ?? "fact",
      content: String(b.content),
      importance: Number(b.importance) || 6,
      pinned: !!b.pinned,
    });
    return stripEmbedding(m);
  });
  app.put("/api/memories/:id", async (req) => {
    const id = Number((req.params as any).id);
    const b = (req.body ?? {}) as any;
    const cur = db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as MemoryRow | undefined;
    if (!cur) throw new HttpError(404, "not found");
    const content = typeof b.content === "string" ? b.content : cur.content;
    db.prepare("UPDATE memories SET content = ?, importance = ?, pinned = ?, embedding = CASE WHEN ? THEN NULL ELSE embedding END WHERE id = ?").run(
      content,
      b.importance !== undefined ? Math.max(1, Math.min(10, Number(b.importance))) : cur.importance,
      b.pinned !== undefined ? (b.pinned ? 1 : 0) : cur.pinned,
      content !== cur.content ? 1 : 0,
      id,
    );
    return stripEmbedding(db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as MemoryRow);
  });
  app.delete("/api/memories/:id", async (req) => {
    db.prepare("DELETE FROM memories WHERE id = ?").run(Number((req.params as any).id));
    return { ok: true };
  });
  app.get("/api/memories/export", async (req, reply) => {
    const q = req.query as any;
    const rows = (q.scope === "shared"
      ? db.prepare("SELECT * FROM memories WHERE scope = 'shared' ORDER BY id").all()
      : db.prepare("SELECT * FROM memories WHERE profile_id = ? ORDER BY id").all(Number(q.profileId))) as MemoryRow[];
    reply.header("Content-Disposition", `attachment; filename="memories-${q.scope === "shared" ? "shared" : q.profileId}.json"`);
    return rows.map(stripEmbedding);
  });

  // ---- direct messages
  app.get("/api/profiles/:id/dm", async (req) => {
    return (db.prepare("SELECT * FROM dm_messages WHERE profile_id = ? ORDER BY id DESC LIMIT 200").all(Number((req.params as any).id)) as any[]).reverse();
  });
  app.post("/api/profiles/:id/dm", async (req) => {
    const id = Number((req.params as any).id);
    existing(id);
    const content = String((req.body as any)?.content ?? "").trim();
    if (!content) throw new HttpError(400, "content is required");
    const info = db.prepare("INSERT INTO dm_messages (profile_id, sender, content) VALUES (?, 'user', ?)").run(id, content);
    const row = db.prepare("SELECT * FROM dm_messages WHERE id = ?").get(info.lastInsertRowid);
    bus.publish({ channel: "dm", profileId: id, payload: row });
    mgr.wake(id);
    return row;
  });

  // ---- chatroom
  app.get("/api/chat", async (req) => {
    const q = req.query as any;
    const limit = Math.min(500, Number(q.limit) || 200);
    if (q.before) return (db.prepare("SELECT * FROM chat_messages WHERE room = 'lobby' AND id < ? ORDER BY id DESC LIMIT ?").all(Number(q.before), limit) as any[]).reverse();
    return (db.prepare("SELECT * FROM chat_messages WHERE room = 'lobby' ORDER BY id DESC LIMIT ?").all(limit) as any[]).reverse();
  });
  app.post("/api/chat", async (req) => {
    const content = String((req.body as any)?.content ?? "").trim();
    if (!content) throw new HttpError(400, "content is required");
    const row = postChat(db, { type: "user", profileId: null, name: "Operator" }, content);
    mgr.handleChatPost(row.id);
    return row;
  });

  // ---- web monitoring
  app.get("/api/web", async (req) => {
    const q = req.query as any;
    const where: string[] = [];
    const args: any[] = [];
    if (q.profileId) (where.push("profile_id = ?"), args.push(Number(q.profileId)));
    if (q.domain) (where.push("domain = ?"), args.push(String(q.domain)));
    if (q.before) (where.push("id < ?"), args.push(Number(q.before)));
    if (q.blocked === "1") where.push("blocked = 1");
    const limit = Math.min(1000, Number(q.limit) || 200);
    return db.prepare(`SELECT * FROM web_requests ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`).all(...args, limit);
  });
  app.get("/api/web/stats", async (req) => {
    const q = req.query as any;
    const pf = q.profileId ? "AND profile_id = " + Number(q.profileId) : "";
    return {
      topDomains: db.prepare(`SELECT domain, COUNT(*) AS count, SUM(COALESCE(bytes,0)) AS bytes, MAX(created_at) AS last FROM web_requests WHERE 1=1 ${pf} GROUP BY domain ORDER BY count DESC LIMIT 25`).all(),
      perAgent: db.prepare(`SELECT p.id, p.name, p.color, COUNT(w.id) AS count, SUM(w.blocked) AS blocked FROM profiles p LEFT JOIN web_requests w ON w.profile_id = p.id AND w.created_at >= datetime('now','-1 day') GROUP BY p.id ORDER BY count DESC`).all(),
      last24h: (db.prepare(`SELECT COUNT(*) AS c FROM web_requests WHERE created_at >= datetime('now','-1 day') ${pf}`).get() as any).c,
    };
  });

  app.get("/api/overview", async () => ({
    agents: (db.prepare("SELECT COUNT(*) AS c FROM profiles WHERE archived_at IS NULL").get() as any).c,
    archived: (db.prepare("SELECT COUNT(*) AS c FROM profiles WHERE archived_at IS NOT NULL").get() as any).c,
    running: mgr.runningNames().length,
    memories: (db.prepare("SELECT COUNT(*) AS c FROM memories").get() as any).c,
    sharedMemories: (db.prepare("SELECT COUNT(*) AS c FROM memories WHERE scope = 'shared'").get() as any).c,
    tokensToday: (db.prepare("SELECT COALESCE(SUM(tokens_in + tokens_out),0) AS t FROM ticks WHERE started_at >= date('now')").get() as any).t,
    webToday: (db.prepare("SELECT COUNT(*) AS c FROM web_requests WHERE created_at >= date('now')").get() as any).c,
    rokosConfigured: !!getSettings(db).rokosCarnivalUrl,
    providerConfigured: !!getSettings(db).providers.freellmapi.apiKey || !!getSettings(db).providers.openrouter.apiKey,
  }));

  // ---- browser views
  app.get("/api/screens/latest", async () => {
    const ids = (db.prepare("SELECT id FROM profiles").all() as { id: number }[]).map((r) => r.id);
    return { available: browserAvailable(), frames: ids.map((id) => latestFrame(id)).filter(Boolean) };
  });
  app.get("/api/screens/:id/:file", async (req, reply) => {
    const { id, file } = req.params as any;
    const p = screenshotPath(Number(id), String(file));
    if (!p) throw new HttpError(404, "not found");
    reply.header("Cache-Control", "private, max-age=86400").type("image/jpeg");
    return fs.createReadStream(p);
  });

  registerAbilityRoutes(app, db);

  // ---- live updates
  app.get("/ws", { websocket: true }, (socket) => {
    // Screen frames are heavy, so each socket says which agents' screens it wants:
    // {"screens": "all"} for the grid (throttled), {"screens": [id]} for one agent, or {"screens": []}.
    let screens: "all" | Set<number> = new Set();
    let focus: number | null = null;
    const lastFrame = new Map<number, number>();
    const trailing = new Map<number, NodeJS.Timeout>();
    socket.on("message", (raw: Buffer) => {
      try {
        const m = JSON.parse(String(raw));
        if (m.screens === "all") screens = "all";
        else if (Array.isArray(m.screens)) screens = new Set(m.screens.map(Number));
        focus = m.focus == null ? null : Number(m.focus);
      } catch {}
    });
    const send = (m: BusMessage) => {
      if (socket.readyState !== 1) return;
      if (m.channel === "screen") {
        const id = Number(m.profileId);
        const focused = (screens !== "all" && screens.has(id)) || focus === id;
        if (!focused && screens !== "all") return;
        const gap = focused ? 250 : 1200;
        const wait = gap - (Date.now() - (lastFrame.get(id) ?? 0));
        if (m.payload && wait > 0) {
          // Throttled: send whatever the newest frame is once the gap passes, so the view never goes stale.
          if (!trailing.has(id))
            trailing.set(
              id,
              setTimeout(() => {
                trailing.delete(id);
                const f = latestFrame(id);
                if (f && socket.readyState === 1) {
                  lastFrame.set(id, Date.now());
                  socket.send(JSON.stringify({ channel: "screen", profileId: id, payload: f }));
                }
              }, wait),
            );
          return;
        }
        lastFrame.set(id, Date.now());
      }
      socket.send(JSON.stringify(m));
    };
    bus.on("message", send);
    socket.on("close", () => {
      bus.off("message", send);
      trailing.forEach((t) => clearTimeout(t));
    });
  });
}

/** Everything on disk that belongs to one agent: its workspace, browser cookies and screenshots. */
function removeAgentFiles(id: number) {
  for (const p of [
    path.join(config.dataDir, "workspaces", String(id)),
    path.join(config.dataDir, "screens", String(id)),
    path.join(config.dataDir, "browser", `${id}.json`),
  ])
    fs.rmSync(p, { recursive: true, force: true });
}

function sameOrigin(origin: string, host: string | undefined): boolean {
  try {
    return !!host && new URL(origin).host === host;
  } catch {
    return false;
  }
}

function ftsSafe(q: string): string {
  const words = q.match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.length ? words.map((w) => `"${w}"*`).join(" ") : '""';
}
