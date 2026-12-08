// Retrying fetch for the Dune "cached results" endpoint, used by bot.ts for the
// VLP APY (query 5304965) and Stake Pool APY (query 3936523) datasets.
//
// WHY this exists: run 48025686826 went RED because both queries failed in the
// same five-minute window — 5304965 answered HTTP 200 {"error":"internal
// error"} and 3936523 answered a load-balancer "upstream request timeout" text
// page after the gateway's ~5-minute ceiling. The old call sites did a bare
// `await response.json()` with no `response.ok` check, so the text body threw
// `SyntaxError: Unexpected token 'u', "upstream r"...` and the {"error":...}
// body was mislabelled as "returned no results". Both were transient: the exact
// same endpoints answered fine a few minutes later. Dune blips like this are
// routine, and per bot.ts's own rule a Dune failure must still be LOUD (the run
// exits non-zero), but it should be loud only when Dune is genuinely down, not
// on every gateway wobble.
//
// HOW that is split: everything transient (network errors, the per-attempt
// timeout, non-2xx — incl. the 5xx "upstream request timeout" page — a 200
// whose body is not JSON, and a 200 {"error":...} envelope) is retried with the
// same doubling+jitter schedule the metrics publisher already proved out. A
// clean response is returned verbatim so the caller can make its own "no rows"
// decision, and auth failures (401/403 — a revoked key is not a blip and
// retrying it just delays the alert) stop at the first attempt. When the budget
// is spent without a clean response, a typed DuneQueryError carries the status
// and a body snippet so the caller still records a real failure.
import { computeBackoffMs } from "./metricsFetch";

const DUNE_API_BASE_URL = "https://api.dune.com/api/v1";
const DUNE_FETCH_ATTEMPTS = 5;
// Base of a doubling schedule (2^(attempt-1) x base), NOT a fixed delay, and a
// larger base than the metrics gateway: Dune load-balancer timeouts outlive the
// sub-second blips metricsFetch was tuned for, so the window starts wider.
const DUNE_FETCH_BACKOFF_MS = 3_000;
const DUNE_FETCH_MAX_BACKOFF_MS = 30_000;
// A healthy cached-results read returns in seconds; only a wedged gateway (the
// 5-minute "upstream request timeout" hang) runs long. Cutting each attempt off
// well below that ceiling lets the retry loop abandon a hang and try again
// instead of waiting out the gateway, which is what dragged the job to 9 min.
const DUNE_FETCH_TIMEOUT_MS = 60_000;
// Auth problems are permanent until someone fixes the key, so they never spend
// the retry budget — surfacing them on the first attempt keeps the alert prompt.
const NON_RETRYABLE_STATUS = new Set([401, 403]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class DuneQueryError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly body: unknown
  ) {
    super(message);
    this.name = "DuneQueryError";
  }
}

// A Dune success payload always carries a `result` object (the call sites read
// `data.result.rows`); a failure is a bare {"error":"...","error_type":"..."}
// envelope with no `result`. Requiring the absence of `result` means we only
// treat it as an error envelope when there is genuinely no payload, so a
// (hypothetical) success that also sets `error` is not misread as a failure.
const isDuneErrorEnvelope = (body: unknown): body is { error: string } =>
  !!body &&
  typeof body === "object" &&
  (body as { result?: unknown }).result === undefined &&
  typeof (body as { error?: unknown }).error === "string";

