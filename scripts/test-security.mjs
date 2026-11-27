import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker/index.js";
import { verifyTurnstileToken } from "../worker/turnstile.js";

const ORIGIN = "https://portfolio.example";
const env = {
  ALLOWED_ORIGINS: ORIGIN,
  TURNSTILE_REQUIRED: "true",
  TURNSTILE_SECRET_KEY: "test-secret",
};

function post(path, body, headers = {}) {
  return new Request(`https://chat.example${path}`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
    body,
    duplex: "half",
  });
}

test("both routes cap streamed UTF-8 bodies by byte length", async () => {
  const encoder = new TextEncoder();
  for (const [path, limit, code] of [
    ["/api/chat", 25_000, "request_too_large"],
    ["/api/events", 6_000, "event_request_too_large"],
  ]) {
    const bytes = encoder.encode(`"${"é".repeat(limit / 2)}"`);
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, limit - 1));
        controller.enqueue(bytes.subarray(limit - 1));
      },
      cancel() {
        cancelled = true;
      },
    });

    const response = await worker.fetch(post(path, body), env);
    assert.equal(response.status, 413);
    assert.equal((await response.json()).error.code, code);
    assert.equal(cancelled, true);
  }
});

test("analytics preserves a multibyte character split between chunks", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const encoder = new TextEncoder();
  const prefix = encoder.encode('{"event":"open","metadata":{"pagePath":"/');
  const [first, second] = encoder.encode("é");
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(prefix);
      controller.enqueue(Uint8Array.of(first));
      controller.enqueue(Uint8Array.of(second));
      controller.enqueue(encoder.encode('"}}'));
      controller.close();
    },
  });

  const response = await worker.fetch(post("/api/events", body), env);
  assert.equal(response.status, 202);
  assert.equal(JSON.parse(log.mock.calls[0].arguments[0]).pagePath, "/é");
});

test("both rate limits run before the request body is consumed", async () => {
  const requests = [];
  const limit = (route) => ({
    async limit({ key }) {
      requests.push([route, key]);
      return { success: false };
    },
  });
  const rateLimitedEnv = {
    ...env,
    CHAT_RATE_LIMITER: limit("chat"),
    EVENTS_RATE_LIMITER: limit("events"),
  };

  for (const path of ["/api/chat", "/api/events"]) {
    const request = post(path, '{"metadata":{"source":"client-supplied"}}', {
      "cf-connecting-ip": "192.0.2.1",
      "x-forwarded-for": "192.0.2.2",
    });
    const response = await worker.fetch(request, rateLimitedEnv);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "60");
    assert.equal(request.bodyUsed, false);
  }
  assert.deepEqual(requests, [["chat", "192.0.2.1"], ["events", "192.0.2.1"]]);
});

test("Turnstile requires the portfolio hostname and chat action", async (t) => {
  const verification = {
    success: true,
    hostname: "portfolio.example",
    action: "portfolio_chat",
  };
  t.mock.method(globalThis, "fetch", async () => Response.json(verification));
  const verify = () => verifyTurnstileToken({
    request: post("/api/chat", "{}"),
    token: "test-token",
    env,
  });

  assert.equal((await verify()).ok, true);
  verification.hostname = "other.example";
  assert.equal((await verify()).code, "turnstile_context_mismatch");
  verification.hostname = "portfolio.example";
  verification.action = "";
  assert.equal((await verify()).code, "turnstile_context_mismatch");
});
