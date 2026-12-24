import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { SCHEMA_MIGRATIONS } from "../src/brain/migrations.js";

/** The other tests run in a deployment that speaks Turkish (vitest.config.ts); these say whom it answers in what. */
const TURKISH = /[çğışöüÇĞİŞÖÜ]/;
const headers = (lang?: string): Record<string, string> => ({
  Authorization: "Bearer test-brain-secret-key",
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  ...(lang ? { "X-Agent-Brain-Lang": lang } : {})
});
const send = async (path: string, body: unknown, lang?: string, method = "POST") =>
  (await exports.default.fetch(`http://example.com/${path}`, { method, headers: headers(lang), body: JSON.stringify(body) })).text();
const start = (project: string, session_id: string, lang?: string) => send(`hooks/${project}/session-start`, { session_id, environment: "local" }, lang);
const tools = (project: string, lang?: string) => send(`mcp/${project}`, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, lang);
const config = (projectId: string, language?: "tr" | "en") => ({
  projectId, defaultBranch: "main", workerUrl: "https://brain.test", lanes: [{ id: "web", paths: ["**"], testCommand: "npm test" }], ...(language ? { language } : {})
});

describe("the language of an answer", () => {
  it("is the one the request asks for", async () => {
    expect(await start("lang-ask", "s-tr", "tr")).toMatch(/Ortak Hafıza Protokolü/);
    const en = await start("lang-ask", "s-en", "en");
    expect(en).toContain("s-en");
    expect(en).not.toMatch(TURKISH);
  });

  it("does not mix when requests in both languages run at once", async () => {
    const asked = Array.from({ length: 12 }, (_, i) => (i % 2 ? "tr" : "en"));
    const got = await Promise.all(asked.map((l, i) => start("lang-both", `s-${i}`, l)));
    expect(got.map((t) => (/Ortak Hafıza Protokolü/.test(t) ? "tr" : "en"))).toEqual(asked);
  });

  it("is that of the project when the request names none", async () => {
    const put = await send("api/lang-project/config", config("lang-project", "en"), undefined, "PUT");
    expect(put).toContain("\"ok\":true");
    expect(await start("lang-project", "s-1")).not.toMatch(TURKISH);
    expect(await tools("lang-project")).not.toMatch(TURKISH);
    expect(await tools("lang-nobody-chose")).toMatch(TURKISH);
  });

  it("covers every tool, its answers and its errors", async () => {
    const list = await tools("lang-tools", "en");
    expect(list).toContain("ask_agent");
    expect(list).not.toMatch(TURKISH);
    const call = (name: string, args: object) => send("mcp/lang-tools", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, "en");
    for (const [name, args] of [
      ["get_radar", {}],
      ["claim_symbols", {}],
      ["resume_task", { task_id: "none", new_session_id: "s" }],
      ["memory_save", { category: "pitfall", content: "x" }],
      ["override_claim", { file_path: "a.ts", reason: "r" }],
      ["ask_agent", { question: "q" }]
    ] as const) expect(await call(name, args), name).not.toMatch(TURKISH);
    expect(await send("api/lang-tools/landing/acquire", { lane_id: 5 }, "en")).not.toMatch(TURKISH);
  });

  it("stays Turkish for a project from before there was a choice, until its owner makes one", async () => {
    const stub = env.PROJECT_BRAIN.getByName("lang-old");
    await start("lang-old", "s-1", "en");
    expect(await stub.language()).toBeNull();
    await runInDurableObject(stub, (_o, s) => SCHEMA_MIGRATIONS.find((m) => m.version === 37)!.up({ sql: s.storage.sql } as never));
    expect(await stub.language()).toBe("tr");
    await send("api/lang-old/config", config("lang-old", "en"), undefined, "PUT");
    expect(await stub.language()).toBe("en");
  });

  it("can be set with the agent key, which may change nothing else", async () => {
    const put = async (c: object) => JSON.parse(await send("api/lang-key/config", c, undefined, "PUT"));
    await put(config("lang-key"));
    // A project that gets its language from `init` must not be told at every landing that its settings differ.
    expect(await put(config("lang-key", "tr"))).toMatchObject({ ok: true, config: { language: "tr" } });
    expect(await put(config("lang-key", "en"))).toMatchObject({ ok: true, config: { language: "en" } });
    expect(await start("lang-key", "s-1")).not.toMatch(TURKISH);
    // A branch or a command from before there was a choice says nothing about it, and takes nothing back.
    expect(await put(config("lang-key"))).toMatchObject({ ok: true, config: { language: "en" } });
    expect(await put({ ...config("lang-key", "tr"), leaseTtlSeconds: 5000 })).toMatchObject({ ok: false, code: "admin_required" });
    expect(await env.PROJECT_BRAIN.getByName("lang-key").language()).toBe("en");
  });
});
