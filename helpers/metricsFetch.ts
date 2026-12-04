// Retry-JSON fetch for the validator-metrics publisher (validator-metrics.ts).
// Deliberately a plain-URL sibling of fetchSafeJsonWithRetry in safeUrl.ts,
// NOT a reuse of it: fetchSafeJson was built for user-submitted token-metadata
// URLs, so its SSRF guard refuses hostnames that resolve to non-public IPs and
// it caps bodies at MAX_METADATA_RESPONSE_BYTES (1 MiB). Both assumptions are
// wrong for this job — the base URL is operator-supplied (and pointed at
// localhost by unit tests), and payloads are read back verbatim upstream
// fields that must not be silently truncated. The retry shape (timeout via
// AbortSignal, shared user-agent) mirrors fetchSafeJsonWithRetry, but the
// backoff deliberately does NOT: see computeBackoffMs for why a fixed delay
// was too short for this gateway.
import { METADATA_USER_AGENT } from "./safeUrl";

const UPSTREAM_FETCH_ATTEMPTS = 4;
// Base of a doubling schedule (2^(attempt-1) x base), NOT a fixed delay.
const UPSTREAM_FETCH_BACKOFF_MS = 500;
// Ceiling for a single sleep, so a long retry chain stays bounded.
const UPSTREAM_FETCH_MAX_BACKOFF_MS = 4_000;
const UPSTREAM_FETCH_TIMEOUT_MS = 15_000;
const VOTE_NOT_FOUND_STATUS = 502;

const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export class FetchJsonError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly body: unknown
  ) {
    super(message);
    this.name = "FetchJsonError";
  }
}

// The upstream answers 502 {"error":"vote account not found"} for validators
// that are delisted or not in the current voting set. That is a NORMAL state
// (§2.3 of the metrics spec), so callers must be able to tell it apart from a
// real upstream failure without string-matching error messages.
export const isVoteNotFound = (error: unknown): boolean =>
  error instanceof FetchJsonError &&
  error.status === VOTE_NOT_FOUND_STATUS &&
  typeof error.body === "object" &&
  error.body !== null &&
  (error.body as { error?: unknown }).error === "vote account not found";

type FetchJsonOptions = {
  timeoutMs?: number;
  attempts?: number;
  backoffMs?: number;
  maxBackoffMs?: number;
};

