import fs from "node:fs";
import path from "node:path";
import { saveDataToGitHub } from "./helpers/github";
import {
	fetchJsonWithRetry,
	fetchTextWithRetry,
	isVoteNotFound,
} from "./helpers/metricsFetch";
import validatorInfoJson from "./validatorInfo.json";
import validatorsJson from "./validators.json";

// Pre-computed validator-metrics publisher (spec sections 1 and 2). The only
// endpoints ever called are the ones built in fetchDueSections / cluster
// epochs / the stakebot pointer files — never /v1/gauges, /v1/reports,
// /v1/stake-sources, /v1/alerts, /v1/digests, /v1/feed-health, and never a
// POST. software.current and rewards are local joins with no HTTP at all.

const DEFAULT_BASE_URL = "https://validator-metrics.vaultapi.dev";
const STAKEBOT_RAW_BASE =
	"https://raw.githubusercontent.com/SolanaVault/stakebot-data/refs/heads/main";
const PUBLISHED_BASE_URL =
	"https://raw.githubusercontent.com/SolanaVault/vault-lst-list-generator/main";
// Raw-HTTP carries read: merge.ts's discipline, 10 s timeout, non-fatal.
const PREVIOUS_READ_TIMEOUT_MS = 10_000;
// A timed-out previous read costs a full re-commit of byte-identical files
// (unchanged(null) is false by design), so give it one retry before giving
// up — see fetchPreviousJson.
const PREVIOUS_READ_ATTEMPTS = 2;
const BASE58_SHAPE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// A stakebot schema change must not silently publish an empty page.
const MIN_SET_SIZE = 50;
const MIN_SET_FRACTION_OF_PREVIOUS = 0.5;
// Slots-in-epoch constant, spec 2.4.
const SLOTS_PER_EPOCH = 432_000;
const CLUSTER_EPOCHS_KEEP = 40;
const CLUSTER_EPOCHS_REQUEST_BACK = 40;
const CLUSTER_EPOCHS_REQUEST_FORWARD = 2;

// Per-section refetch age in ms, spec 2 cadence table. software and rewards
// are local joins rebuilt every run, so they have no entry here.
const REFRESH_AGE_MS: Record<string, number> = {
	ranks: 12 * 60 * 60_000,
	bonds: 24 * 60 * 60_000,
	sfdp: 24 * 60 * 60_000,
	delinquency: 6 * 60 * 60_000,
	blockRewards: 6 * 60 * 60_000,
};
// The wall-clock gap between two runs is the cron period MINUS the previous
// run's own duration (generatedAt is stamped mid/late in the run) MINUS
// Actions scheduling jitter. Requiring elapsed >= age exactly therefore
// marks the slowest sections "not due" on any overrun and the cadence
// silently drifts to 12 h, then 18 h. Tolerate elapsed >= age - grace.
export const CADENCE_GRACE_MS = 30 * 60_000;

// Cadence clock (spec 2 sections), pure so the tests can pin every edge.
// A missing/unparseable previous generatedAt makes everything due (spec 2.1);
// a future-dated generatedAt (clock skew) is due as well — negative elapsed
// must never read as "not due yet". Unknown sections default to due.
export const isSectionDue = (
	section: string,
	nowMs: number,
	previousGeneratedMs: number,
): boolean => {
	if (!Number.isFinite(previousGeneratedMs)) {
		return true;
	}
	const elapsedMs = nowMs - previousGeneratedMs;
	if (elapsedMs < 0) {
		return true;
	}
	const ageMs: number | undefined = REFRESH_AGE_MS[section];
	return elapsedMs >= (ageMs ?? 0) - CADENCE_GRACE_MS;
};
// Sections that can be carried forward from the previous file. The age clock
// is run-level: it ticks from the previous index.json generatedAt, the one
// timestamp the byte-stability rules allow (per-validator files must stay
// timestamp-free).
// Per-validator sections are inserted in buildFiles in this fixed order,
// matching the spec 1 example (byte-stability: key order = builder order).

