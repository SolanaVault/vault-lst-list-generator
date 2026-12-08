import assert from "node:assert/strict";
import test from "node:test";

import { DuneQueryError, fetchDuneResults } from "./dune";

const EXPECTED_URL =
  "https://api.dune.com/api/v1/query/5304965/results?limit=1000&sort_by=block_slot+desc";

const jsonResponse = (status: number, body: string) =>
  new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  });

const htmlResponse = (status: number, body: string) =>
  new Response(body, {
    status,
    headers: { "content-type": "text/html" },
  });

const VALID_PAYLOAD = JSON.stringify({
  result: { rows: [{ block_slot: 10, vlp_7_days_apy: 0.07 }] },
  next_uri: null,
  next_offset: 0,
});

type StubBody = (attempt: number) => Response;

// Replace global.fetch for the duration of one test, recording every call so
// each assertion can pin down the URL, the api-key header, and how many times
// the retry loop actually fired. Tiny backoffMs + a fixed 0.5 draw keep the
// suite off the wall clock (0.5 is computeBackoffMs's jitter-neutral midpoint).
const withFetchStub = async (
  respond: StubBody,
  run: (attempts: () => number, calls: () => RequestCall[]) => Promise<void>
): Promise<void> => {
  const calls: RequestCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any) => {
    calls.push({
      url: String(input),
      headers: { ...(init?.headers as Record<string, string>) },
    });
    return respond(calls.length);
  }) as typeof globalThis.fetch;
  try {
    await run(() => calls.length, () => calls);
  } finally {
    globalThis.fetch = original;
  }
};

type RequestCall = { url: string; headers: Record<string, string> };

const baseOptions = {
  apiKey: "test-key",
  backoffMs: 1,
  random: () => 0.5,
};

test("returns the parsed payload and sends the Dune api key + url", async () => {
  await withFetchStub(() => jsonResponse(200, VALID_PAYLOAD), async (attempts, calls) => {
    const body = await fetchDuneResults(
      5304965,
      "limit=1000&sort_by=block_slot+desc",
      baseOptions
    );
    assert.deepEqual(body.result.rows[0].symbol ?? body.result.rows[0].vlp_7_days_apy, 0.07);
    assert.equal(attempts(), 1);
    assert.equal(calls()[0].url, EXPECTED_URL);
    assert.equal(calls()[0].headers["x-dune-api-key"], "test-key");
    assert.equal(calls()[0].headers.accept, "application/json");
  });
});

test("reads the key from DUNE_API_KEY when no option is passed", async () => {
  const saved = process.env.DUNE_API_KEY;
  process.env.DUNE_API_KEY = "from-env";
  try {
    await withFetchStub(() => jsonResponse(200, VALID_PAYLOAD), async (attempts, calls) => {
      await fetchDuneResults(5304965, "limit=1000", {
        backoffMs: 1,
        random: () => 0.5,
      });
      assert.equal(calls()[0].headers["x-dune-api-key"], "from-env");
      assert.equal(attempts(), 1);
    });
  } finally {
    if (saved === undefined) delete process.env.DUNE_API_KEY;
    else process.env.DUNE_API_KEY = saved;
  }
});

test("refuses to query and never hits the network when the key is missing", async () => {
  const saved = process.env.DUNE_API_KEY;
  delete process.env.DUNE_API_KEY;
  try {
    await withFetchStub(() => jsonResponse(200, VALID_PAYLOAD), async (attempts) => {
      await assert.rejects(
        fetchDuneResults(5304965, "limit=1000", { backoffMs: 1, random: () => 0.5 }),
        (error: unknown) =>
          error instanceof DuneQueryError &&
          error.status === null &&
          /DUNE_API_KEY/.test(error.message)
      );
      // Config error, not a blip: zero attempts, so the alert is instant.
      assert.equal(attempts(), 0);
    });
  } finally {
    if (saved === undefined) delete process.env.DUNE_API_KEY;
    else process.env.DUNE_API_KEY = saved;
  }
});

test("retries non-2xx responses until Dune recovers", async () => {
  await withFetchStub(
    (attempt) =>
      attempt < 3 ? jsonResponse(503, '{"error":"try later"}') : jsonResponse(200, VALID_PAYLOAD),
    async (attempts) => {
      const body = await fetchDuneResults(5304965, "limit=1000", { ...baseOptions, attempts: 3 });
      assert.ok(body.result.rows.length === 1);
      assert.equal(attempts(), 3);
    }
  );
});

test("retries the load-balancer 'upstream request timeout' text page", async () => {
  // The exact regression body: a non-JSON text page riding on a 5xx (and, in
  // the real run, one that the gateway served after ~5 minutes). Old code threw
  // `SyntaxError: Unexpected token 'u', "upstream r"...`; now it retries.
  await withFetchStub(
    (attempt) =>
      attempt < 2
        ? htmlResponse(504, "upstream request timeout")
        : jsonResponse(200, VALID_PAYLOAD),
    async (attempts) => {
      const body = await fetchDuneResults(5304965, "limit=1000", { ...baseOptions, attempts: 3 });
      assert.ok(body.result.rows.length === 1);
      assert.equal(attempts(), 2);
    }
  );
});