// One attempt: fetch, read the body once as text, and classify it. Throws
// DuneQueryError for every transient or auth condition the loop needs to see;
// returns the parsed payload only for a clean HTTP-2xx JSON success.
const fetchDuneOnce = async (
  url: string,
  apiKey: string,
  timeoutMs: number
): Promise<Record<string, any>> => {
  const response = await fetch(url, {
    headers: {
      "x-dune-api-key": apiKey,
      accept: "application/json",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await response.text();
  let parsed: unknown;
  let isJson = true;
  try {
    parsed = JSON.parse(text);
  } catch {
    isJson = false;
  }

  if (!response.ok) {
    // Covers the load-balancer 502/504 "upstream request timeout" page: the
    // body is not JSON, so carry the raw text (trimmed) instead of pretending
    // there was a structured payload.
    throw new DuneQueryError(
      `Dune query failed with HTTP ${response.status}`,
      response.status,
      isJson ? parsed : text.slice(0, 200)
    );
  }

  if (!isJson) {
    // HTTP 200 whose body is not JSON — the signature of a gateway/CDN html or
    // plain-text error riding on a 200. Transient, so let the loop retry it.
    throw new DuneQueryError(
      `Dune query returned non-JSON on HTTP 200: ${text.slice(0, 200)}`,
      200,
      text
    );
  }

  if (isDuneErrorEnvelope(parsed)) {
    // HTTP 200 {"error":"internal error", ...}: Dune's own transient failure
    // mode. Surfaced as a retryable error rather than "no results", which is
    // exactly the mislabel that hid this run's real cause.
    throw new DuneQueryError(
      `Dune query returned error envelope: ${parsed.error}`,
      200,
      parsed
    );
  }

  return parsed as Record<string, any>;
};

export type FetchDuneOptions = {
  attempts?: number;
  backoffMs?: number;
  maxBackoffMs?: number;
  timeoutMs?: number;
  // Injectable for tests; defaults to the environment secret the workflow sets.
  apiKey?: string;
  random?: () => number;
};

// Fetch cached results for a Dune query, retrying transient failures. Returns
// the parsed response body on a clean success; throws DuneQueryError (with the
// last status/body) if the whole attempt budget fails or on an immediate auth
// failure. Callers still decide whether an (empty) result is acceptable.
export const fetchDuneResults = async (
  queryId: number | string,
  query: string,
  options: FetchDuneOptions = {}
): Promise<Record<string, any>> => {
  const apiKey = options.apiKey ?? process.env.DUNE_API_KEY;
  if (!apiKey) {
    // Mirrors bot.ts refusing to start without RPC_URL: a missing key is a
    // config error, not a blip, so fail fast with a clear message.
    throw new DuneQueryError("DUNE_API_KEY is not set; refusing to query Dune", null, null);
  }

  const url = `${DUNE_API_BASE_URL}/query/${queryId}/results?${query}`;
  const attempts = options.attempts ?? DUNE_FETCH_ATTEMPTS;
  const timeoutMs = options.timeoutMs ?? DUNE_FETCH_TIMEOUT_MS;
  // Resolve the backoff schedule against the Dune-specific defaults HERE, not
  // inside computeBackoffMs: it lives in metricsFetch and falls back to that
  // module's 500ms/4s schedule when handed undefined, so forwarding
  // options.backoffMs raw would silently collapse the window to the fast
  // sub-second-blip schedule this file exists to widen (and leave the Dune_
  // FETCH_BACKOFF_* constants dead). Pin them explicitly so a caller that
  // passes no options still gets the wider window that outlives a Dune blip.
  const backoffMs = options.backoffMs ?? DUNE_FETCH_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DUNE_FETCH_MAX_BACKOFF_MS;

  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    // `attempt` is also the 1-based index of the retry being waited for, so the
    // first attempt never sleeps (matching metricsFetch's fetchWithRetry).
    if (attempt > 0) {
      await sleep(
        computeBackoffMs(attempt, {
          backoffMs,
          maxBackoffMs,
          random: options.random,
        })
      );
    }
    try {
      return await fetchDuneOnce(url, apiKey, timeoutMs);
    } catch (error) {
      lastError = error;
      if (
        error instanceof DuneQueryError &&
        error.status !== null &&
        NON_RETRYABLE_STATUS.has(error.status)
      ) {
        // Permanent until the key is fixed: stop now instead of stalling the
        // alert across the full backoff window.
        break;
      }
      // Everything else — network errors, the AbortSignal timeout, other 5xx,
      // non-JSON bodies, and {"error":...} envelopes — is treated as transient
      // and consumes the (doubling) budget.
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(String(lastError));
};
