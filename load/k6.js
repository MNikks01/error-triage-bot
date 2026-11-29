// k6 run -e BASE_URL=http://localhost:3000 -e SENTRY_CLIENT_SECRET=... -e API_KEY=etb_... load/k6.js
import http from "k6/http";
import crypto from "k6/crypto";
import { check, sleep } from "k6";

const BASE = __ENV.BASE_URL || "http://localhost:3000";
const SECRET = __ENV.SENTRY_CLIENT_SECRET;

export const options = {
  scenarios: {
    webhooks: { executor: "constant-arrival-rate", exec: "webhook", rate: 100, timeUnit: "1s", duration: "40s", preAllocatedVUs: 50 },
    readers: { executor: "constant-vus", exec: "read", vus: 10, duration: "40s" },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    "http_req_duration{scenario:webhooks}": ["p(95)<200"],
    "http_req_duration{scenario:readers}": ["p(95)<300"],
  },
};

// 6 errors thrown from 5 call sites by 500 users: exercises fingerprint joins, embedding merges and new issues.
const MESSAGES = [
  "Cannot read properties of undefined (reading 'id')",
  "Cannot read properties of null (reading 'addEventListener')",
  "x.map is not a function",
  "Failed to fetch",
  "ChunkLoadError: Loading chunk 42 failed",
  "ResizeObserver loop completed with undelivered notifications",
];
const FUNCS = ["renderCart", "CheckoutPage", "useSession", "applyCoupon", "Header"];

function payload() {
  const m = MESSAGES[Math.floor(Math.random() * MESSAGES.length)];
  const fn = FUNCS[Math.floor(Math.random() * FUNCS.length)];
  return JSON.stringify({
    action: "created",
    data: {
      error: {
        event_id: hex(crypto.randomBytes(16)),
        project: "web-app",
        exception: {
          values: [
            {
              type: "TypeError",
              value: m,
              stacktrace: { frames: [{ filename: "https://cdn.acme.com/static/js/main.3f2a91bc.chunk.js", function: fn, in_app: true }] },
            },
          ],
        },
        user: { id: `u${Math.floor(Math.random() * 500)}` },
        contexts: { browser: { name: "Chrome", version: "131" } },
      },
    },
  });
}

function hex(buf) {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function webhook() {
  const body = payload();
  const res = http.post(`${BASE}/webhooks/sentry`, body, {
    headers: {
      "content-type": "application/json",
      "sentry-hook-resource": "error",
      "sentry-hook-signature": crypto.hmac("sha256", SECRET, body, "hex"),
    },
  });
  check(res, { "webhook 202": (r) => r.status === 202 });
}

export function read() {
  const res = http.get(`${BASE}/v1/issues?windowHours=24&limit=20`, { headers: { authorization: `Bearer ${__ENV.API_KEY}` } });
  check(res, { "issues 200": (r) => r.status === 200 });
  sleep(0.5);
}