test("retries an HTTP 200 {\"error\":...} envelope instead of calling it empty", async () => {
  // The other half of run 48025686826: query 5304965 served HTTP 200
  // {"error":"internal error"}, which the old code mislabelled "returned no
  // results" without retrying. Now it is a retryable transient.
  await withFetchStub(
    (attempt) =>
      attempt < 2
        ? jsonResponse(200, '{"error":"internal error","error_type":"internal"}')
        : jsonResponse(200, VALID_PAYLOAD),
    async (attempts) => {
      const body = await fetchDuneResults(5304965, "limit=1000", { ...baseOptions, attempts: 3 });
      assert.ok(body.result.rows.length === 1);
      assert.equal(attempts(), 2);
    }
  );
});

test("retries a 200 whose body is not JSON at all", async () => {
  await withFetchStub(
    (attempt) =>
      attempt < 2 ? htmlResponse(200, "<html>gateway hiccup</html>") : jsonResponse(200, VALID_PAYLOAD),
    async (attempts) => {
      const body = await fetchDuneResults(5304965, "limit=1000", { ...baseOptions, attempts: 3 });
      assert.ok(body.result.rows.length === 1);
      assert.equal(attempts(), 2);
    }
  );
});

test("still fails loudly (DuneQueryError) once the budget is spent", async () => {
  // A genuinely-down Dune must NOT be swallowed into a green run: the loop must
  // exhaust the budget and throw with the last status/body attached.
  await withFetchStub(
    () => jsonResponse(500, '{"error":"boom"}'),
    async (attempts) => {
      await assert.rejects(
        fetchDuneResults(5304965, "limit=1000", { ...baseOptions, attempts: 3 }),
        (error: unknown) =>
          error instanceof DuneQueryError &&
          error.status === 500 &&
          (error.body as { error?: string }).error === "boom"
      );
      assert.equal(attempts(), 3);
    }
  );
});

test("a persistent 200 error envelope exhausts the budget and throws", async () => {
  await withFetchStub(
    () => jsonResponse(200, '{"error":"internal error"}'),
    async (attempts) => {
      await assert.rejects(
        fetchDuneResults(5304965, "limit=1000", { ...baseOptions, attempts: 3 }),
        (error: unknown) =>
          error instanceof DuneQueryError &&
          error.status === 200 &&
          (error.body as { error?: string }).error === "internal error"
      );
      assert.equal(attempts(), 3);
    }
  );
});

test("does NOT retry an auth failure — a revoked key alerts immediately", async () => {
  await withFetchStub(
    () => jsonResponse(401, '{"error":"invalid API key","error_type":"unauthorized"}'),
    async (attempts) => {
      await assert.rejects(
        fetchDuneResults(5304965, "limit=1000", { ...baseOptions, attempts: 5 }),
        (error: unknown) => error instanceof DuneQueryError && error.status === 401
      );
      assert.equal(attempts(), 1);
    }
  );
});

test("returns a clean HTTP 200 empty result un-retried (caller decides)", async () => {
  // A well-formed response with a `result` payload (even if rows are empty) is
  // NOT a transport failure: the helper hands it back once and the caller makes
  // the "no rows" call, so a legitimately-empty query never burns the budget.
  await withFetchStub(
    () => jsonResponse(200, '{"result":{"rows":[]}}'),
    async (attempts) => {
      const body = await fetchDuneResults(5304965, "limit=1000", { ...baseOptions, attempts: 4 });
      assert.deepEqual(body.result, { rows: [] });
      assert.equal(attempts(), 1);
    }
  );
});

test("uses the wider DUNE backoff schedule (not metricsFetch's default) with no options", async () => {
  // Regression guard: fetchDuneResults must NOT hand computeBackoffMs undefined
  // backoff params, or it silently drops to metricsFetch's 500ms-base/4s-cap
  // window — the too-short schedule this file was written to widen. Drives the
  // DEFAULT options path (no backoffMs passed) with a down-stream 500 and
  // captures the real sleep durations.
  await withFetchStub(
    () => jsonResponse(500, '{"error":"boom"}'),
    async (attempts) => {
      const sleeps: number[] = [];
      const original = global.setTimeout;
      global.setTimeout = ((callback: (...a: any[]) => void, ms?: number, ...args: any[]) => {
        sleeps.push(ms ?? 0);
        return original(callback, 0, ...args);
      }) as unknown as typeof global.setTimeout;
      try {
        await assert.rejects(
          fetchDuneResults(5304965, "limit=1000", { apiKey: "test-key", random: () => 0.5, attempts: 4 }),
          (error: unknown) => error instanceof DuneQueryError && error.status === 500
        );
      } finally {
        global.setTimeout = original;
      }
      // 4 attempts => sleeps before retries 2,3,4 (indices 1,2,3). Dune base
      // 3000 doubling with a jitter-neutral 0.5 draw: 3000, 6000, 12000, none
      // yet at the 30000 cap. If the metrics 500ms default leaked in this would
      // read [500,1000,2000] and fail.
      assert.deepEqual(sleeps, [3000, 6000, 12000]);
      assert.equal(attempts(), 4);
    }
  );
});
