import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import websocket from "@fastify/websocket";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { openDb } from "./db.js";
import { defaultSettings, resetSettingsCache } from "./settings.js";
import { AGENT_HEADER, checkUrl, guardedFetch, isPrivateIp, writeAllowed } from "./web.js";
import { registerRoutes } from "./routes.js";
import { AgentManager } from "./runtime.js";
import { basePrompt } from "./prompts.js";

const settings = { ...defaultSettings(), rokosCarnivalUrl: "http://rokos.example:4242", embeddings: { enabled: false, provider: "freellmapi" as const, model: "" } };
const ctx = (over: object = {}) => ({ db: openDb(":memory:"), settings, profileId: 0, tickId: null, webEnabled: true, allowDomains: [], blockDomains: [], ...over });

describe("private addresses", () => {
  it("catches the ranges and spellings agents could use to reach the local network", () => {
    for (const ip of ["10.1.2.3", "127.0.0.1", "169.254.169.254", "100.100.1.1", "198.18.0.1", "0.0.0.0", "224.0.0.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::a00:1"])
      expect(isPrivateIp(ip), ip).toBe(true);
    for (const ip of ["93.184.216.34", "76.13.106.218", "2606:4700::1111"]) expect(isPrivateIp(ip), ip).toBe(false);
  });
});

describe("read-only web outside Roko's", () => {
  it("lets agents read anywhere but send data only to Roko's host (every port) and listed hosts", async () => {
    expect(writeAllowed(settings, new URL("http://rokos.example:3005/blog"))).toBe(true);
    expect(writeAllowed(settings, new URL("https://example.org/form"))).toBe(false);
    expect(writeAllowed({ ...settings, interactiveHosts: ["example.org"] }, new URL("https://www.example.org/"))).toBe(true);
    expect(writeAllowed({ ...settings, openWebWrites: true }, new URL("https://example.org/"))).toBe(true);
    const c = ctx();
    expect(await checkUrl(c, new URL("https://93.184.216.34/"), "POST")).toMatch(/read-only/);
    expect(await checkUrl(c, new URL("https://93.184.216.34/"), "GET")).toBeNull();
  });

  it("refuses and logs a POST from http_request without touching the network", async () => {
    const c = ctx();
    c.db.prepare("INSERT INTO profiles (id, name) VALUES (0, 'T')").run();
    const r = await guardedFetch(c, "http_request", "https://93.184.216.34/signup", { method: "POST", body: "a=1" });
    expect(r.error).toMatch(/read-only/);
    expect((c.db.prepare("SELECT blocked, method FROM web_requests").get() as any)).toEqual({ blocked: 1, method: "POST" });
  });

  it("tells agents the rule in their environment prompt", () => {
    const p = basePrompt(settings, { name: "Min", system_prompt: "", shared_memory: 0, web_enabled: 1 }, []);
    expect(p).toContain("read-only for you");
    expect(basePrompt({ ...settings, openWebWrites: true }, { name: "Min", system_prompt: "", shared_memory: 0, web_enabled: 1 }, [])).not.toContain("read-only");
  });
});

describe("agents can't drive the harness", () => {
  it("marks every agent request, even when the agent sets the header itself", async () => {
    const seen: (string | string[] | undefined)[] = [];
    const srv = http.createServer((req, res) => (seen.push(req.headers[AGENT_HEADER]), res.end("ok")));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    const c = ctx({ settings: { ...settings, privateHostAllowlist: ["127.0.0.1"] } });
    c.db.prepare("INSERT INTO profiles (id, name) VALUES (0, 'T')").run();
    await guardedFetch(c, "web_fetch", `http://127.0.0.1:${port}/`, { headers: { "X-Freetime-Agent": "" } });
    srv.close();
    expect(seen).toEqual(["1"]);
  });
});

describe("routes", () => {
  async function app() {
    resetSettingsCache();
    const db = openDb(":memory:");
    const a = Fastify();
    await a.register(cookie);
    await a.register(websocket);
    registerRoutes(a, db, new AgentManager(db));
    return a;
  }

  it("refuses requests that come from an agent", async () => {
    const a = await app();
    const r = await a.inject({ method: "GET", url: "/api/profiles", headers: { [AGENT_HEADER]: "1" } });
    expect(r.statusCode).toBe(403);
    expect(r.headers["x-frame-options"]).toBe("DENY");
  });

  it("archives by default, restores, and deletes for good only once archived", async () => {
    const a = await app();
    const id = (await a.inject({ method: "POST", url: "/api/profiles", payload: { name: "Moss" } })).json().id;
    expect((await a.inject({ method: "DELETE", url: `/api/profiles/${id}?permanent=1` })).statusCode).toBe(409);
    const archived = (await a.inject({ method: "DELETE", url: `/api/profiles/${id}` })).json();
    expect(archived.archived_at).toBeTruthy();
    expect((await a.inject({ method: "GET", url: "/api/profiles" })).json()).toEqual([]);
    expect((await a.inject({ method: "GET", url: "/api/profiles?archived=1" })).json()).toHaveLength(1);
    expect((await a.inject({ method: "POST", url: `/api/profiles/${id}/start` })).statusCode).toBe(409);
    expect((await a.inject({ method: "POST", url: `/api/profiles/${id}/restore` })).json().archived_at).toBeNull();
    await a.inject({ method: "POST", url: `/api/profiles/${id}/archive` });
    expect((await a.inject({ method: "DELETE", url: `/api/profiles/${id}?permanent=1` })).json()).toEqual({ ok: true });
    expect((await a.inject({ method: "GET", url: `/api/profiles/${id}` })).statusCode).toBe(404);
  });

  it("rejects a rest range that's upside down and unknown agents", async () => {
    const a = await app();
    const id = (await a.inject({ method: "POST", url: "/api/profiles", payload: { name: "Tide" } })).json().id;
    expect((await a.inject({ method: "PUT", url: `/api/profiles/${id}`, payload: { min_rest_minutes: 90 } })).statusCode).toBe(400);
    expect((await a.inject({ method: "POST", url: `/api/profiles/999/dm`, payload: { content: "hi" } })).statusCode).toBe(404);
  });
});