// Exponential backoff with a cap and jitter. Pure (and exported) so the
// schedule can be asserted deterministically by passing `random`, without the
// test suite waiting on wall-clock timings.
// `attempt` is the 1-based index of the retry being waited for, so attempt 1
// is the first sleep: with the defaults the sleeps before attempts 2, 3, 4 are
// nominally ~500, 1000, 2000 ms — a ~3.5 s window plus a fourth try.
// WHY it grew: run 46795186384 went RED on five HTTP 502s from the metrics
// gateway that all answered 200 again once anyone curled them. The old fixed
// 3 x 800 ms schedule spans ~1.6 s, shorter than an ordinary gateway blip, so
// every attempt landed inside the same wobble and the cron turned red for
// nothing. A doubling window outlives a normal blip while still failing fast
// on an upstream that is genuinely down.
// WHY the jitter: the publisher issues many requests concurrently, so on a
// plain schedule every in-flight request that just failed sleeps exactly as
// long and wakes up at the same instant, hammering a gateway that is already
// unhealthy. Spreading each sleep by up to +/- 20% de-synchronises the herd.
// WHY so many guards: the caller hands this straight to setTimeout, and
// setTimeout treats NaN as 0 — a stray non-finite anywhere would silently
// collapse the retry window to an immediate retry storm, i.e. it would fail
// precisely while the gateway is unhealthy. Every input is therefore checked
// with Number.isFinite and falls back to the module default, so the result is
// always a finite number in [0, maxBackoffMs].
const finiteOr = (value: number | undefined, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

// Both legs of the schedule are durations, so a non-positive value reads as a
// mis-set option, not as a request for no backoff — sleeping 0 is exactly the
// retry storm these guards exist to prevent. Treat it as "unset" and take the
// default; a caller that really wants no sleep passes attempts: 1.
const positiveOr = (value: number | undefined, fallback: number): number => {
  const resolved = finiteOr(value, fallback);
  return resolved > 0 ? resolved : fallback;
};

export const computeBackoffMs = (
  attempt: number,
  options: {
    backoffMs?: number;
    maxBackoffMs?: number;
    jitter?: number;
    random?: () => number;
  } = {}
): number => {
	// positiveOr, not finiteOr: a base of 0 is a duration nobody can sleep,
	// i.e. the setTimeout(0) retry storm the guards above exist to prevent —
	// read it as "unset" and take the module default.
	const backoffMs = positiveOr(options.backoffMs, UPSTREAM_FETCH_BACKOFF_MS);
  // A cap of 0 (or below) would zero out every sleep, so an unusable cap
  // counts as "unset" and gets the default.
  const maxBackoffMsRaw = finiteOr(
    options.maxBackoffMs,
    UPSTREAM_FETCH_MAX_BACKOFF_MS
  );
  const maxBackoffMs =
    maxBackoffMsRaw > 0 ? maxBackoffMsRaw : UPSTREAM_FETCH_MAX_BACKOFF_MS;
  const jitter = finiteOr(options.jitter, 0.2);
  const random = options.random ?? Math.random;

  // A non-finite attempt index lands on the first step instead of NaN; the
  // doubling itself saturates to Infinity, which the cap then pulls back.
  const exponent = Number.isFinite(attempt) ? Math.max(0, attempt - 1) : 0;
  const nominal = Math.min(backoffMs * 2 ** exponent, maxBackoffMs);
  const draw = typeof random === "function" ? random() : NaN;
  // A bad draw is treated as the jitter-neutral midpoint rather than dropped,
  // so the sleep still happens.
  const factor = Number.isFinite(draw) ? 1 + (draw * 2 - 1) * jitter : 1;
  const bounded = Math.min(maxBackoffMs, Math.max(0, nominal * factor));
  return Number.isFinite(bounded) ? bounded : maxBackoffMs;
};

const fetchTextOnce = async (url: string, timeoutMs: number): Promise<string> => {
  const response = await fetch(url, {
    headers: {
      accept: "application/json",
      "user-agent": METADATA_USER_AGENT,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await response.text();
  if (!response.ok) {
    // The body of a failed response may itself be JSON ({"error":...}); parse
    // it best-effort so isVoteNotFound can inspect it.
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // keep raw text
    }
    throw new FetchJsonError(
      `Request to ${url} failed with HTTP ${response.status}`,
      response.status,
      body
    );
  }

  return text;
};

const fetchWithRetry = async (
  url: string,
  options: FetchJsonOptions
): Promise<string> => {
  const timeoutMs = options.timeoutMs ?? UPSTREAM_FETCH_TIMEOUT_MS;
  const attempts = options.attempts ?? UPSTREAM_FETCH_ATTEMPTS;
  const backoffMs = options.backoffMs ?? UPSTREAM_FETCH_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? UPSTREAM_FETCH_MAX_BACKOFF_MS;

  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) {
      // `attempt` doubles as the 1-based index of the retry being waited for.
      await sleep(computeBackoffMs(attempt, { backoffMs, maxBackoffMs }));
    }
    try {
      return await fetchTextOnce(url, timeoutMs);
    } catch (error) {
      lastError = error;
      if (isVoteNotFound(error)) {
        // Permanent, EXPECTED outcome (§2.3: validator not in the current
        // voting set), not a transient fault. Retrying it would spend the
        // whole (now exponential) backoff window per affected validator per
        // fetch on every run, so the loop stops at the first response.
        // Genuine transient failures — a 502 whose body is not the
        // vote-not-found marker, other 5xx, network errors, timeouts — still
        // use the full budget.
        break;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
};

export const fetchTextWithRetry = (
  url: string,
  options: FetchJsonOptions = {}
): Promise<string> => fetchWithRetry(url, options);

export const fetchJsonWithRetry = async <T = unknown>(
  url: string,
  options: FetchJsonOptions = {}
): Promise<T> => {
  const text = await fetchWithRetry(url, options);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new FetchJsonError(
      `Request to ${url} returned invalid JSON (HTTP 200)`,
      200,
      text
    );
  }
};
