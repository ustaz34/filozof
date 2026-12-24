import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const KEY = "ab".repeat(16);
const call = async (method: string, p: string, key: string, body?: object, token = "test-brain-secret-key") => {
  const res = await exports.default.fetch(`http://example.com/api/${p}/test-records/${key}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  return { status: res.status, json: await res.json<Record<string, any>>() };
};
const put = (p: string, key: string, payload: string, full_at: number) => call("PUT", p, key, { payload, full_at, session_id: "s" });
const payloadOf = async (p: string, key: string) => (await call("GET", p, key)).json.record?.payload;

describe("shared test records", () => {
  it("gives back what the latest full run left; an older one does not replace it", async () => {
    const p = "tr-latest";
    expect((await call("GET", p, KEY)).json).toEqual({ ok: true, record: null });
    expect((await put(p, KEY, "QQ==", 2000)).json).toEqual({ ok: true, kept: true });
    expect((await put(p, KEY, "Qg==", 1000)).json.kept).toBe(false);
    expect(await payloadOf(p, KEY)).toBe("QQ==");
    // The same full run, updated by a later landing.
    expect((await put(p, KEY, "Qw==", 2000)).json.kept).toBe(true);
    expect(await payloadOf(p, KEY)).toBe("Qw==");
    expect(await payloadOf("tr-other", KEY)).toBeUndefined();
  }, 30_000); // the first request opens the Durable Object cold

  it("a clock that runs ahead does not keep the others out", async () => {
    const p = "tr-clock";
    await put(p, KEY, "QQ==", Date.now() + 9e9);
    await new Promise((r) => setTimeout(r, 5));
    expect((await put(p, KEY, "Qg==", Date.now() + 1000)).json.kept).toBe(true);
  });

  it("keeps a few keys, refuses what is not a record and who has no key", async () => {
    const p = "tr-form";
    const key = (i: number) => String(i).repeat(32);
    for (let i = 0; i < 8; i++) {
      await put(p, key(i), "QQ==", 1);
      await new Promise((r) => setTimeout(r, 2));
    }
    expect([await payloadOf(p, key(0)), await payloadOf(p, key(1)), await payloadOf(p, key(2))]).toEqual([undefined, undefined, "QQ=="]);
    expect((await put(p, "../x", "QQ==", 1)).status).toBeGreaterThanOrEqual(400);
    expect((await put(p, KEY, "a b", 1)).status).toBe(400);
    expect((await put(p, KEY, "A".repeat(1_900_001), 1)).status).toBe(413);
    expect((await call("GET", p, KEY, undefined, "yanlis")).status).toBe(401);
  });
});
