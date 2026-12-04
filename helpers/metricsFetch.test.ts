import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import http from "node:http";
import test from "node:test";

import {
  computeBackoffMs,
  FetchJsonError,
  fetchJsonWithRetry,
  isVoteNotFound,
} from "./metricsFetch";
import { METADATA_USER_AGENT } from "./safeUrl";

const withServer = async (
  handler: (
    request: http.IncomingMessage,
    response: http.ServerResponse,
    attempt: number
  ) => void,
  run: (origin: string, attempts: () => number) => Promise<void>
): Promise<void> => {
  let calls = 0;
  const server = http.createServer((request, response) => {
    calls += 1;
    handler(request, response, calls);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`, () => calls);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};

test("returns parsed JSON and sends the crate's user-agent", async () => {
  let agent: string | undefined;
  await withServer(
    (request, response) => {
      agent = request.headers["user-agent"];
      response.setHeader("content-type", "application/json");
      response.end('{"epoch":1051}');
    },
    async (origin) => {
      const body = await fetchJsonWithRetry<{ epoch: number }>(origin);
      assert.deepEqual(body, { epoch: 1051 });
      assert.equal(agent, METADATA_USER_AGENT);
    }
  );
});

test("retries transient failures until the request succeeds", async () => {
  await withServer(
    (_request, response, attempt) => {
      if (attempt < 3) {
        response.writeHead(503);
        response.end('{"error":"try later"}');
        return;
      }
      response.end('{"ok":true}');
    },
    async (origin, attempts) => {
      const body = await fetchJsonWithRetry<{ ok: boolean }>(origin, {
        attempts: 3,
        backoffMs: 5,
      });
      assert.deepEqual(body, { ok: true });
      assert.equal(attempts(), 3);
    }
  );
});

test("gives up after the attempt budget and reports status and body", async () => {
  await withServer(
    (_request, response) => {
      response.writeHead(500);
      response.end('{"error":"boom"}');
    },
    async (origin, attempts) => {
      await assert.rejects(
        fetchJsonWithRetry(origin, { attempts: 2, backoffMs: 5 }),
        (error: unknown) =>
          error instanceof FetchJsonError &&
          error.status === 500 &&
          (error.body as { error?: string }).error === "boom"
      );
      assert.equal(attempts(), 2);
    }
  );
});

test("propagates the 502 vote-not-found signal after exactly one attempt", async () => {
  await withServer(
    (_request, response) => {
      response.writeHead(502);
      response.end('{"error":"vote account not found"}');
    },
    async (origin, attempts) => {
      await assert.rejects(
        fetchJsonWithRetry(origin, { attempts: 3, backoffMs: 5 }),
        (error: unknown) => isVoteNotFound(error)
      );
      // Permanent, expected state (§2.3): the retry loop must terminate
      // immediately instead of burning the budget on every run.
      assert.equal(attempts(), 1);
    }
  );
});

test("still retries a transient 500 the full attempt budget", async () => {
  await withServer(
    (_request, response) => {
      response.writeHead(500);
      response.end('{"error":"boom"}');
    },
    async (origin, attempts) => {
      await assert.rejects(
        fetchJsonWithRetry(origin, { attempts: 3, backoffMs: 5 }),
        (error: unknown) =>
          error instanceof FetchJsonError && error.status === 500
      );
      assert.equal(attempts(), 3);
    }
  );
});

test("rejects 200 responses that are not JSON", async () => {
  await withServer(
    (_request, response) => {
      response.setHeader("content-type", "text/html");
      response.end("<html>bad gateway</html>");
    },
    async (origin) => {
      await assert.rejects(
        fetchJsonWithRetry(origin, { attempts: 1 }),
        (error: unknown) =>
          error instanceof FetchJsonError &&
          error.status === 200 &&
          isVoteNotFound(error) === false
      );
    }
  );
});

test("computeBackoffMs doubles from the base and plateaus at the cap", () => {
  // random() === 0.5 is the jitter-neutral midpoint, so the result is the
  // nominal schedule exactly.
  const noJitter = { random: () => 0.5 };
  assert.deepEqual(
    [1, 2, 3, 4].map((attempt) => computeBackoffMs(attempt, noJitter)),
    [500, 1000, 2000, 4000]
  );
  // Past the cap the chain stops doubling instead of running away.
  assert.equal(computeBackoffMs(8, noJitter), 4000);
  // Overrides are honoured for both ends of the schedule.
  assert.deepEqual(
    [1, 2, 3].map((attempt) =>
      computeBackoffMs(attempt, { backoffMs: 100, maxBackoffMs: 150, random: () => 0.5 })
    ),
    [100, 150, 150]
  );
});

test("computeBackoffMs jitter stays inside +/-20% and never goes negative", () => {
  for (const value of [0, 0.001, 0.25, 0.5, 0.75, 0.999, 1]) {
    for (let attempt = 1; attempt <= 6; attempt++) {
      const nominal = Math.min(500 * 2 ** (attempt - 1), 4000);
      const delay = computeBackoffMs(attempt, { random: () => value });
      assert.ok(
        delay >= 0 && delay >= nominal * 0.8 && delay <= nominal * 1.2,
        `random ${value}, attempt ${attempt}: ${delay} outside ${nominal} +/-20%`
      );
    }
  }
  // The extremes really do move, so a stub that ignored `random` would fail.
  assert.equal(computeBackoffMs(1, { random: () => 0 }), 400);
  assert.equal(computeBackoffMs(1, { random: () => 1 }), 600);
});

test("computeBackoffMs never returns NaN or a negative sleep for bad input", () => {
  // A NaN reaching setTimeout would be treated as 0, i.e. the retry window
  // disappears exactly while the gateway is unhealthy. Every non-finite input
  // has to fall back to the schedule, so the result stays in [0, cap].
  const isBounded = (delay: number) =>
    Number.isFinite(delay) && delay >= 0 && delay <= 4000;

  for (const bad of [NaN, Infinity, -Infinity]) {
    for (const attempt of [1, 3]) {
      assert.ok(
        isBounded(computeBackoffMs(attempt, { random: () => bad })),
        `non-finite random ${bad}`
      );
      assert.ok(
        isBounded(computeBackoffMs(attempt, { backoffMs: bad, random: () => 0.5 })),
        `non-finite backoffMs ${bad}`
      );
      assert.ok(
        isBounded(computeBackoffMs(bad, { random: () => 0.5 })),
        `non-finite attempt ${bad}`
      );
      assert.ok(
        isBounded(computeBackoffMs(attempt, { maxBackoffMs: bad, random: () => 0.5 })),
        `non-finite maxBackoffMs ${bad}`
      );
    }
  }
  // Non-finite inputs fall back to the defaults, they do not merely clamp.
  assert.equal(
    computeBackoffMs(2, { backoffMs: NaN, maxBackoffMs: NaN, random: () => 0.5 }),
    1000
  );
  // A cap of 0 or below would collapse every sleep to nothing, so it is
  // treated as unset rather than honoured.
  for (const cap of [-1, -4000, 0]) {
    for (const value of [0, 0.5, 1]) {
      const delay = computeBackoffMs(1, { maxBackoffMs: cap, random: () => value });
      assert.ok(isBounded(delay), `maxBackoffMs ${cap}`);
    }
    assert.equal(computeBackoffMs(1, { maxBackoffMs: cap, random: () => 0.5 }), 500);
  }
  // A non-positive BASE collapses the schedule the same way: setTimeout(0)
  // is exactly the immediate-retry storm these guards exist to prevent, so
  // it reads as "unset" and falls back to the module default (this pins the
  // positiveOr leg that fetchWithRetry relies on for its own backoffMs).
  for (const base of [-1, -500, 0]) {
    assert.equal(
      computeBackoffMs(1, { backoffMs: base, random: () => 0.5 }),
      500,
      `backoffMs ${base} must fall back to the default`
    );
  }
});

test("retries a 502 that is not the vote-not-found marker the full default budget", async () => {
  await withServer(
    (_request, response) => {
      // The shape the gateway returns during a blip: 502 from the load
      // balancer, so no {"error":"vote account not found"} to key off.
      response.writeHead(502);
      response.end('{"error":"bad gateway"}');
    },
    async (origin, attempts) => {
      await assert.rejects(
        fetchJsonWithRetry(origin, { backoffMs: 5 }),
        (error: unknown) =>
          error instanceof FetchJsonError &&
          error.status === 502 &&
          isVoteNotFound(error) === false
      );
      // Must not take the vote-not-found early exit: the widened default
      // budget (4 attempts) is what outlives a transient gateway blip.
      assert.equal(attempts(), 4);
    }
  );
});

test("still stops at one attempt for the vote-not-found 502 with default options", async () => {
  await withServer(
    (_request, response) => {
      response.writeHead(502);
      response.end('{"error":"vote account not found"}');
    },
    async (origin, attempts) => {
      await assert.rejects(
        fetchJsonWithRetry(origin),
        (error: unknown) => isVoteNotFound(error)
      );
      // No sleep at all before the first attempt, so the widened budget must
      // not cost the cron anything for a delisted validator.
      assert.equal(attempts(), 1);
    }
  );
});