// Does the previous published file already hold this section? A missing key
// means the section was never fetched, so it is due regardless of the clock.
//
// `sfdp` is the one section that is NOT a top-level key: it rides inside
// sections.software.data.sfdp (software itself is a local join rebuilt every
// run). A naive previousSections["sfdp"] lookup is therefore always undefined,
// which silently kills the 24 h cadence and refetches sfdp — 2 live
// api.solana.org calls — for every validator on every run. Look it up where it
// actually lives. A null stored sfdp (no identity, or a failure published as
// null) counts as absent on purpose: retry rather than stay blank forever.
export const hasPreviousSection = (
	section: string,
	previousSections: Record<string, unknown> | null,
): boolean => {
	if (!previousSections) {
		return false;
	}
	if (section === "sfdp") {
		const software = previousSections["software"];
		return (
			isRecord(software) &&
			software.ok === true &&
			isRecord(software.data) &&
			software.data["sfdp"] != null
		);
	}
	return previousSections[section] !== undefined;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const serialize = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

// Byte-stability gate: never re-commit a file whose bytes are unchanged. The
// comparison runs against the previous file already read for carries
// (canonicalize(prevParsed) === newBytes iff the data is identical).
// previous === null intentionally returns FALSE: with an unreadable previous
// file the bytes are UNKNOWN, so the run re-commits rather than risking
// skipping a file that did change. fetchPreviousJson retries to make that
// path rare; it stays conservative on purpose.
export const unchanged = (previous: unknown, content: string): boolean => {
	if (previous === null) {
		return false;
	}
	try {
		return serialize(previous) === content;
	} catch {
		return false;
	}
};

const roundTo = (value: number, decimals: number) => {
	const factor = 10 ** decimals;
	return Math.round(value * factor) / factor;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

type Options = {
	baseUrl: string;
	outDir?: string;
	// Test-only override of where previous published files are read from
	// (fetchPreviousJson). Production and the cron workflow never pass it;
	// the end-to-end test aims it at a local server so the "index.json
	// could not be read" path is hermetic (otherwise the raw-GitHub
	// fallback would fetch whatever main currently publishes).
	publishedBaseUrl?: string;
	sample?: number;
	votes?: string[];
	force: boolean;
	concurrency: number;
};

const parseArgs = (argv: string[]): Options => {
	const options: Options = {
		baseUrl: DEFAULT_BASE_URL,
		force: false,
		concurrency: 3,
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const value = () => {
			i += 1;
			if (i >= argv.length) {
				throw new Error(`Missing value for ${arg}`);
			}
			return argv[i];
		};

		switch (arg) {
			case "--out-dir":
				options.outDir = value();
				break;
			case "--sample": {
				options.sample = Number(value());
				if (!Number.isInteger(options.sample) || options.sample <= 0) {
					throw new Error("--sample must be a positive integer");
				}
				break;
			}
			case "--votes":
				// De-dupe: a repeated key would otherwise commit the same path
				// twice and double-list it in index.json.
				options.votes = [
					...new Set(
						value()
							.split(",")
							.map((vote) => vote.trim())
							.filter((vote) => vote.length > 0),
					),
				];
				if (options.votes.length === 0) {
					throw new Error("--votes must list at least one vote account");
				}
				break;
			case "--force":
				options.force = true;
				break;
			case "--base-url":
				options.baseUrl = value().replace(/\/+$/, "");
				break;
			case "--published-base-url":
				options.publishedBaseUrl = value().replace(/\/+$/, "");
				break;
			case "--concurrency": {
				options.concurrency = Number(value());
				if (
					!Number.isInteger(options.concurrency) ||
					options.concurrency <= 0
				) {
					throw new Error("--concurrency must be a positive integer");
				}
				break;
			}
			default:
				throw new Error(`Unknown argument: ${arg}`);
		}
	}

	return options;
};

// Request counters so the cron log shows what a run cost. Each logical
// request counts once even if the retry helper made up to 4 HTTP attempts
// (UPSTREAM_FETCH_ATTEMPTS in helpers/metricsFetch.ts).
let upstreamRequestCount = 0;
let previousFileReadCount = 0;

const fetchUpstream = async <T = unknown>(
	baseUrl: string,
	endpoint: string,
): Promise<T> => {
	upstreamRequestCount += 1;
	return fetchJsonWithRetry<T>(`${baseUrl}${endpoint}`);
};

// The stakebot pointer file is a bare text path, not JSON.
const fetchUpstreamText = async (
	baseUrl: string,
	endpoint: string,
): Promise<string> => {
	upstreamRequestCount += 1;
	return fetchTextWithRetry(`${baseUrl}${endpoint}`);
};

// Reads a previously published file over raw HTTP. Non-fatal on every failure
// mode (a 404 for a validator added this run is normal) — exactly the discipline
// of helpers/merge.ts:24-41. In --out-dir mode the previous state is read from
// the out dir first: that dir holds the last run's serialized output, and the
// zero-secrets demo loop re-runs against it; production publish never passes a
// local dir and still reads raw GitHub only.
// Retries once: a previous-file read that times out leaves `previous ===
// null`, and the write path then conservatively re-commits byte-identical
// files (see the conservative-write note in the commit loop) — one retry
// keeps a transient edge blip from paying that ~150-file churn cost, and the
// comment there records why we deliberately do NOT suppress writes on an
// unknown previous state instead. A 404 is a definite answer ("no previous
// file"), so it is never retried.
// The three answers a previous-file read can give. Collapsing them into one
// nullable payload once made a failed index.json read indistinguishable from
// "there is no previous data": the run rebuilt the miss book from nothing,
// published the reset as evidence the page had always been healthy, and went
// GREEN. status keeps the difference alive to the gate (see evaluateRunExit).
export type PreviousJson =
	// A definite answer: HTTP 404 (a 404 for a validator added this run is
	// completely normal; so is a missing index.json on the very first run).
	| { status: "absent" }
	 // We read something. It may still be junk — callers verify the shape.
	| { status: "found"; data: unknown }
	// We do NOT know: 5xx, timeout, or unparseable JSON. Never evidence of
	// absence.
	| { status: "unreadable" };

// Exported so the absent-vs-unreadable split is pinned directly (fetch
// mocked); production goes through run()'s index read + fetchPreviousJson.
export const readPreviousJson = async (
	file: string,
	localDir?: string,
	publishedBaseUrl: string = PUBLISHED_BASE_URL,
): Promise<PreviousJson> => {
	previousFileReadCount += 1;
	// A local file that EXISTS but cannot be read/parsed is not evidence of
	// absence: remember it so the fallback 404 cannot downgrade "unreadable"
	// to "definitely absent" (the out dir is the last run's own output — if
	// it is corrupt, the state is lost, not missing).
	let localUnreadable = false;
	if (localDir) {
		try {
			const raw = fs.readFileSync(
				path.join(localDir, "validator-metrics", file),
				"utf8",
			);
			return { status: "found", data: JSON.parse(raw) };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				localUnreadable = true;
				console.error(
					`Could not read previous validator-metrics/${file} from ${localDir}, falling back to raw HTTP:`,
					error,
				);
			}
		}
	}
	let lastError: unknown;
	let definiteAbsence = false;
	for (let attempt = 1; attempt <= PREVIOUS_READ_ATTEMPTS; attempt++) {
		try {
			const response = await fetch(
				`${publishedBaseUrl}/validator-metrics/${file}`,
				{ signal: AbortSignal.timeout(PREVIOUS_READ_TIMEOUT_MS) },
			);
			if (!response.ok) {
				const httpError = new Error(`HTTP ${response.status}`) as Error & {
					status?: number;
				};
				httpError.status = response.status;
				throw httpError;
			}
			return { status: "found", data: await response.json() };
		} catch (error) {
			lastError = error;
			if ((error as { status?: number }).status === 404) {
				definiteAbsence = true;
				break;
			}
		}
	}
	console.error(
		`Could not read previous validator-metrics/${file}, continuing without it:`,
		lastError,
	);
	if (definiteAbsence && !localUnreadable) {
		return { status: "absent" };
	}
	return { status: "unreadable" };
};

// Payload-only view for every caller that treats "no data" uniformly (the
// per-validator carries and cluster.json — a 404 for a validator added this
// run must NOT become fatal there; unchanged(null) then conservatively
// re-commits, exactly as before). Only the index.json book read consumes
// the status itself.
const fetchPreviousJson = async (
	file: string,
	localDir?: string,
	publishedBaseUrl?: string,
): Promise<unknown | null> => {
	const read = await readPreviousJson(file, localDir, publishedBaseUrl);
	return read.status === "found" ? read.data ?? null : null;
};

// Collect every key whose name contains "vote" (case-insensitive) whose value
// is a 32-44 char base58 string, deduped, first-seen order preserved. The
// shape test here doubles as the "every collected pubkey must pass base58
// shape" gate from spec 2.2 — malformed values can never enter the set.
const collectVotePubkeys = (stats: unknown): string[] => {
	const found = new Set<string>();

	const walk = (value: unknown): void => {
		if (Array.isArray(value)) {
			for (const item of value) {
				walk(item);
			}
			return;
		}
		if (!isRecord(value)) {
			return;
		}
		for (const [key, child] of Object.entries(value)) {
			if (
				key.toLowerCase().includes("vote") &&
				typeof child === "string" &&
				BASE58_SHAPE.test(child)
			) {
				found.add(child);
			}
			walk(child);
		}
	};

	walk(stats);
	return [...found];
};

// Reads the stakebot pointer file, then the stats file it names, and returns
// the validator set as the source orders it (stake-descending).
const collectStakebotSet = async (): Promise<string[]> => {
	const pointer = await fetchUpstreamText(
		STAKEBOT_RAW_BASE,
		"/bot-stats-latest.txt",
	);
	const pointerPath = typeof pointer === "string" ? pointer.trim() : "";
	if (!pointerPath.endsWith(".json") || pointerPath.startsWith("/")) {
		throw new Error(`Unusable stakebot pointer content: ${pointerPath}`);
	}
	const stats = await fetchUpstream<unknown>(
		STAKEBOT_RAW_BASE,
		`/${pointerPath}`,
	);
	if (!isRecord(stats)) {
		throw new Error("Stakebot stats file is not an object");
	}
	return collectVotePubkeys(stats);
};

type ValidatorEntry = (typeof validatorsJson.validators)[number];

type LocalValidatorInfo = {
	identity: string | null;
	name: string | null;
	entry: ValidatorEntry | null;
};

// Local join sources (spec 2.4): vote account -> identity/name/validators.json
// row. Names come from validatorInfo.json, keyed by identity.
const loadLocalValidatorData = (): Map<string, LocalValidatorInfo> => {
	const namesByIdentity = new Map<string, string>();
	for (const info of validatorInfoJson) {
		if (!isRecord(info)) {
			continue;
		}
		const identity = info.identityPubkey;
		const name = isRecord(info.info) ? info.info.name : undefined;
		if (typeof identity === "string" && typeof name === "string") {
			namesByIdentity.set(identity, name);
		}
	}

	const byVote = new Map<string, LocalValidatorInfo>();
	for (const validator of validatorsJson.validators) {
		if (typeof validator?.voteAccountPubkey !== "string") {
			continue;
		}
		const identity =
			typeof validator.identityPubkey === "string"
				? validator.identityPubkey
				: null;
		byVote.set(validator.voteAccountPubkey, {
			identity,
			name: identity ? (namesByIdentity.get(identity) ?? null) : null,
			entry: validator,
		});
	}

	return byVote;
};

// The stakebot stats file covers only a fraction of the validators the website
// actually shows, so a stakebot-only set left most detail pages blank. The
// website renders a detail page for exactly the validators.json rows whose
// identityPubkey has an entry in validatorInfo.json — the same join that
// produced this map's `name` — so every such vote account has to be published
// too. A validators.json row with NO validatorInfo.json match is deliberately
// excluded: the website has no page for it, so publishing metrics for it buys
// nothing. Map insertion order is validators.json order (stake-descending),
// which keeps this list deterministic. The base58 test keeps the
// "every collected pubkey passes the shape gate" rule (spec 2.2) true for this
// second source as well.
export const collectSiteListPubkeys = (
	localData: Map<string, LocalValidatorInfo>,
): string[] => {
	const pubkeys: string[] = [];
	for (const [voteAccount, info] of localData) {
		if (info.name !== null && BASE58_SHAPE.test(voteAccount)) {
			pubkeys.push(voteAccount);
		}
	}
	return pubkeys;
};

// Published set: stakebot keys first, exactly as collectStakebotSet returned
// them, then the site-list votes, de-duped with first-seen order preserved so
// the same inputs always produce the same index.json ordering.
export const unionValidatorSets = (
	stakebotSet: string[],
	siteList: string[],
): {
	stakebotCount: number;
	siteCount: number;
	voteAccounts: string[];
} => ({
	stakebotCount: stakebotSet.length,
	siteCount: siteList.length,
	voteAccounts: [...new Set([...stakebotSet, ...siteList])],
});

export type Section =
	| { ok: true; data: unknown }
	| { ok: false; reason: string; detail: string };

const isSection = (value: unknown): value is Section =>
	isRecord(value) && typeof value.ok === "boolean";

// The only ok:false that means "this fetch failed" — not_found and
// not_recorded are genuine states and must replace the previous payload.
const isUpstreamFailure = (section: Section): boolean =>
	!section.ok && section.reason === "upstream_error";

// Final value for one per-validator section. A failed fetch must never
// destroy a previously good payload: keep the previous section (the fetch
// failure is still collected in `failures` and judged by the exit gate
// below, while the page keeps its real numbers). A previous section counts
// as carriable unless it was ITSELF an upstream failure — that includes the
// authoritative ok:false states: had this fetch succeeded it would have
// published the very same not_found/not_recorded payload, so keeping it is
// honest and byte-stable, while flipping a calm "validator opt-in required"
// card to "upstream_error" would make a gateway blip look like data loss.
// Only a previous upstream_error leaves nothing to swallow into, and the
// new failure then wins as before.
export const resolveSectionValue = (
	freshSection: Section | undefined,
	previousSection: Section | undefined,
): Section | undefined => {
	if (freshSection === undefined) {
		return previousSection;
	}
	if (
		isUpstreamFailure(freshSection) &&
		previousSection !== undefined &&
		!isUpstreamFailure(previousSection)
	) {
		return previousSection;
	}
	return freshSection;
};

// The section payload a failed fetch would actually carry forward, or null
// when there is nothing carriable. One path for both the carriable check and
// anything else that needs to know what would be served (including the
// sfdp-inside-software.data special case), so they can never disagree.
// Must stay in sync with resolveSectionValue.
const carriedSectionFor = (
	previousSections: Record<string, unknown> | null,
	section: string,
): unknown => {
	if (!previousSections) {
		return null;
	}
	if (section === "sfdp") {
		const software = previousSections.software;
		if (
			isSection(software) &&
			software.ok &&
			isRecord(software.data) &&
			isRecord(software.data.sfdp)
		) {
			return software.data.sfdp;
		}
		return null;
	}
	// Same rule as resolveSectionValue: any previous section that is not
	// itself an upstream failure is carriable, the authoritative ok:false
	// states included.
	const carried = previousSections[section];
	return isSection(carried) && !isUpstreamFailure(carried) ? carried : null;
};

// True when a failed fetch of `section` would be answered with carried
// forward data. Must stay in sync with resolveSectionValue (including the
// sfdp-inside-software special case) so fetchDueSections only prints
// "serving previous data" when buildFiles actually serves it.
const hasCarriablePrevious = (
	previousSections: Record<string, unknown> | null,
	section: string,
): boolean => carriedSectionFor(previousSections, section) !== null;

// Single source of truth for the identity of a failure: the published/log
// message, the miss book below and the exit gate's matching all build from
// this key, so they can never drift apart.
export const failureKey = (voteAccount: string | null, section: string) =>
	voteAccount
		? `${voteAccount}: ${section} fetch failed:`
		: `${section} fetch failed:`;

// Structured companion to `failures` — whose string shape is index.json wire
// format and must not change. One entry per pushed failure, collected at the
// same two sites as `failures` (index-aligned), feeding the exit gate and the
// published miss book below.
export type FailureEntry = {
	key: string;
	servedPrevious: boolean;
};

// One page in the miss book published as index.json `stale`: a key that is
// still being answered from previous data. firstStaleAt is the ISO stamp of
// the FIRST run that had to carry it (purely a human diagnostic, surfaced on
// the operator's summary lines), misses counts CONSECUTIVE attempted misses,
// and lastTouchedAt is the run that CREATED or INCREMENTED the record — i.e.
// the last time the section was actually attempted and missed. A run that
// merely carried the record (section not due) leaves every stamp untouched:
// lastTouchedAt must remember the last real touch, not the last bookkeeping
// pass — the 6 h cron would otherwise keep every stamp younger than every
// expiry window and a months-quiet record would page a fresh blip as a
// "second consecutive failed attempt" the moment the section is revisited.
// Lives in index.json — the one published artifact that changes every run —
// because per-validator files are deliberately timestamp-free (byte
// stability) and `failures` alone is cadence-blind: with sfdp due daily and
// the cron firing every ~6 h, most runs never attempt the section, so any
// history kept only at attempt time is invisible exactly when it matters.
export type StaleRecord = {
	key: string;
	firstStaleAt: string;
	lastTouchedAt: string;
	misses: number;
};

// The vote account AND section a failure key names (either may be null).
// Keys are machine-built by failureKey ("${vote}: ${section} fetch failed:"
// / "${section} fetch failed:"), so this reverse-parse only ever sees shapes
// we wrote. Unparseable key => both null (exempt from the miss book's
// delisting filter, and on the flat expiry window below); the section-only
// cluster-epochs key => vote null (delisting-exempt) with its real section.
const parseFailureKey = (
	key: string,
): { voteAccount: string | null; section: string | null } => {
	const match = /^(?:(.+): )?(\S+) fetch failed:$/.exec(key);
	if (!match) {
		return { voteAccount: null, section: null };
	}
	return { voteAccount: match[1] ?? null, section: match[2] ?? null };
};

// A record nobody has attempted in 3 full refresh cadences says nothing
// about NOW: a section can go silently unattempted for months (sfdp stops
// being attempted entirely when identity goes null), and only ATTEMPTED
// sections ever clear their records — an unattempted one just ages.
// Without an expiry, one genuine blip months after the last attempt pages
// as a false "second consecutive failed attempt" (the attempts were not
// consecutive). Reuses REFRESH_AGE_MS: 3 x the section's own cadence, so a
// record's life is exactly as long as "should have been attempted again by
// now, multiple times".
const STALE_EXPIRY_CYCLES = 3;
// Keys with no section cadence to multiply (cluster-epochs, unparseable): a
// flat week — long enough that any real cadence gap is over, short enough
// that a blip from last quarter cannot page.
const STALE_EXPIRY_NO_CADENCE_MS = 7 * 24 * 60 * 60_000;

// section -> refresh cadence, or null. Single source REFRESH_AGE_MS — the
// same table isSectionDue reads; an exported helper with no caller is
// exactly what killed sectionCadenceMs last round, this arm is the caller.
export const sectionCadenceMs = (section: string): number | null => {
	const ageMs: number | undefined = REFRESH_AGE_MS[section];
	return typeof ageMs === "number" && Number.isFinite(ageMs) ? ageMs : null;
};

// An outage touching a serious share of the set in ONE run is systematic,
// not a blip, even when every single failure is carried. Floor of 10 so
// small runs (and --out-dir demos) never trip the count gate on noise.
export const failureThreshold = (totalValidators: number): number =>
	Math.max(10, Math.ceil(totalValidators / 50));

// Expiry window for one key: 3 full cadences, or the flat week when the
// key carries no cadence (cluster-epochs, unparseable).
const staleExpiryMs = (key: string): number => {
	const { section } = parseFailureKey(key);
	const cadenceMs = section === null ? null : sectionCadenceMs(section);
	return cadenceMs === null
		? STALE_EXPIRY_NO_CADENCE_MS
		: STALE_EXPIRY_CYCLES * cadenceMs;
};

// One survivor page / the drop tally of normalizeStaleRecords. MALFORMED
// means "could never have been a record" (non-object, key missing or not a
// string, missing/unparseable lastTouchedAt — the stamp the whole expiry
// discipline hangs on, so a member without it is not "old", it is junk).
// EXPIRED means "was a record, its last real touch just predates its
// window" — a legitimate state that legitimately empties the book over
// time. indexBookOf needs the distinction: an array that sanitizes to
// nothing via EXPIRED drops is a book that honestly aged out; one that
// sanitizes to nothing via MALFORMED drops is a CORRUPTED book laundered
// into "the page has always been healthy", and is handled like an
// unreadable one (see indexBookOf).
type StaleBook = {
	records: Map<
		string,
		{ firstStaleAt: string; lastTouchedAt: string; misses: number }
	>;
	malformed: number;
	expired: number;
};

// The published `stale` value, sanitized AND expiry-filtered: a published
// file is untrusted input. null/non-array => empty; members must be objects
// with a string key (first wins on duplicates); a non-finite or missing
// misses reads as 1 (a first miss — the conservative reading: it takes
// another failed attempt to page); an unparseable firstStaleAt reads as now
// (diagnostic only, so it just gets a plausible stamp). Missing or
// unparseable lastTouchedAt => the whole member is DROPPED as malformed — a
// corrupt book must not keep a record alive forever — and so is any record
// whose last real touch predates its expiry window (dropped as expired),
// by the same rule the exit gate's repeat arm uses (evaluateRunExit and
// buildStaleState share this one filter, so the gate and the published
// book can never disagree on what is open). Never throws.
const normalizeStaleRecords = (previousStale: unknown, nowMs: number): StaleBook => {
	const book: StaleBook = {
		records: new Map<
			string,
			{ firstStaleAt: string; lastTouchedAt: string; misses: number }
		>(),
		malformed: 0,
		expired: 0,
	};
	if (!Array.isArray(previousStale)) {
		return book;
	}
	const nowIso = new Date(nowMs).toISOString();
	for (const item of previousStale) {
		if (!isRecord(item) || typeof item.key !== "string") {
			book.malformed += 1;
			continue;
		}
		if (book.records.has(item.key)) {
			continue; // duplicate: first member wins, not a drop
		}
		if (typeof item.lastTouchedAt !== "string" || Number.isNaN(Date.parse(item.lastTouchedAt))) {
			book.malformed += 1;
			continue;
		}
		if (nowMs - Date.parse(item.lastTouchedAt) > staleExpiryMs(item.key)) {
			book.expired += 1;
			continue;
		}
		const firstStaleAt =
			typeof item.firstStaleAt === "string" &&
			!Number.isNaN(Date.parse(item.firstStaleAt))
				? item.firstStaleAt
				: nowIso;
		const misses =
			typeof item.misses === "number" && Number.isFinite(item.misses)
				? Math.max(1, Math.floor(item.misses))
				: 1;
		book.records.set(item.key, {
			firstStaleAt,
			lastTouchedAt: item.lastTouchedAt,
			misses,
		});
	}
	return book;
};

// Merge this run's sinks into the previous miss book. Exported, pure, and
// called by run() exactly once (before index.json is serialized) so tests
// exercise the real bookkeeping. Rules:
//   carried this run (servedPrevious)  -> prior ? {firstStaleAt kept,
//     lastTouchedAt=now, misses+1} : {firstStaleAt=now, lastTouchedAt=now,
//     misses=1}. (A prior that expired — e.g. attempted for the first time
//     in months — is gone from the normalized view, so the fresh record
//     starts at misses 1 and the gate treats it as a first blip, never a
//     repeat.)
//   previous key, attempted AND succeeded (in refetchedKeys) -> dropped
//   previous key, NOT attempted at all this run -> carried UNCHANGED,
//     stamps and all (re-stamping on carry would make the expiry above
//     unreachable — the 6 h cron would refresh every record before any
//     3-cadence window could elapse — and would let a months-quiet key
//     page a fresh blip as a false repeat: FIX 2's whole reason to exist).
//     Byte-unchanged carry is also what lets the alarm survive cadence
//     gaps (sfdp attempted ~daily, runs fire ~every 6 h, so most runs
//     never touch it)
//   previous key whose vote account left the set -> dropped, so a delisted
//     validator cannot live in the state forever; keys with no vote part
//     (cluster-epochs, unparseable) are exempt by construction
// Sorted by key so the published bytes are stable whenever the state is.
export const buildStaleState = (
	previousStale: unknown,
	staleSections: FailureEntry[],
	refetchedKeys: Set<string>,
	currentVoteAccounts: string[],
	nowMs: number,
): StaleRecord[] => {
	const nowIso = new Date(nowMs).toISOString();
	const previous = normalizeStaleRecords(previousStale, nowMs).records;
	const byKey = new Map<string, StaleRecord>();
	for (const entry of staleSections) {
		if (!entry.servedPrevious) {
			continue;
		}
		const prior = previous.get(entry.key);
		byKey.set(
			entry.key,
			prior
				? {
						key: entry.key,
						firstStaleAt: prior.firstStaleAt,
						lastTouchedAt: nowIso,
						misses: prior.misses + 1,
					}
				: {
						key: entry.key,
						firstStaleAt: nowIso,
						lastTouchedAt: nowIso,
						misses: 1,
					},
		);
	}
	const currentVotes = new Set(currentVoteAccounts);
	for (const [key, record] of previous) {
		if (byKey.has(key) || refetchedKeys.has(key)) {
			continue;
		}
		const { voteAccount } = parseFailureKey(key);
		if (voteAccount !== null && !currentVotes.has(voteAccount)) {
			continue;
		}
		byKey.set(key, {
			key,
			firstStaleAt: record.firstStaleAt,
			lastTouchedAt: record.lastTouchedAt,
			misses: record.misses,
		});
	}
	return [...byKey.values()].sort((a, b) =>
		a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
	);
};

// Split the previous index.json read into "is the miss book loadable" and
// "what does it say". A 404 (absent) and a found record without a stale key
// (the first run after the feature shipped) are definite "there is no book"
// — a NORMAL state (first run, validator added this run); anything else we
// could not load — 5xx/timeout/parse-failed (status unreadable), a found
// body that is not an object, a stale that is present but not an array, OR
// a stale array in which NOTHING survives as a record and nothing survived
// as merely-expired — is the BLOCKER case: without the book the repeats arm
// cannot be trusted, and republishing would overwrite the accumulated
// misses with a rebuild from nothing. The last clause closes the
// corrupt-array route to the same wipe: {stale: [<junk>]} sanitized to []
// and trusted would publish "the page has always been healthy" from a
// file that is actually broken. All-expired legitimately empties the book
// (loadable — normal ageing, not corruption); a mix of survivors/garbage
// stays loadable (the usual sanitize-tolerant published-data rule).
const indexBookOf = (
	read: PreviousJson,
	nowMs: number,
): {
	loadable: boolean;
	stale: unknown;
	normalized: StaleBook["records"];
} => {
	const unloadable = (): { loadable: boolean; stale: unknown; normalized: StaleBook["records"] } => ({
		loadable: false,
		stale: [],
		normalized: new Map(),
	});
	const emptyBook = () => ({ loadable: true, stale: [], normalized: new Map() });
	if (read.status !== "found") {
		return read.status === "absent" ? emptyBook() : unloadable();
	}
	if (!isRecord(read.data)) {
		return unloadable();
	}
	if (read.data.stale === undefined) {
		return emptyBook();
	}
	if (!Array.isArray(read.data.stale)) {
		return unloadable();
	}
	const book = normalizeStaleRecords(read.data.stale, nowMs);
	if (read.data.stale.length > 0 && book.records.size === 0 && book.expired === 0) {
		return unloadable(); // every member malformed: corrupted, not empty
	}
	return { loadable: true, stale: read.data.stale, normalized: book.records };
};

// THE exit gate, one call and no logic left in run() so the test suite can
// exercise the production path. Split the blunt "any failure is red" signal:
//   hard    = reader would see blank data (nothing carried forward) => red
//   repeats = this run's attempt at the key failed AND the miss book already
//             has a record for it — this is at least the SECOND recorded
//             failed attempt => red. A single blip never gets a second
//             failed attempt (the next attempt succeeds and clears the
//             record), so this cannot resurrect the false red we were
//             fixing; conversely a section that stays broken is caught at
//             its very next attempt — no waiting out an age threshold while
//             the page silently serves old data. A record merely CARRIED
//             without an attempt (cadence gap) is not a miss and stays
//             green: only attempted-and-failed entries reach this arm. A
//             record EXPIRED by the window above is not open at all (the
//             shared normalizeStaleRecords filter drops it here AND in
//             buildStaleState, so a months-quiet key plus one genuine 502
//             is a fresh first blip, never a false repeat).
//   stale   = first attempted miss => loud, but green.
//   bookUnreadable = the book could not be loaded AND something was served
//             from previous data this run => hard. A failed index.json read
//             must never both disarm the alarm and wipe the accumulator.
//             When nothing is carried, staying green is acceptable: the only
//             cost is a possibly-forgotten counter for a section NOT
//             currently served stale, and such a section still pages on its
//             2nd failed attempt once its counter restarts — bounded, and
//             named by the console.warn below.
// shouldFail additionally arms on the systematic-outage threshold. hard and
// threshold work regardless of the book's state.
export type RunExit = {
	hard: string[];
	repeats: string[];
	stale: string[];
	bookUnreadable: boolean;
	shouldFail: boolean;
	threshold: number;
};

export const evaluateRunExit = (input: {
	staleSections: FailureEntry[];
	indexRead: PreviousJson;
	totalValidators: number;
	nowMs: number;
}): RunExit => {
	const book = indexBookOf(input.indexRead, input.nowMs);
	const carried = input.staleSections.some((entry) => entry.servedPrevious);
	const bookUnreadable = !book.loadable && carried;
	if (!book.loadable && !carried) {
		console.warn(
			"WARN: previous index.json unreadable and nothing is served from previous data — the miss book rebuilds from nothing this run; a forgotten counter pages on its 2nd failed attempt",
		);
	}
	// indexBookOf's sanitizer (the one normalizeStaleRecords filter):
	// expired/corrupt records are not open.
	const previousKeys = book.loadable
		? new Set(book.normalized.keys())
		: new Set<string>();
	const hard: string[] = [];
	const repeats: string[] = [];
	const stale: string[] = [];
	for (const entry of input.staleSections) {
		if (!entry.servedPrevious) {
			hard.push(entry.key);
		} else if (previousKeys.has(entry.key)) {
			repeats.push(entry.key);
		} else {
			stale.push(entry.key);
		}
	}
	return {
		hard,
		repeats,
		stale,
		bookUnreadable,
		shouldFail:
			hard.length > 0 ||
			repeats.length > 0 ||
			bookUnreadable ||
			input.staleSections.length > failureThreshold(input.totalValidators),
		threshold: failureThreshold(input.totalValidators),
	};
};

// The whole untested tail of run(), behind ONE exported pure function so the
// published fields and the gate inputs share a single tested source. run()
// does nothing clever: call this, serialize indexFields verbatim, print the
// gate's verdict, exit on its word. That is what pins the wiring — a dropped
// `stale`, a previous book never reaching the gate, or a totalValidators
// that never reaches the threshold fails the suite here instead of leaving
// the cron permanently green.
export type IndexRunInput = {
	indexRead: PreviousJson;
	staleSections: FailureEntry[];
	refetchedKeys: Set<string>;
	currentVoteAccounts: string[];
	totalValidators: number;
	nowMs: number;
	generatedAt: string;
	epoch: number | null;
	validatorSetSource: string;
	failed: string[];
	failures: string[];
	validators: {
		voteAccount: string;
		identity: string | null;
		name: string | null;
	}[];
};

export const evaluateIndexRun = (input: IndexRunInput): {
	gate: RunExit;
	staleState: StaleRecord[];
	indexFields: Record<string, unknown>;
} => {
	const book = indexBookOf(input.indexRead, input.nowMs);
	const gate = evaluateRunExit(input);
	// The miss book merge happens once, from the now-final sinks (see
	// StaleRecord). An UNREADABLE book merges from nothing — republishing
	// the previous book unchanged is genuinely not achievable when the read
	// failed (its bytes were never parsed and are not retained), so the
	// rebuilt-from-nothing [] goes out with the red run the bookUnreadable
	// arm raises, and that red run is what tells a human to restore the
	// book from the publish history.
	const staleState = buildStaleState(
		book.loadable ? book.stale : [],
		input.staleSections,
		input.refetchedKeys,
		input.currentVoteAccounts,
		input.nowMs,
	);
	return {
		gate,
		staleState,
		// Key ORDER is wire format; must match the published index.json byte
		// layout exactly, one additive key (`stale`) beside the old ones.
		indexFields: {
			$schemaVersion: 1,
			generatedAt: input.generatedAt,
			epoch: input.epoch,
			validatorSetSource: input.validatorSetSource,
			total: input.totalValidators,
			wrote: input.totalValidators - input.failed.length,
			failed: input.failed,
			// Per-validator fetch failures: without them a cron that served
			// stale carries looked clean to a reader of the data. generatedAt
			// already makes index.json change every run, so this cannot cost
			// extra commits. `stale` is the machine-readable miss book beside
			// the human-readable log line: one record per key still served
			// from previous data (when the carry started, when an attempt last
			// touched it, how many consecutive attempts missed it) — the only
			// home the repeat alarm arm has, since per-validator files are
			// timestamp-free and `failures` alone is cadence-blind. Sorted by
			// key, [] when nothing is stale, so its bytes are stable while the
			// state is.
			failures: input.failures,
			stale: staleState,
			validators: input.validators,
		},
	};
};

// Operator-visible renderings of the miss book, exported (and called by
// run()) so the test suite can pin the exact console bytes. The summary
// line names the OLDEST firstStaleAt in the published book — purely
// diagnostic, deterministic (earliest parseable stamp wins; unparseable
// stamps from a tampered file are ignored) — and drops the clause entirely
// when the book is empty. The per-line annotation tags a published failure
// string whose key has an open record with how long it has been stale.
// THE TWO HALVES OF THE SUMMARY LINE HAVE DIFFERENT SOURCES, BY DESIGN
// (pinned by a test): staleCount is gate.stale.length — sections this run
// ATTEMPTED and had to carry — while "oldest since" scans the whole
// published book, which also contains carried-unattempted records, so the
// oldest stamp can legitimately predate every section being counted. The
// headline answers "what did this run just serve from cache"; the clause
// answers "how long has the worst waiter been waiting". A count lower than
// the book's length is therefore normal (silent, non-due carries are in
// the book but not in the count), not an undercount to fix silently.
export const staleSummaryLine = (
	staleCount: number,
	threshold: number,
	staleState: StaleRecord[],
): string => {
	let oldest: string | null = null;
	let oldestMs = Infinity;
	for (const record of staleState) {
		const ms = Date.parse(record.firstStaleAt);
		if (!Number.isNaN(ms) && ms < oldestMs) {
			oldestMs = ms;
			oldest = record.firstStaleAt;
		}
	}
	return (
		`Stale sections served from previous data: ${staleCount} (threshold ${threshold}${
			oldest === null ? "" : `, oldest since ${oldest}`
		}) — not failing`
	);
};

export const annotateFailureLine = (
	failureLine: string,
	staleState: StaleRecord[],
): string => {
	for (const record of staleState) {
		// Published failure strings are `${key} ${detail}`, so the key is the
		// whole line up to the first separator the key itself cannot contain.
		if (failureLine.startsWith(`${record.key} `)) {
			return `${failureLine} (stale since ${record.firstStaleAt})`;
		}
	}
	return failureLine;
};

const stripKeys =
	(keys: string[]) =>
	(data: unknown): unknown => {
		if (!isRecord(data)) {
			return data;
		}
		const copy = { ...data };
		for (const key of keys) {
			delete copy[key];
		}
		return copy;
	};

// Fetches only the sections due this run. Anything not due is carried forward
// at build time and must NOT appear here — a carried section is never marked
// skipped_stale (that reason is internal only, spec 2). Three sinks, fed on
// mutually exclusive paths: a genuine fetch failure lands exactly ONE entry
// in each of `failures` (published wire format) and `staleSections` (gate +
// miss book input, index-aligned); a section that got an AUTHORITATIVE
// ANSWER this run — ok:true, or the expected not_found/not_recorded states —
// adds its key to `refetchedKeys`. The miss book drops such records: the
// page now shows a fresh authoritative payload rather than carried data, and
// an open record left behind could only manufacture a false "second
// consecutive failed attempt" later. When
// buildFiles will serve the previous payload, the collected failure
// says so explicitly and the structured entry (servedPrevious) lets the exit
// gate decide blip vs breakage. Exported with an injectable fetcher so the
// node:test suite can prove the sinks behave on the real code path.
export const fetchDueSections = async (
	baseUrl: string,
	voteAccount: string,
	identity: string | null,
	force: boolean,
	isDue: (section: string) => boolean,
	previousSections: Record<string, unknown> | null,
	failures: string[],
	staleSections: FailureEntry[],
	refetchedKeys: Set<string>,
	fetchJson: (baseUrl: string, endpoint: string) => Promise<unknown> = fetchUpstream,
): Promise<Record<string, Section>> => {
	const due = (section: string) => force || isDue(section);
	const attempts: { section: string; url: string; strip?: string[] }[] = [];
	if (due("ranks")) {
		attempts.push({ section: "ranks", url: `/v1/ranks/${voteAccount}` });
	}
	if (due("bonds")) {
		attempts.push({
			section: "bonds",
			url: `/v1/bonds/${voteAccount}`,
			strip: ["fetchedAt"],
		});
	}
	if (due("delinquency")) {
		attempts.push({
			section: "delinquency",
			url: `/v1/delinquency/${voteAccount}?epochs=30`,
		});
	}
	if (due("blockRewards")) {
		attempts.push({
			section: "blockRewards",
			url: `/v1/block-rewards/${voteAccount}?epochs=15`,
		});
	}
	// sfdp keys off the identity pubkey (not the vote account); no identity,
	// no sfdp. The payload lands inside sections.software.data.sfdp.
	if (identity && due("sfdp")) {
		attempts.push({
			section: "sfdp",
			url: `/v1/sfdp/${identity}`,
			strip: ["checkedAt"],
		});
	}

	const results = await Promise.all(
		attempts.map(async ({ section, url, strip }) => {
			try {
				let data: unknown = await fetchJson(baseUrl, url);
				if (strip) {
					data = stripKeys(strip)(data);
				}
				if (section === "blockRewards" && isRecord(data)) {
					// Empty arrays = the validator does not run the mobile app. That is
					// the intended app gap (spec 0), labelled not_recorded, never scary.
					const epochs = data.epochs;
					const recentBlocks = data.recentBlocks;
					if (
						Array.isArray(epochs) &&
						epochs.length === 0 &&
						Array.isArray(recentBlocks) &&
						recentBlocks.length === 0
					) {
						// An authoritative 200 with the intended app gap
						// (spec 0): the page shows THIS state, not carried
						// data, so it pays off any open miss-book record.
						refetchedKeys.add(failureKey(voteAccount, section));
						return [
							section,
							{
								ok: false,
								reason: "not_recorded",
								detail: "no recorded block rewards (validator opt-in required)",
							} as Section,
						];
					}
				}
				refetchedKeys.add(failureKey(voteAccount, section));
				return [section, { ok: true, data } as Section];
			} catch (error) {
				if (isVoteNotFound(error)) {
					// Not in the current voting set — normal state, spec 2.3.
					// Authoritative answer, so — as for not_recorded above —
					// it pays off any open miss-book record.
					refetchedKeys.add(failureKey(voteAccount, section));
					return [
						section,
						{
							ok: false,
							reason: "not_found",
							detail: "vote account not found in current voting set",
						} as Section,
					];
				}
				const detail = (error as Error).message;
				// The published/log string is index.json wire format and must
				// stay byte-stable; the wording tells the operator whether the
				// page kept its good data, and the structured entry decides
				// (with the exit gate) whether this is a blip or breakage.
				const carriable = hasCarriablePrevious(previousSections, section);
				const key = failureKey(voteAccount, section);
				failures.push(
					`${key} ${detail}${carriable ? ", serving previous data" : ""}`,
				);
				staleSections.push({ key, servedPrevious: carriable });
				return [
					section,
					{ ok: false, reason: "upstream_error", detail } as Section,
				];
			}
		}),
	);

	return Object.fromEntries(results) as Record<string, Section>;
};

// Latest settled cluster epoch: the in-progress epoch is absent upstream, so
// the newest row is the current one. Tolerate out-of-order payloads.
const latestClusterEpoch = (
	epochs: unknown,
): Record<string, unknown> | null => {
	if (!Array.isArray(epochs)) {
		return null;
	}
	let latest: Record<string, unknown> | null = null;
	let latestEpoch = -1;
	for (const epochRow of epochs) {
		if (
			isRecord(epochRow) &&
			typeof epochRow.epoch === "number" &&
			epochRow.epoch > latestEpoch
		) {
			latest = epochRow;
			latestEpoch = epochRow.epoch;
		}
	}
	return latest;
};

const buildSoftwareSection = (
	info: LocalValidatorInfo,
	sfdp: unknown,
): Section => {
	const entry = info.entry;
	if (!entry) {
		// Delisted or missing from the daily snapshot; same ok:false shape spec
		// 2.4 prescribes for missing local data.
		return {
			ok: false,
			reason: "not_found",
			detail: "validator not present in validators.json",
		};
	}
	return {
		ok: true,
		data: {
			version: entry.version,
			commissionPct: entry.commission,
			delinquent: entry.delinquent,
			lastVote: entry.lastVote,
			rootSlot: entry.rootSlot,
			skipRatePct:
				typeof entry.skipRate === "number"
					? roundTo(entry.skipRate * 100, 3)
					: null,
			epochCredits: entry.epochCredits,
			credits: entry.credits,
			activatedStakeSol: entry.activatedStake / 1e9,
			sfdp: isRecord(sfdp) || sfdp === null ? sfdp : null,
		},
	};
};

// Delinquency coverage rows come from a per-minute recorder, so the newest
// row's `endAt` means "watched up to about a minute ago" and therefore differs
// on EVERY read until that epoch closes. Published verbatim it made every
// validator file differ on every run (measured on the live publish: 536 of 536
// files changed, a single field each), which defeats byte-stability entirely —
// ~4 MB re-uploaded four times a day to report a clock.
//
// Rows outside this window cannot move again: upstream ends a closed epoch at
// the NEXT epoch's first sample (delinquency.ts:161), at most one recording
// interval after the boundary. So the trailing not-yet-settled rows are
// dropped, and each one gets published on the first run after it closes — with
// its final value, one change instead of one change per run per epoch.
const SETTLED_WINDOW_MS = 10 * 60_000;
// A validator tracked minutes ago has exactly one row and it is live: dropping
// it would publish an empty history (an empty-state page) to save nothing, so
// the row stays and churns until its epoch closes. Rare, self-healing, bounded.
export const settleDelinquency = (data: unknown, nowMs: number): unknown => {
	if (!isRecord(data) || !Array.isArray(data.epochs)) {
		return data;
	}
	const cutoff = nowMs - SETTLED_WINDOW_MS;
	const settled = (data.epochs as unknown[]).filter((row) => {
		return isRecord(row) && typeof row.endAt === "number" && row.endAt <= cutoff;
	});
	if (settled.length === data.epochs.length) {
		// Nothing live to drop: return the original object so the caller stays
		// byte-identical to the previous publish.
		return data;
	}
	if (settled.length === 0) {
		return data;
	}
	return { ...data, epochs: settled };
};

// Documented estimate (spec 2.4): cluster epoch averages x this validator's
// share of the slots. The UI must label it estimated; we never present it as
// exact.
const buildRewardsSection = (
	info: LocalValidatorInfo,
	clusterLatest: Record<string, unknown> | null,
): Section => {
	const entry = info.entry;
	const totalActiveStake = validatorsJson.totalActiveStake;
	if (
		!entry ||
		clusterLatest === null ||
		typeof clusterLatest.avgRewardsPerLeaderSlotSol !== "number" ||
		typeof clusterLatest.avgMevPerLeaderSlotSol !== "number" ||
		typeof clusterLatest.epoch !== "number" ||
		typeof totalActiveStake !== "number" ||
		totalActiveStake <= 0 ||
		typeof entry.activatedStake !== "number"
	) {
		return {
			ok: false,
			reason: "upstream_error",
			detail: "cluster or validators.json data missing for estimate",
		};
	}
	const leaderSlotsPerEpoch = Math.round(
		(entry.activatedStake / totalActiveStake) * SLOTS_PER_EPOCH,
	);
	return {
		ok: true,
		data: {
			basis: "cluster_epoch_average",
			epoch: clusterLatest.epoch,
			leaderSlotsPerEpoch,
			blockRewardsSol: roundTo(
				leaderSlotsPerEpoch * clusterLatest.avgRewardsPerLeaderSlotSol,
				2,
			),
			mevSol: roundTo(
				leaderSlotsPerEpoch * clusterLatest.avgMevPerLeaderSlotSol,
				2,
			),
			commissionPct: entry.commission,
			clusterAvgRewardsPerLeaderSlotSol:
				clusterLatest.avgRewardsPerLeaderSlotSol,
			clusterEpoch: clusterLatest.epoch,
		},
	};
};

type PhaseA = {
	voteAccount: string;
	info: LocalValidatorInfo;
	previous: unknown | null;
	fresh: Record<string, Section>;
};

// software.current and rewards are local joins: rebuilt every run. Only the
// sfdp payload embedded in software has its own 24 h cadence and is carried
// forward from the previous file's software.data.sfdp. Exported because the
// per-validator publication shape (notably the ranks payload, which is
// published verbatim — see the vault:null test) is pinned by the test suite.
export const buildFiles = (
	phaseA: PhaseA[],
	clusterEpochs: unknown,
	epochFromIndex: number | null,
	// The run's clock origin (same value the cadence clock uses).
	nowMs: number,
): {
	contents: Map<string, string>;
	failed: string[];
	epoch: number | null;
} => {
	const clusterLatest = latestClusterEpoch(clusterEpochs);
	const contents = new Map<string, string>();
	const failed: string[] = [];
	let epoch: number | null = null;

	for (const item of phaseA) {
		const { voteAccount, info, previous, fresh } = item;
		const previousFile = isRecord(previous) ? previous : null;
		const previousSections =
			previousFile && isRecord(previousFile.sections)
				? previousFile.sections
				: null;

		// Final section value: fresh from this run, else carried forward verbatim
		// (an absent key means "not due and never fetched", spec 1); a fresh
		// fetch failure yields to a previous ok:true section (resolveSectionValue).
		const sectionValue = (name: string): Section | undefined => {
			const carried = previousSections?.[name];
			return resolveSectionValue(
				fresh[name],
				isSection(carried) ? carried : undefined,
			);
		};

		const ranksEpoch = (source: Section | undefined): number | null =>
			source &&
			source.ok &&
			isRecord(source.data) &&
			typeof source.data.epoch === "number"
				? source.data.epoch
				: null;
		const ranksSection = sectionValue("ranks");
		const validatorEpoch =
			ranksEpoch(ranksSection) ??
			(typeof previousFile?.epoch === "number" ? previousFile.epoch : null);
		if (validatorEpoch !== null && (epoch === null || validatorEpoch > epoch)) {
			epoch = validatorEpoch;
		}

		// sfdp rides inside the locally rebuilt software section and follows the
		// same rule as resolveSectionValue: a failed 24 h sfdp cycle must not
		// blank out a previously published sfdp payload.
		const previousSoftware = previousSections?.software;
		const previousSfdp =
			isSection(previousSoftware) &&
			previousSoftware.ok &&
			isRecord(previousSoftware.data)
				? (previousSoftware.data.sfdp ?? null)
				: null;
		let sfdp: unknown = null;
		if (fresh.sfdp !== undefined) {
			sfdp =
				isUpstreamFailure(fresh.sfdp) && isRecord(previousSfdp)
					? previousSfdp
					: fresh.sfdp.ok
						? fresh.sfdp.data
						: null;
		} else {
			sfdp = previousSfdp;
		}

		const finalSections: Record<string, Section> = {};
		const put = (name: string, value: Section | undefined): void => {
			if (value !== undefined) {
				finalSections[name] = value;
			}
		};
		put("ranks", ranksSection);
		// Only an ok:true payload gets settled; a failure is published as-is.
		const delinquency = sectionValue("delinquency");
		put(
			"delinquency",
			delinquency !== undefined && delinquency.ok
				? { ...delinquency, data: settleDelinquency(delinquency.data, nowMs) }
				: delinquency,
		);
		put("blockRewards", sectionValue("blockRewards"));
		put("bonds", sectionValue("bonds"));
		put("software", buildSoftwareSection(info, sfdp));
		put("rewards", buildRewardsSection(info, clusterLatest));

		const usable = Object.values(finalSections).some((section) => section.ok);
		if (!usable) {
			failed.push(voteAccount);
		}

		contents.set(
			`validator-metrics/${voteAccount}.json`,
			serialize({
				$schemaVersion: 1,
				voteAccount,
				identity: info.identity,
				epoch: validatorEpoch ?? epochFromIndex ?? null,
				sections: finalSections,
			}),
		);
	}

	return { contents, failed, epoch };
};

// Sort + dedupe + trim the cluster rows so cluster.json stays byte-stable for
// epochs that have already settled.
const normalizeClusterEpochs = (epochs: unknown): Record<string, unknown>[] => {
	if (!Array.isArray(epochs)) {
		return [];
	}
	const byEpoch = new Map<number, Record<string, unknown>>();
	for (const epochRow of epochs) {
		if (isRecord(epochRow) && typeof epochRow.epoch === "number") {
			byEpoch.set(epochRow.epoch, epochRow);
		}
	}
	return [...byEpoch.entries()]
		.sort(([a], [b]) => a - b)
		.map(([, row]) => row)
		.slice(-CLUSTER_EPOCHS_KEEP);
};

const run = async () => {
	const options = parseArgs(process.argv.slice(2));
	// --sample/--votes would truncate index.json to a handful of validators;
	// those demo flags must never publish.
	if ((options.sample || options.votes) && !options.outDir) {
		console.error(
			"--sample and --votes only write to disk; combine with --out-dir instead of publishing a truncated index",
		);
		process.exit(1);
	}

	const startedAt = Date.now();
	const localData = loadLocalValidatorData();
	const failures: string[] = [];
	// Index-aligned with `failures` (pushed at the same two sites): the exit
	// gate and the miss book's input. `failures` itself is published wire
	// format. refetchedKeys records the success path, so the miss book knows
	// which previous records a fresh payload just paid off.
	const staleSections: FailureEntry[] = [];
	const refetchedKeys = new Set<string>();

	// The previous index carries the three things we need: the collapse-gate
	// total, the run-level age clock, and last run's `stale` miss book (the
	// only home for repeat/age alarm state while per-validator files stay
	// timestamp-free). Reading it is non-fatal HERE — but absent-vs-unreadable
	// stays on the read result: evaluateRunExit turns "could not load the
	// book while stale carries were served" into a red run instead of
	// letting a failed read masquerade as "there is no previous data".
	const indexRead = await readPreviousJson(
		"index.json",
		options.outDir,
		options.publishedBaseUrl ?? PUBLISHED_BASE_URL,
	);
	const previousIndex =
		indexRead.status === "found" && isRecord(indexRead.data)
			? indexRead.data
			: null;
	const previousTotal =
		previousIndex && typeof previousIndex.total === "number"
			? previousIndex.total
			: null;
	const previousGeneratedMs =
		previousIndex && typeof previousIndex.generatedAt === "string"
			? Date.parse(previousIndex.generatedAt)
			: NaN;
	const generatedAtValid = !Number.isNaN(previousGeneratedMs);
	const nowMs = Date.now();
	const isDue = (section: string) =>
		isSectionDue(section, nowMs, previousGeneratedMs);

	// Validator set (spec 2.2). Unreadable set: publish nothing, exit non-zero.
	let voteAccounts: string[];
	// What this run publishes, reported on the run-level summary line.
	let setComposition = "explicit --votes";
	if (options.votes) {
		// Explicit --votes is a developer-specified demo set; the collapse gate
		// (which compares against the previous index) does not apply to it.
		voteAccounts = options.votes;
	} else {
		let stakebotSet: string[];
		try {
			stakebotSet = await collectStakebotSet();
		} catch (error) {
			console.error(
				"Validator set could not be read from stakebot, publishing nothing:",
				error,
			);
			process.exit(1);
		}
		if (stakebotSet.length < MIN_SET_SIZE) {
			console.error(
				`Validator set collapsed to ${stakebotSet.length} (< ${MIN_SET_SIZE}), publishing nothing`,
			);
			process.exit(1);
		}
		// Union last on purpose: both stakebot gates above must still abort on a
		// broken stakebot file, which the (bigger, local) site list would
		// otherwise paper over. The previous-total collapse comparison then runs
		// against the UNION size, because the union is what gets published.
		const union = unionValidatorSets(
			stakebotSet,
			collectSiteListPubkeys(localData),
		);
		setComposition = `stakebot ${union.stakebotCount} + site list ${union.siteCount} -> ${union.voteAccounts.length} unique`;
		voteAccounts = union.voteAccounts;
		if (
			previousTotal !== null &&
			previousTotal > 0 &&
			voteAccounts.length < previousTotal * MIN_SET_FRACTION_OF_PREVIOUS
		) {
			console.error(
				`Validator set collapsed to ${voteAccounts.length} (< ${Math.round(
					MIN_SET_FRACTION_OF_PREVIOUS * 100,
				)}% of previous total ${previousTotal}), publishing nothing`,
			);
			process.exit(1);
		}
	}
	const sampleNote = options.sample ? `, --sample ${options.sample}` : "";
	if (options.sample) {
		voteAccounts = voteAccounts.slice(0, options.sample);
	}
	console.log(
		`Validator set: ${voteAccounts.length} vote accounts (${setComposition}${sampleNote}; clock: ${
			generatedAtValid
				? `${Math.round((nowMs - previousGeneratedMs) / 60_000)} min since previous publish)`
				: "no previous index, all sections due)"
		}`,
	);

	// Per-validator fetches: concurrency-capped chunks with a small jittered
	// pause between them, matching bot.ts conventions. Each unit reads its own
	// previous file (for carries) and fetches only the sections due.
	const phaseA: PhaseA[] = [];
	for (let i = 0; i < voteAccounts.length; i += options.concurrency) {
		const chunk = voteAccounts.slice(i, i + options.concurrency);
		const results = await Promise.all(
			chunk.map(async (voteAccount) => {
				const local = localData.get(voteAccount) ?? {
					identity: null,
					name: null,
					entry: null,
				};
				const previous = await fetchPreviousJson(
					`${voteAccount}.json`,
					options.outDir,
					options.publishedBaseUrl ?? PUBLISHED_BASE_URL,
				);
				const previousSections =
					isRecord(previous) && isRecord(previous.sections)
						? previous.sections
						: null;
				// No previous file (or no key in it) => that section is due, spec 2.1.
				const fresh = await fetchDueSections(
					options.baseUrl,
					voteAccount,
					local.identity,
					options.force,
					(section) =>
						!hasPreviousSection(section, previousSections) || isDue(section),
					previousSections,
					failures,
					staleSections,
					refetchedKeys,
				);
				return { voteAccount, info: local, previous, fresh };
			}),
		);
		phaseA.push(...results);
		if (i + options.concurrency < voteAccounts.length) {
			await sleep(200 + Math.floor(Math.random() * 300));
		}
	}

	// Cluster epochs: exactly ONE fetch per run (spec 2.3), ≥30 epochs back.
	// Epoch knowledge comes from the previous index or from ranks payloads we
	// already fetched this run — never a second probe.
	let clusterEpochs: Record<string, unknown>[] | null = null;
	let freshClusterContent: string | null = null;
	// Set (not pushed) on a cluster fetch failure; the entry lands in both
	// sinks only after the previous-cluster.json fallback below has run, so
	// servedPrevious can say what was ACTUALLY served. Pushing inside the
	// catch would hard-wire every transient 502 as red.
	let clusterFetchFailure: string | null = null;
	const ranksEpochValues = phaseA
		.map((item) => item.fresh.ranks)
		.filter((section): section is { ok: true; data: unknown } =>
			Boolean(section && section.ok),
		)
		.map((section) =>
			isRecord(section.data) && typeof section.data.epoch === "number"
				? section.data.epoch
				: null,
		)
		.filter((value): value is number => value !== null);
	const knownEpoch = Math.max(
		typeof previousIndex?.epoch === "number" ? previousIndex.epoch : -1,
		...(ranksEpochValues.length > 0 ? ranksEpochValues : [-1]),
	);
	if (knownEpoch > 0) {
		try {
			const cluster = await fetchUpstream<unknown>(
				options.baseUrl,
				`/v1/cluster-epochs?from=${
					knownEpoch - CLUSTER_EPOCHS_REQUEST_BACK
				}&to=${knownEpoch + CLUSTER_EPOCHS_REQUEST_FORWARD}`,
			);
			clusterEpochs = normalizeClusterEpochs(
				isRecord(cluster) ? cluster.epochs : null,
			);
			if (clusterEpochs.length === 0) {
				throw new Error("cluster-epochs returned no epochs");
			}
			freshClusterContent = serialize({
				$schemaVersion: 1,
				epochs: clusterEpochs,
			});
			// Fresh cluster data pays off any miss book record for this key.
			// Only after the "no epochs" throw above: an empty 200 is NOT a
			// successful refetch and must not wipe the record.
			refetchedKeys.add(failureKey(null, "cluster-epochs"));
		} catch (error) {
			// Recorded, not pushed: the failure line keeps its exact published
			// bytes, but the sink entries wait for the carry decision below.
			clusterFetchFailure = `${failureKey(null, "cluster-epochs")} ${
				(error as Error).message
			}`;
		}
	} else {
		console.error(
			"No epoch knowledge this run (no previous index, no fresh ranks); skipping the cluster-epochs fetch",
		);
	}

	// Previous cluster.json: fallback when this run could not fetch, and the
	// comparison target so an unchanged cluster.json is not re-committed.
	const previousClusterRaw = await fetchPreviousJson(
		"cluster.json",
		options.outDir,
		options.publishedBaseUrl ?? PUBLISHED_BASE_URL,
	);
	if (clusterEpochs === null) {
		const previousCluster = isRecord(previousClusterRaw)
			? normalizeClusterEpochs(previousClusterRaw.epochs)
			: [];
		if (previousCluster.length > 0) {
			clusterEpochs = previousCluster;
		}
	}
	if (clusterFetchFailure !== null) {
		// Pushed here, after the fallback: servedPrevious reflects whether a
		// previous cluster payload was really served. A first run has no
		// fallback at all (clusterEpochs stays null), so it stays fatal. The
		// key is section-only, so the miss book's delisting filter never
		// touches it.
		failures.push(clusterFetchFailure);
		staleSections.push({
			key: failureKey(null, "cluster-epochs"),
			servedPrevious: clusterEpochs !== null,
		});
	}

	const epochFromIndex =
		previousIndex && typeof previousIndex.epoch === "number"
			? previousIndex.epoch
			: null;
	const { contents, failed, epoch } = buildFiles(
		phaseA,
		clusterEpochs,
		epochFromIndex,
		nowMs,
	);

	// The whole tail decision — gate, miss book, and the exact published
	// fields — comes from ONE call (see evaluateIndexRun for why): run()
	// just serializes what it returns and acts on its verdict.
	const { gate, staleState, indexFields } = evaluateIndexRun({
		indexRead,
		staleSections,
		refetchedKeys,
		currentVoteAccounts: voteAccounts,
		totalValidators: voteAccounts.length,
		nowMs,
		generatedAt: new Date().toISOString(),
		epoch: epoch ?? epochFromIndex,
		// Named for what the set actually is since the site-list union: the
		// stakebot targets plus every validator the website has a page for.
		// Free-form on the reader side (z.string()), nothing branches on it.
		validatorSetSource: "stakebot+siteList",
		failed,
		failures,
		validators: phaseA.map((item) => ({
			voteAccount: item.voteAccount,
			identity: item.info.identity,
			name: item.info.name,
		})),
	});

	// Byte-stability: never re-commit a file whose bytes are unchanged (the
	// gate itself is the module-level unchanged(), shared with cluster.json).
	const filesToCommit: { path: string; content: string }[] = [
		{ path: "validator-metrics/index.json", content: serialize(indexFields) },
	];
	if (freshClusterContent !== null) {
		if (options.outDir || !unchanged(previousClusterRaw, freshClusterContent)) {
			filesToCommit.push({
				path: "validator-metrics/cluster.json",
				content: freshClusterContent,
			});
		}
	} else if (isRecord(previousClusterRaw)) {
		// Carry the previous cluster.json forward. Gate it with the same
		// unchanged() comparison the validator files use: serialize(previous)
		// is byte-identical to what is already published, and committing it on
		// every failed-cluster run was pure churn. --out-dir still writes so
		// the on-disk mirror stays complete.
		const carriedContent = serialize(previousClusterRaw);
		if (options.outDir || !unchanged(previousClusterRaw, carriedContent)) {
			filesToCommit.push({
				path: "validator-metrics/cluster.json",
				content: carriedContent,
			});
		}
	}

	let carried = 0;
	for (const item of phaseA) {
		const content = contents.get(
			`validator-metrics/${item.voteAccount}.json`,
		) as string;
		// unchanged(null) === false here is deliberate: if this run could not
		// read a validator's previous file at all, its bytes are unknown and
		// re-committing ~150 byte-identical files beats risking a skip of a
		// file that did change. The fix for the churn is upstream
		// (fetchPreviousJson now retries once to make timeouts rare); the
		// conservative write path is intentionally left alone.
		if (!options.outDir && unchanged(item.previous, content)) {
			carried += 1;
			continue;
		}
		filesToCommit.push({
			path: `validator-metrics/${item.voteAccount}.json`,
			content,
		});
	}

	if (options.outDir) {
		const targetDir = path.join(options.outDir, "validator-metrics");
		fs.mkdirSync(targetDir, { recursive: true });
		for (const file of filesToCommit) {
			fs.writeFileSync(path.join(options.outDir, file.path), file.content);
		}
		console.log(
			`Wrote ${filesToCommit.length} files to ${options.outDir} (no GitHub publish)`,
		);
	} else {
		console.log(
			`Saving ${filesToCommit.length} files to GitHub (${carried} unchanged validator files not re-committed)`,
		);
		// Run-stamped message: with byte-stable files, the commit list is the
		// history of this publisher, and every commit must say which run made
		// it (saveDataToGitHub splits it into batches that share the message).
		await saveDataToGitHub(
			filesToCommit,
			`Publish validator metrics ${new Date(startedAt).toISOString()}`,
		);
	}
	console.log(
		`Run done in ${((Date.now() - startedAt) / 1000).toFixed(1)}s: ${
			voteAccounts.length
		} validators, ${failed.length} without usable data, ${upstreamRequestCount} upstream requests, ${previousFileReadCount} previous-file reads`,
	);

	if (failed.length > 0) {
		console.error(
			`Note: ${failed.length} validator(s) produced no usable data (see index.json failed list)`,
		);
	}

	// Same discipline as bot.ts: publish happened above (a red run still
	// publishes, and the published book is the receipt for what this run
	// saw); then make the workflow red only for what genuinely broke — blank
	// data, a key whose FAILED attempt this run finds an un-expired record
	// already open in the miss book (second consecutive failed attempt; the
	// run that merely carried it in between stays green, and a record too
	// quiet to be "consecutive" is expired before it can page), a miss book
	// that could not be loaded while stale carries were being served, or an
	// outage too big to be a blip. The whole decision lives in
	// evaluateIndexRun/evaluateRunExit (exported, tested on the real path).
	// First blips served from previous data are loud but green.
	// One source for the headline count: exactly the classified entries, so
	// the count, the reason list and shouldFail can never disagree. (The
	// book-unreadable arm does an exit 1 via shouldFail but adds no count:
	// it is not a fetch failure, and it can only arm when at least one
	// carried entry is already counted in `stale`.)
	const failureCount =
		gate.hard.length + gate.repeats.length + gate.stale.length;
	if (gate.shouldFail) {
		const reasons: string[] = [];
		if (gate.hard.length > 0) {
			reasons.push(
				`${gate.hard.length} had no previous data to serve (reader would see blanks)`,
			);
		}
		if (gate.repeats.length > 0) {
			reasons.push(
				`${gate.repeats.length} failed again with their miss book record already open (second consecutive failed attempt)`,
			);
		}
		if (failureCount > gate.threshold) {
			reasons.push(
				`${failureCount} failures is over the systematic-outage threshold ${gate.threshold}`,
			);
		}
		if (gate.bookUnreadable) {
			reasons.push(
				"previous index.json unreadable: the miss book could not be loaded, so stale carries cannot be verified and republishing would reset it",
			);
		}
		console.error(
			`Failing run: ${failureCount} fetch failure(s) (${reasons.join("; ")}); data for everything else was still saved:`,
		);
		for (const failure of failures) {
			console.error(` - ${annotateFailureLine(failure, staleState)}`);
		}
		process.exit(1);
	} else if (gate.stale.length > 0) {
		// Green path: loud about the carries on the normal stream — a healthy
		// run must not put its summary into the Actions error annotations.
		console.log(staleSummaryLine(gate.stale.length, gate.threshold, staleState));
	}
};

// Entry point (spec 5: bare run()). Guarded because the cadence clock and
// the section resolver are pure helpers that this repo's node:test suite
// imports — an unguarded run() would launch a live publisher pass at import
// time. Running this file as a script is unaffected.
if (require.main === module) {
	run();
}
