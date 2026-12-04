import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	CADENCE_GRACE_MS,
	annotateFailureLine,
	buildFiles,
	buildStaleState,
	collectSiteListPubkeys,
	evaluateIndexRun,
	evaluateRunExit,
	type PreviousJson,
	failureKey,
	failureThreshold,
	type FailureEntry,
	fetchDueSections,
	hasPreviousSection,
	isSectionDue,
	readPreviousJson,
	resolveSectionValue,
	sectionCadenceMs,
	settleDelinquency,
	type Section,
	staleSummaryLine,
	type StaleRecord,
	unchanged,
	unionValidatorSets,
} from "./validator-metrics";
import { FetchJsonError } from "./helpers/metricsFetch";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// Fixed "now": 2026-10-07T12:00:00Z.
const NOW = Date.UTC(2026, 9, 7, 12, 0, 0);

// --- Cadence clock (grace window) ---

test("cadence: a section exactly at its refresh age is due", () => {
	assert.equal(isSectionDue("delinquency", NOW, NOW - 6 * HOUR), true);
	assert.equal(isSectionDue("blockRewards", NOW, NOW - 6 * HOUR), true);
	assert.equal(isSectionDue("ranks", NOW, NOW - 12 * HOUR), true);
	assert.equal(isSectionDue("bonds", NOW, NOW - 24 * HOUR), true);
	assert.equal(isSectionDue("sfdp", NOW, NOW - 24 * HOUR), true);
});

test("cadence: age minus 29 minutes is due (grace absorbs run overrun and cron jitter)", () => {
	assert.equal(
		isSectionDue("delinquency", NOW, NOW - (6 * HOUR - 29 * MINUTE)),
		true,
	);
	assert.equal(
		isSectionDue("ranks", NOW, NOW - (12 * HOUR - 29 * MINUTE)),
		true,
	);
	assert.equal(
		isSectionDue("bonds", NOW, NOW - (24 * HOUR - 29 * MINUTE)),
		true,
	);
});

test("cadence: age minus 31 minutes is not due yet (grace window is bounded)", () => {
	assert.equal(CADENCE_GRACE_MS, 30 * MINUTE);
	assert.equal(
		isSectionDue("delinquency", NOW, NOW - (6 * HOUR - 31 * MINUTE)),
		false,
	);
	assert.equal(
		isSectionDue("ranks", NOW, NOW - (12 * HOUR - 31 * MINUTE)),
		false,
	);
	assert.equal(
		isSectionDue("bonds", NOW, NOW - (24 * HOUR - 31 * MINUTE)),
		false,
	);
});

test("cadence: missing/unparseable previous generatedAt makes every section due", () => {
	for (const section of [
		"ranks",
		"bonds",
		"sfdp",
		"delinquency",
		"blockRewards",
	]) {
		assert.equal(isSectionDue(section, NOW, NaN), true);
	}
});

test("cadence: future-dated generatedAt (clock skew) is due, never a negative-elapsed 'not due'", () => {
	assert.equal(isSectionDue("delinquency", NOW, NOW + 90 * MINUTE), true);
	assert.equal(isSectionDue("ranks", NOW, NOW + 12 * HOUR), true);
	assert.equal(isSectionDue("bonds", NOW, NOW + 48 * HOUR), true);
});

// --- Failed fetch vs previous section ---

const previousOk: Section = { ok: true, data: { epoch: 1051 } };
const freshFailure: Section = {
	ok: false,
	reason: "upstream_error",
	detail: "HTTP 500",
};

test("a failed fetch serves the previous ok:true payload instead of the failure", () => {
	assert.equal(resolveSectionValue(freshFailure, previousOk), previousOk);
});

test("a failed fetch with a previous that was itself an upstream_error serves the new failure (nothing to swallow into)", () => {
	const previousFailed: Section = {
		ok: false,
		reason: "upstream_error",
		detail: "HTTP 500",
	};
	assert.equal(resolveSectionValue(freshFailure, previousFailed), freshFailure);
});

// A blip must not repaint the page. Had the fetch SUCCEEDED it would have
// published the very same authoritative ok:false payload, so a failed fetch
// keeps it: flipping a calm "opt-in required" card to "upstream_error" on a
// day nothing about the data changed would make a gateway wobble look like
// data loss (and the previous file already carries these exact bytes).
test("a blip over a previous not_recorded keeps the authoritative not_recorded, never upstream_error", () => {
	const previousNotRecorded: Section = {
		ok: false,
		reason: "not_recorded",
		detail: "no recorded block rewards (validator opt-in required)",
	};
	assert.equal(
		resolveSectionValue(freshFailure, previousNotRecorded),
		previousNotRecorded,
	);
});

test("a blip over a previous not_found keeps the authoritative not_found", () => {
	const previousNotFound: Section = {
		ok: false,
		reason: "not_found",
		detail: "vote account not found in current voting set",
	};
	assert.equal(
		resolveSectionValue(freshFailure, previousNotFound),
		previousNotFound,
	);
});

test("not_found is a real state change, not a fetch failure: it replaces a previous ok:true", () => {
	const notFound: Section = {
		ok: false,
		reason: "not_found",
		detail: "vote account not found in current voting set",
	};
	assert.equal(resolveSectionValue(notFound, previousOk), notFound);
});

test("a successful fetch replaces the previous; an absent fresh section carries forward", () => {
	const freshOk: Section = { ok: true, data: { epoch: 1052 } };
	assert.equal(resolveSectionValue(freshOk, previousOk), freshOk);
	assert.equal(resolveSectionValue(undefined, previousOk), previousOk);
	assert.equal(resolveSectionValue(undefined, undefined), undefined);
});

// --- Commit churn gate ---

test("unchanged() skips re-committing a blob identical to the serialized previous (cluster-carry gate too)", () => {
	const blob = `${JSON.stringify(previousOk, null, 2)}\n`;
	assert.equal(unchanged(previousOk, blob), true);
});

test("unchanged(null) is false: an unreadable previous file conservatively re-commits", () => {
	assert.equal(unchanged(null, "anything\n"), false);
});

// --- The sfdp cadence gate (regression: sfdp was fetched for EVERY validator
// on EVERY run because its previous key is nested inside software.data, so a
// top-level previousSections["sfdp"] lookup is always undefined and the 24 h
// clock never applied). Shape below mirrors what buildSoftwareSection writes,
// and the live --base-url proxy run re-proves it against real output. ---

const sfdpPayload = { identity: "ident", participant: { state: "Approved" } };
const publishedSections: Record<string, unknown> = {
	ranks: { ok: true, data: { epoch: 1051 } },
	software: { ok: true, data: { version: "2.2.14", sfdp: sfdpPayload } },
};

test("sfdp nested inside software.data counts as a previous section", () => {
	assert.equal(hasPreviousSection("sfdp", publishedSections), true);
	assert.equal(hasPreviousSection("ranks", publishedSections), true);
});

test("sfdp absent / null / unpublished-software all read as 'never fetched'", () => {
	assert.equal(hasPreviousSection("sfdp", null), false);
	assert.equal(hasPreviousSection("sfdp", {}), false);
	assert.equal(
		hasPreviousSection("sfdp", {
			software: { ok: true, data: { version: "2.2.14", sfdp: null } },
		}),
		false,
	);
	// A missing identity publishes software without sfdp at all.
	assert.equal(
		hasPreviousSection("sfdp", { software: { ok: true, data: {} } }),
		false,
	);
	// A software section that itself failed carries no sfdp either.
	assert.equal(
		hasPreviousSection("sfdp", {
			software: { ok: false, reason: "not_found", detail: "gone" },
		}),
		false,
	);
});

test("a stored sfdp makes the 24 h clock authoritative again", () => {
	const now = Date.UTC(2026, 9, 7, 12);
	// 1 h after the previous publish: present-and-fresh must NOT be refetched.
	assert.equal(hasPreviousSection("sfdp", publishedSections), true);
	assert.equal(isSectionDue("sfdp", now, now - HOUR), false);
	// 24 h on the clock: now due, grace notwithstanding.
	assert.equal(isSectionDue("sfdp", now, now - 24 * HOUR), true);
});

// --- Published validator set: stakebot UNION this repo's own validator list ---
// The stakebot stats file covers only a fraction of the validators the website
// has detail pages for, so a stakebot-only set left most Metrics tabs blank.
// The union must stay deterministic (it drives index.json order), must not
// invent keys, and must never be smaller than the stakebot set.

// 32-char base58-shaped stand-in vote accounts (alphabet excludes 0/O/I/l).
const voteKey = (label: string): string => label.padEnd(32, "z");
const localInfo = (identity: string | null, name: string | null) => ({
	identity,
	name,
	entry: null,
});

test("union: stakebot keys come first in source order, then the site list in validators.json order", () => {
	const stakebot = [voteKey("sbA"), voteKey("sbB"), voteKey("sbC")];
	const siteList = [voteKey("siteA"), voteKey("siteB")];
	const union = unionValidatorSets(stakebot, siteList);
	assert.deepEqual(union.voteAccounts, [...stakebot, ...siteList]);
	assert.equal(union.stakebotCount, 3);
	assert.equal(union.siteCount, 2);
});

test("union: a vote account listed by both sources appears exactly once, at its stakebot position", () => {
	const shared = voteKey("shared");
	const union = unionValidatorSets(
		[voteKey("sbA"), shared, voteKey("sbB")],
		[voteKey("siteA"), shared, voteKey("siteB"), shared],
	);
	assert.deepEqual(union.voteAccounts, [
		voteKey("sbA"),
		shared,
		voteKey("sbB"),
		voteKey("siteA"),
		voteKey("siteB"),
	]);
	// siteCount reports the (already de-duped) source list it was handed.
	assert.equal(union.siteCount, 4);
	assert.equal(new Set(union.voteAccounts).size, union.voteAccounts.length);
});

test("the published set is never smaller than the stakebot-only set", () => {
	const stakebot = [voteKey("sbA"), voteKey("sbB"), voteKey("sbC")];
	for (const siteList of [
		[],
		[voteKey("sbA")],
		[voteKey("siteA"), voteKey("sbB"), voteKey("siteB")],
	]) {
		const union = unionValidatorSets(stakebot, siteList);
		assert.ok(union.voteAccounts.length >= stakebot.length);
		for (const vote of stakebot) {
			assert.ok(union.voteAccounts.includes(vote));
		}
	}
});

test("site list: only validators.json rows the website has a page for, in validators.json order", () => {
	const siteList = collectSiteListPubkeys(
		new Map([
			[voteKey("siteA"), localInfo("identA", "Figment")],
			// No validatorInfo.json entry for this identity -> the website has
			// no page for it -> deliberately excluded.
			[voteKey("noInfo"), localInfo("identUnknown", null)],
			// No identity at all -> nothing to join on.
			[voteKey("noIdentity"), localInfo(null, null)],
			[voteKey("siteB"), localInfo("identB", "Helius")],
			// Malformed shape never enters the published set, same as the
			// stakebot source.
			["not-a-valid-base58-vote-account-at-all-!!", localInfo("identC", "Bad")],
		]),
	);
	assert.deepEqual(siteList, [voteKey("siteA"), voteKey("siteB")]);
});

// --- ranks publication for validators outside The Vault's peer group ---
// The `vault` cell (stake.vault / performance.vault) is null for
// validators outside The Vault's peer group — now the MAJORITY of the published
// set (Figment is global rank 1/681 with no Vault group). The payload is a
// verbatim passthrough, so it must never be coerced to 0 or reshaped. Payloads
// below are the real upstream shapes.

const VOTE = voteKey("published");

type PublishedFile = {
	sections: Record<string, { ok: boolean; data: Record<string, unknown> }>;
};

const publishedFile = (
	ranksData: unknown,
): { raw: string; file: PublishedFile } => {
	const { contents } = buildFiles(
		[
			{
				voteAccount: VOTE,
				info: localInfo("ident", "Figment"),
				previous: null,
				fresh: { ranks: { ok: true, data: ranksData } },
			},
		],
		null,
		null,
		PUBLISH_NOW,
	);
	const raw = contents.get(`validator-metrics/${VOTE}.json`) as string;
	return { raw, file: JSON.parse(raw) as PublishedFile };
};

const publishedRanks = (file: PublishedFile) => file.sections.ranks;

// stake.vault / performance.vault, the cell the Metrics tab renders.
const vaultCell = (data: Record<string, unknown>, group: string): unknown =>
	(data[group] as Record<string, unknown>)["vault"];

// The publish clock, pinned so delinquency settling is testable (the run passes
// the same now it uses for the cadence clock).
const PUBLISH_NOW = Date.UTC(2026, 9, 8, 12, 0, 0);
const MIN = 60_000;

const coverageRow = (epoch: number, endAt: number) => ({
	epoch,
	startAt: endAt - 1000 * MIN,
	endAt,
	partial: false,
	delinquentMs: 0,
	incidents: 0,
});

test("settleDelinquency drops the still-watched row and keeps every closed one", () => {
	const data = {
		votePubkey: VOTE,
		epochs: [
			coverageRow(1049, PUBLISH_NOW - 3000 * MIN),
			coverageRow(1050, PUBLISH_NOW - 2000 * MIN),
			// The live epoch: its endAt is "a minute ago" and moves every read.
			coverageRow(1051, PUBLISH_NOW - MIN),
		],
		incidents: [],
	};
	const settled = settleDelinquency(data, PUBLISH_NOW) as typeof data;
	assert.deepEqual(
		settled.epochs.map((r) => r.epoch),
		[1049, 1050],
	);
	// Everything besides the dropped row survives verbatim, incidents included.
	assert.equal(settled.votePubkey, VOTE);
	assert.deepEqual(settled.epochs[1], data.epochs[1]);
});

test("settleDelinquency returns the same object when nothing is live", () => {
	const data = { epochs: [coverageRow(1050, PUBLISH_NOW - 400 * MIN)], incidents: [] };
	// Identity, not an equal copy: this is what keeps a quiet run byte-identical
	// instead of rewriting the file with a re-serialized payload.
	assert.equal(settleDelinquency(data, PUBLISH_NOW), data);
});

test("settleDelinquency never publishes an empty history", () => {
	// A validator tracked minutes ago has one row and it is live.
	const data = { epochs: [coverageRow(1051, PUBLISH_NOW - MIN)], incidents: [] };
	assert.equal(settleDelinquency(data, PUBLISH_NOW), data);
});

test("settleDelinquency is idempotent and ignores payloads it cannot read", () => {
	const data = {
		epochs: [coverageRow(1050, PUBLISH_NOW - 500 * MIN), coverageRow(1051, PUBLISH_NOW)],
	};
	const once = settleDelinquency(data, PUBLISH_NOW);
	assert.deepEqual(settleDelinquency(once, PUBLISH_NOW), once);
	for (const junk of [null, undefined, 42, "x", {}, { epochs: "not-an-array" }]) {
		assert.deepEqual(settleDelinquency(junk, PUBLISH_NOW), junk);
	}
});

test("published bytes carry no live delinquency row", () => {
	const { contents } = buildFiles(
		[
			{
				voteAccount: VOTE,
				info: localInfo("ident", "Figment"),
				previous: null,
				fresh: {
					ranks: { ok: true, data: FIGMENT_RANKS },
					delinquency: {
						ok: true,
						data: {
							votePubkey: VOTE,
							epochs: [
								coverageRow(1050, PUBLISH_NOW - 400 * MIN),
								coverageRow(1051, PUBLISH_NOW - 2 * MIN),
							],
							incidents: [],
						},
					},
				},
			},
		],
		null,
		1051,
		PUBLISH_NOW,
	);
	const published = JSON.parse(
		contents.get(`validator-metrics/${VOTE}.json`) as string,
	) as PublishedFile;
	const epochs = (published.sections.delinquency.data as { epochs: { epoch: number }[] })
		.epochs;
	assert.deepEqual(
		epochs.map((r) => r.epoch),
		[1050],
	);
});

// Live /v1/ranks/CcaHc2L43ZWjwCHART3oZoJvHLAe9hzT2DJNUpBzoTN1 (Figment).
const FIGMENT_RANKS = {
	epoch: 1051,
	stakeSol: 17653054.750562392,
	creditsLastEpoch: 6899849,
	country: "Germany",
	continent: "Europe",
	stake: {
		global: { rank: 1, of: 681 },
		vault: null,
		country: { rank: 1, of: 192 },
		continent: { rank: 1, of: 414 },
	},
	performance: {
		global: { rank: 428, of: 677 },
		vault: null,
		country: { rank: 153, of: 192 },
		continent: { rank: 312, of: 414 },
	},
};

// Live /v1/ranks/mesh3Px7WMi7Dkxke4ZZBULoKHM6sp37wKtg4DwPqPY (the Vault's own
// operator-facing node: global AND vault ranks).
const MESH_RANKS = {
	epoch: 1051,
	stakeSol: 110676.30401641,
	creditsLastEpoch: 6900019,
	country: "Lithuania",
	continent: "Europe",
	stake: {
		global: { rank: 481, of: 681 },
		vault: { rank: 121, of: 157 },
		country: { rank: 17, of: 18 },
		continent: { rank: 309, of: 414 },
	},
	performance: {
		global: { rank: 334, of: 677 },
		vault: { rank: 91, of: 157 },
		country: { rank: 14, of: 18 },
		continent: { rank: 265, of: 414 },
	},
};

test("ranks: no Vault peer group publishes vault: null (key present, never coerced to 0)", () => {
	const { raw, file } = publishedFile(FIGMENT_RANKS);
	const ranks = publishedRanks(file);
	assert.equal(ranks.ok, true);
	// Verbatim: no coercion, no dropped or reordered keys.
	assert.deepEqual(ranks.data, FIGMENT_RANKS);
	assert.equal(vaultCell(ranks.data, "stake"), null);
	assert.equal(vaultCell(ranks.data, "performance"), null);
	assert.equal(raw.match(/"vault": null/g)?.length, 2);
	assert.doesNotMatch(raw, /"vault":\s*0\b/);
});

test("ranks: a payload with no vault key at all is published without one (nothing is back-filled)", () => {
	const { raw, file } = publishedFile({
		epoch: 1051,
		stake: { global: { rank: 679, of: 681 } },
	});
	const ranks = publishedRanks(file);
	assert.equal(ranks.ok, true);
	assert.deepEqual(ranks.data, { epoch: 1051, stake: { global: { rank: 679, of: 681 } } });
	assert.doesNotMatch(raw, /"vault"/);
});

test("ranks: a validator with a Vault peer group keeps its vault ranks verbatim", () => {
	const { raw, file } = publishedFile(MESH_RANKS);
	const ranks = publishedRanks(file);
	assert.equal(ranks.ok, true);
	assert.deepEqual(ranks.data, MESH_RANKS);
	assert.deepEqual(vaultCell(ranks.data, "stake"), { rank: 121, of: 157 });
	assert.deepEqual(vaultCell(ranks.data, "performance"), { rank: 91, of: 157 });
	assert.ok(!raw.includes('"vault": null'));
});

// --- Run 46795186384 exit gate + the index.json miss book (`stale`) ---
// Transient blips are loud-but-green; real breakage stays red. The miss book
// is the ONLY run-spanning state: one record per key still served from
// previous data, counting consecutive ATTEMPTED misses and dating the first
// carry (firstStaleAt = a human diagnostic, rendered on the summary lines).
// It lives in index.json — the one artifact that changes every run — because
// per-validator files are deliberately timestamp-free (byte stability) and a
// history kept only at attempt time is invisible exactly when it matters:
// sfdp is due ~daily while the cron fires every ~6 h, so most runs never
// attempt it at all. Policy: an attempted miss against an already-open
// record is RED (second consecutive failed attempt); a carried-but-unattempted
// record is not a miss and stays green. Everything below goes through
// buildStaleState / evaluateRunExit / the console formatters, the exact calls
// run() makes, so gutting the gate fails the suite instead of silently
// un-alarming the cron.

const gateEntry = (
	voteAccount: string | null,
	section: string,
	servedPrevious: boolean,
): FailureEntry => ({ key: failureKey(voteAccount, section), servedPrevious });

// A miss book record whose firstStaleAt is ageMs before the gate's NOW.
// lastTouchedAt stamps NOW (alive by the expiry rule below) unless the test
// says when the section was last actually attempted and missed.
const staleRec = (
	key: string,
	ageMs: number,
	misses: number,
	touchedAgoMs = 0,
): StaleRecord => ({
	key,
	firstStaleAt: new Date(NOW - ageMs).toISOString(),
	lastTouchedAt: new Date(NOW - touchedAgoMs).toISOString(),
	misses,
});

const NO_FETCHES = new Set<string>();

// The found index.json shape the gate reads: a record whose `stale` is the
// book. Anything not array under `stale` is FIX 1d (unloadable book); pass
// an explicit indexRead for absent/unreadable/legacy.
const gate = (
	staleSections: FailureEntry[],
	previousStale: unknown = [],
	totalValidators = 525,
) =>
	evaluateRunExit({
		staleSections,
		indexRead: { status: "found", data: { stale: previousStale } },
		totalValidators,
		nowMs: NOW,
	});

test("cadence-gap replay: an sfdp miss survives runs that never attempt it and pages at its very next failed attempt", () => {
	const key = failureKey(VOTE, "sfdp");
	const votes = [VOTE];
	const entry = gateEntry(VOTE, "sfdp", true);

	// Run 1 (NOW): sfdp due, attempt fails, carried. Nothing in the book yet
	// => first miss, loud but GREEN.
	assert.equal(gate([entry], []).shouldFail, false);
	const state1 = buildStaleState([], [entry], NO_FETCHES, votes, NOW);
	assert.deepEqual(state1, [
		{
			key,
			firstStaleAt: new Date(NOW).toISOString(),
			lastTouchedAt: new Date(NOW).toISOString(),
			misses: 1,
		},
	]);

	// Run 2 (NOW + 6 h): the cron fires but sfdp is not due — NOT ATTEMPTED.
	// The record must carry forward byte-for-byte (no miss counted => GREEN,
	// no red despite the open record): this is the case that was structurally
	// dead before the miss book, and it must not page on its own.
	assert.equal(gate([], state1).shouldFail, false);
	const state2 = buildStaleState(state1, [], NO_FETCHES, votes, NOW + 6 * HOUR);
	assert.deepEqual(state2, state1);

	// Run 3 (NOW + 24 h): due again, the attempt FAILS again, and the book it
	// began with already records this key => at least the second consecutive
	// failed attempt => RED, no age threshold to wait out. A red run still
	// publishes (publish precedes any exit), so the book keeps the receipt.
	const red = gate([entry], state2);
	assert.equal(red.shouldFail, true);
	assert.deepEqual(red.repeats, [key]);
	assert.deepEqual(red.stale, []);
	assert.deepEqual(red.hard, []);
	const state3 = buildStaleState(state2, [entry], NO_FETCHES, votes, NOW + 24 * HOUR);
	assert.deepEqual(state3, [
		{
			key,
			firstStaleAt: new Date(NOW).toISOString(),
			// the attempt stamps lastTouchedAt (the carry in run 2 did not):
			// the repeat arm is only honest if this remembers the TOUCH.
			lastTouchedAt: new Date(NOW + 24 * HOUR).toISOString(),
			misses: 2,
		},
	]);
});

test("gate: one blip whose next attempt succeeds is never red (the anti-false-red guarantee)", () => {
	const entry = gateEntry(VOTE, "sfdp", true);
	// Run 1: blip, carried, green; the book opens at misses 1.
	assert.equal(gate([entry], []).shouldFail, false);
	const state1 = buildStaleState([], [entry], NO_FETCHES, [VOTE], NOW);
	assert.deepEqual(state1, [
		{
			key: entry.key,
			firstStaleAt: new Date(NOW).toISOString(),
			lastTouchedAt: new Date(NOW).toISOString(),
			misses: 1,
		},
	]);
	// Run 2: the next attempt at the key SUCCEEDS -> the record is paid off
	// and gone; every run in between stayed green.
	assert.equal(gate([], state1).shouldFail, false);
	const state2 = buildStaleState(state1, [], new Set([entry.key]), [VOTE], NOW + 6 * HOUR);
	assert.deepEqual(state2, []);
	// Run 3: a fresh blip much later starts a brand-new book at misses 1 —
	// green again. A key that only ever blips can never accumulate the open
	// record the repeat arm trips on.
	assert.equal(gate([entry], state2).shouldFail, false);
	const state3 = buildStaleState(state2, [entry], NO_FETCHES, [VOTE], NOW + 200 * HOUR);
	assert.deepEqual(state3, [
		{
			key: entry.key,
			firstStaleAt: new Date(NOW + 200 * HOUR).toISOString(),
			lastTouchedAt: new Date(NOW + 200 * HOUR).toISOString(),
			misses: 1,
		},
	]);
});

test("miss book: a paid-off refetch drops the record; delisted votes are dropped; vote-less keys are exempt", () => {
	const sfdpKey = failureKey(VOTE, "sfdp");
	const ranksKey = failureKey(VOTE, "ranks");
	const clusterKey = failureKey(null, "cluster-epochs");
	const goneKey = failureKey(voteKey("delisted"), "bonds");
	const previous = [
		staleRec(sfdpKey, HOUR, 1),
		staleRec(ranksKey, HOUR, 1),
		staleRec(clusterKey, HOUR, 4),
		staleRec(goneKey, HOUR, 5),
	];
	// This run: ranks fetched fine (paid off), sfdp failed and was carried,
	// cluster-epochs and the delisted validator were not attempted.
	const state = buildStaleState(
		previous,
		[gateEntry(VOTE, "sfdp", true)],
		new Set([ranksKey]),
		[VOTE],
		NOW,
	);
	assert.deepEqual(state, [
		// untouched: every field (both stamps and misses) carried verbatim —
		// lastTouchedAt remembers the old touch, the clock cannot launder it.
		{ ...staleRec(clusterKey, HOUR, 4) },
		{
			key: sfdpKey,
			firstStaleAt: staleRec(sfdpKey, HOUR, 0).firstStaleAt,
			lastTouchedAt: new Date(NOW).toISOString(), // this run's attempt
			misses: 2,
		},
	]);
	// A refetched key is simply gone from the published list...
	assert.ok(!state.some((r) => r.key === ranksKey));
	// ...and, having no entry this run, cannot make the gate red either.
	assert.equal(gate([], previous).shouldFail, false);
});

test("gate: a record merely CARRIED across cadence gaps never pages until the key is attempted again", () => {
	// An sfdp record two days into its window that no run has attempted
	// since (a section the clock only revisits rarely): an unattempted open
	// record is not a miss => green; the moment an attempt fails against it
	// => RED via repeats, no age threshold in between. (A record whose last
	// real touch is TOO old is expired and can never page a repeat — the
	// expiry tests below pin that half.)
	const entry = gateEntry(VOTE, "sfdp", true);
	const open = [staleRec(entry.key, 40 * HOUR, 1, 40 * HOUR)];
	assert.equal(gate([], open).shouldFail, false);
	assert.equal(gate([entry], open).shouldFail, true);
	const red = gate([entry], open);
	assert.deepEqual(red.repeats, [entry.key]);
	// The gate does not even read firstStaleAt/misses: a merely-EXISTING
	// record with a live lastTouchedAt is the whole trigger.
	const garbageStamp = [
		{
			key: entry.key,
			firstStaleAt: "nonsense",
			lastTouchedAt: new Date(NOW - HOUR).toISOString(),
			misses: 1,
		},
	];
	assert.equal(gate([entry], garbageStamp).shouldFail, true);
});

test("miss book: previousStale is untrusted published data; junk never throws, only live records count", () => {
	const entry = gateEntry(VOTE, "sfdp", true);
	// A found index whose stale key is simply absent (the pre-feature
	// shape): normal empty book => the carried entry reads as a first
	// blip (NOT the FIX 1d unloadable path — a missing key is "no book",
	// junk under the key is "unreadable book", pinned by the gate test).
	assert.deepEqual(gate([entry], undefined).stale, [entry.key]);
	// Arrays whose sanitization survives NOTHING and sheds NOTHING as
	// merely-expired are a CORRUPTED book, not an empty one — same blocker
	// class as {stale: "corrupt"}, reached by another route, so they now
	// take the bookUnreadable RED path. (Previous rounds pinned these as
	// trusted-green; that was the wipe hole closed this round, so the
	// expected result is updated here deliberately.) All-non-record
	// members, all keyless members and all-dead-stamp members are the
	// three malformed shapes; a MIX that keeps a survivor stays loadable
	// (normal sanitize tolerance, red below only via the repeats arm).
	const keylessJunk = [
		7,
		"string member",
		{ firstStaleAt: new Date(NOW - 100 * HOUR).toISOString(), misses: 9 }, // no key
		{ key: 42, misses: 9 }, // key not a string
		[],
	];
	const dead = [
		// string key but no usable lastTouchedAt: MALFORMED (a member
		// without the stamp the expiry discipline hangs on is junk, not an
		// old record), and an all-junk book is corrupt.
		{ key: entry.key, firstStaleAt: "not a date", misses: "lots" },
		{ key: entry.key, misses: Infinity },
	];
	for (const junk of [[1, "x", null, 4.5], keylessJunk, dead]) {
		const result = gate([entry], junk);
		assert.equal(result.shouldFail, true);
		assert.equal(result.bookUnreadable, true);
		assert.deepEqual(result.repeats, []);
	}
	// Mix (one malformed member, one live record) is still a loadable
	// book: the live page open => RED via repeats, bookUnreadable false —
	// corruption is only "everything dropped as junk, nothing as expired".
	const mixed = [
		{ key: "junk member, unparseable", misses: 3 }, // no lastTouchedAt => malformed
		staleRec(entry.key, HOUR, 1),
	];
	const mixedResult = gate([entry], mixed);
	assert.equal(mixedResult.bookUnreadable, false);
	assert.deepEqual(mixedResult.repeats, [entry.key]);
	// buildStaleState does NOT classify (only the gate's book classifier
	// does), so the same all-dead book still merges as a fresh first miss
	// rather than incrementing.
	assert.deepEqual(buildStaleState(dead, [entry], NO_FETCHES, [VOTE], NOW), [
		{
			key: entry.key,
			firstStaleAt: new Date(NOW).toISOString(),
			lastTouchedAt: new Date(NOW).toISOString(),
			misses: 1, // not 2: the dead record never counted
		},
	]);
	// With lastTouchedAt sane, the OTHER fields may be garbage and are
	// sanitized (missing/garbage firstStaleAt -> now, missing/non-finite
	// misses -> 1): the record is live, so the trigger fires and the merge
	// increments to 2.
	const alive = [
		{
			key: entry.key,
			firstStaleAt: "not a date",
			misses: "lots",
			lastTouchedAt: new Date(NOW - HOUR).toISOString(),
		},
		{ key: entry.key, misses: Infinity, lastTouchedAt: new Date(NOW - HOUR).toISOString() },
	];
	assert.equal(gate([entry], alive).shouldFail, true);
	assert.deepEqual(
		buildStaleState(alive, [entry], NO_FETCHES, [VOTE], NOW),
		[
			{
				key: entry.key,
				firstStaleAt: new Date(NOW).toISOString(),
				lastTouchedAt: new Date(NOW).toISOString(),
				misses: 2,
			},
		],
	);
});

test("gate expiry: a months-quiet record cannot manufacture a second consecutive failed attempt", () => {
	// sfdp cadence 24 h -> window 3 x 24 h = 72 h (FIX 2's whole point:
	// sfdp stops being attempted when identity goes null, and an
	// unattempted section never clears its record — months later ONE
	// genuine 502 must be a first blip, never a "second consecutive failed
	// attempt" lie).
	const entry = gateEntry(VOTE, "sfdp", true);
	const quiet = [
		staleRec(entry.key, 200 * HOUR, 4, 80 * HOUR), // 80 h since the last real touch
	];
	assert.equal(gate([], quiet).shouldFail, false);
	const result = gate([entry], quiet);
	assert.equal(result.shouldFail, false);
	assert.deepEqual(result.repeats, []);
	assert.deepEqual(result.stale, [entry.key]); // fresh first miss, loud but green
	// And the published book agrees with the gate (shared filter): the
	// expired page is gone, the new attempt restarts it at misses 1.
	assert.deepEqual(buildStaleState(quiet, [entry], NO_FETCHES, [VOTE], NOW), [
		{
			key: entry.key,
			firstStaleAt: new Date(NOW).toISOString(),
			lastTouchedAt: new Date(NOW).toISOString(),
			misses: 1,
		},
	]);
	// Just inside the window it is still an open record => repeat => red.
	const alive = [staleRec(entry.key, 200 * HOUR, 4, 70 * HOUR)];
	assert.deepEqual(gate([entry], alive).repeats, [entry.key]);
});

test("gate expiry: the window scales with the section cadence (single source: REFRESH_AGE_MS)", () => {
	assert.equal(sectionCadenceMs("ranks"), 12 * HOUR);
	assert.equal(sectionCadenceMs("sfdp"), 24 * HOUR);
	assert.equal(sectionCadenceMs("delinquency"), 6 * HOUR);
	assert.equal(sectionCadenceMs("software"), null); // local join, no cadence
	assert.equal(sectionCadenceMs("cluster-epochs"), null);
	// delinquency: 6 h cadence -> 18 h window. 20 h quiet = expired;
	// 16 h quiet (one missed attempt plus slack) = still open.
	const dlq = gateEntry(VOTE, "delinquency", true);
	assert.deepEqual(
		gate([dlq], [staleRec(dlq.key, 60 * HOUR, 2, 20 * HOUR)]).repeats,
		[],
	);
	assert.deepEqual(gate([dlq], [staleRec(dlq.key, 60 * HOUR, 2, 16 * HOUR)]).repeats, [
		dlq.key,
	]);
	// No cadence (cluster-epochs): flat 7 d. 8 d quiet = gone; 6 d = open.
	const cluster = gateEntry(null, "cluster-epochs", true);
	assert.deepEqual(
		gate([cluster], [staleRec(cluster.key, 40 * DAY, 2, 8 * DAY)]).repeats,
		[],
	);
	assert.deepEqual(gate([cluster], [staleRec(cluster.key, 40 * DAY, 2, 6 * DAY)]).repeats, [
		cluster.key,
	]);
});

test("gate expiry: the window edge is EXCLUSIVE — exactly 3 cadences is open, a hair over is gone", () => {
	// normalizeStaleRecords compares strict `>`. The two neighbouring expiry
	// tests sit at 70 h/80 h and 16 h/18 h against their windows, so > could
	// silently become >= (or the window shrink by an epsilon) unnoticed.
	// Probe the exact boundary: now - lastTouchedAt === 3 x 24 h must KEEP
	// the record (still "attempted within the last 3 cycles"), one minute
	// past it must be gone.
	const entry = gateEntry(VOTE, "sfdp", true); // cadence 24 h -> window exactly 72 h
	const exact = [staleRec(entry.key, 200 * HOUR, 1, 3 * DAY)];
	assert.deepEqual(gate([entry], exact).repeats, [entry.key]);
	assert.equal(gate([entry], exact).shouldFail, true);
	const over = [staleRec(entry.key, 200 * HOUR, 1, 3 * DAY + MINUTE)];
	assert.deepEqual(gate([entry], over).repeats, []);
	assert.deepEqual(gate([entry], over).stale, [entry.key]);
	// The published book keeps the same edge (shared filter): at the
	// boundary the merge increments, one minute past it restarts at 1.
	assert.equal(buildStaleState(exact, [entry], NO_FETCHES, [VOTE], NOW)[0].misses, 2);
	assert.equal(buildStaleState(over, [entry], NO_FETCHES, [VOTE], NOW)[0].misses, 1);
});

test("summary line: the count is this run's attempts, oldest-since scans the whole book (pinned two-source intent)", () => {
	// staleSummaryLine's count comes from gate.stale (attempted-and-carried
	// THIS run) while its clause scans the published book, which also holds
	// carried-unattempted records. A silent carry of a non-due section
	// therefore legitimately predates every counted section — the count is
	// NOT the book length, deliberately (the headline answers "what did
	// this run serve from cache", the clause "how long has the worst
	// waiter waited").
	const attempted = gateEntry(VOTE, "sfdp", true);
	const silentCarry = staleRec(failureKey(VOTE, "bonds"), 40 * HOUR, 2, 40 * HOUR);
	const prior = [silentCarry];
	const book = buildStaleState(prior, [attempted], NO_FETCHES, [VOTE], NOW);
	assert.equal(book.length, 2); // today's sfdp blip + the bonds carry nobody attempted
	const g = gate([attempted], prior);
	assert.deepEqual(g.stale, [attempted.key]); // count = 1, not 2
	const line = staleSummaryLine(g.stale.length, g.threshold, book);
	assert.equal(
		line,
		`Stale sections served from previous data: 1 (threshold 11, oldest since ${silentCarry.firstStaleAt}) — not failing`,
	);
});

test("gate: a failed index.json read is HARD when stale carries depend on it; a clean run only warns (FIX 1)", (t) => {
	// The blocker: the old gate treated every unloadable book as "no
	// previous data" — fail OPEN with a WARN — so one bad read disarmed the
	// repeats arm AND let the run republish a rebuilt-from-nothing book,
	// pinning a broken section at misses 1 forever. Unreadable now pages;
	// a definite 404 (absent) stays completely normal.
	const carried = gateEntry(VOTE, "sfdp", true);
	// node:test wraps the global console; t.mock.method patches it in place.
	const warn = t.mock.method(console, "warn", () => undefined);
	// status unreadable (5xx/timeout/parse failed), found-but-not-an-object,
	// and stale PRESENT BUT NOT AN ARRAY (FIX 1d: same trust level as a
	// failed read — "we could not load the book").
	const unloadable: PreviousJson[] = [
		{ status: "unreadable" },
		{ status: "found", data: "not even an object" },
		{ status: "found", data: { stale: {} } },
		{ status: "found", data: { stale: "corrupt" } },
		// Corrupt ARRAYS (closed this round): non-empty, but every member
		// drops as MALFORMED (nothing survives, nothing merely expired),
		// so trusting them would launder a broken file into a green run
		// that republishes the emptied book.
		{ status: "found", data: { stale: [1, "x", null, 4.5] } }, // no records at all
		{ status: "found", data: { stale: [{ misses: 1 }, { key: 42, misses: 2 }] } }, // keys missing/not strings
		{
			status: "found",
			data: { stale: [{ key: failureKey(VOTE, "sfdp"), firstStaleAt: new Date(NOW - HOUR).toISOString(), misses: 3 }] }, // all missing lastTouchedAt
		},
	];
	for (const indexRead of unloadable) {
		const result = evaluateRunExit({
			staleSections: [carried],
			indexRead,
			totalValidators: 525,
			nowMs: NOW,
		});
		assert.equal(result.shouldFail, true);
		assert.equal(result.bookUnreadable, true);
		// Its own arm — hard is reserved for blank data, so the reason
		// strings in run() stay precise. (No WARN on the red path: the
		// Failing-run line carries the reason.)
		assert.deepEqual(result.hard, []);
	}
	assert.equal(warn.mock.callCount(), 0);
	// Same reads, nothing carried: staying green is the ACCEPTED residual
	// (a forgotten counter pages on its 2nd failed attempt after restart,
	// spelled out in the gate's comment) — but it is named by exactly one
	// WARN.
	for (const indexRead of unloadable) {
		const result = evaluateRunExit({
			staleSections: [],
			indexRead,
			totalValidators: 525,
			nowMs: NOW,
		});
		assert.equal(result.shouldFail, false);
		assert.equal(result.bookUnreadable, false);
	}
	assert.equal(warn.mock.calls.length, unloadable.length);
	assert.ok(
		warn.mock.calls.every((call) =>
			String(call.arguments[0]).startsWith("WARN: previous index.json unreadable"),
		),
	);
	// DEFINITELY absent (404 / first run / legacy index without the key) is
	// never a problem: the carried entry is a first-time blip, green, with
	// no WARN spent.
	warn.mock.resetCalls();
	// The contrast to the corrupt arrays above: an array that empties via
	// EXPIRED drops (well-formed member, window long passed) is a book
	// that honestly aged out — loadable, green, no WARN — as are a clean
	// empty array and the definite-absent shapes.
	const agedOut = staleRec(carried.key, 200 * HOUR, 2, 200 * HOUR);
	for (const indexRead of [
		{ status: "absent" },
		{ status: "found", data: { total: 525 } }, // predates the stale key
		{ status: "found", data: { stale: [] } },
		{ status: "found", data: { stale: [agedOut] } }, // all expired = normal ageing, NOT corruption
	] as PreviousJson[]) {
		const result = evaluateRunExit({
			staleSections: [carried],
			indexRead,
			totalValidators: 525,
			nowMs: NOW,
		});
		assert.equal(result.shouldFail, false);
		assert.deepEqual(result.stale, [carried.key]);
	}
	assert.equal(warn.mock.callCount(), 0);
	// hard and threshold still fire regardless of the book's state.
	const hard = evaluateRunExit({
		staleSections: [gateEntry(VOTE, "ranks", false)],
		indexRead: { status: "unreadable" },
		totalValidators: 525,
		nowMs: NOW,
	});
	assert.equal(hard.shouldFail, true);
	assert.deepEqual(hard.hard, [failureKey(VOTE, "ranks")]);
	const many = Array.from(
		{ length: 12 },
		(_, i) => gateEntry(voteKey(`orphan${i}`), "sfdp", true),
	);
	assert.equal(
		evaluateRunExit({
			staleSections: many,
			indexRead: { status: "unreadable" },
			totalValidators: 525,
			nowMs: NOW,
		}).shouldFail,
		true,
	);
});

test("gate: the incident replay — 5 first-time sfdp carries stay green", () => {
	const entries = Array.from({ length: 5 }, (_, i) =>
		gateEntry(voteKey(`blip${i}`), "sfdp", true),
	);
	const result = gate(entries, []);
	assert.equal(result.shouldFail, false);
	assert.equal(result.stale.length, 5);
	assert.deepEqual(result.hard, []);
	assert.deepEqual(result.repeats, []);
});

test("gate: a failure nothing could be carried for means blank data (red via hard)", () => {
	const entry = gateEntry(VOTE, "ranks", false);
	// Even a pristine miss book fails here: servedPrevious:false is hard.
	const result = gate([entry], []);
	assert.equal(result.shouldFail, true);
	assert.deepEqual(result.hard, [entry.key]);
	assert.deepEqual(result.repeats, []);
	assert.deepEqual(result.stale, []);
});

test("gate: count beyond the systematic-outage threshold goes red; at threshold stays green", () => {
	// 525 validators -> ceil(525/50) = 11; floor of 10 for small sets.
	assert.equal(failureThreshold(525), 11);
	assert.equal(failureThreshold(10), 10);
	const many = (count: number): FailureEntry[] =>
		Array.from({ length: count }, (_, i) =>
			gateEntry(voteKey(`flood${i}`), "sfdp", true),
		);
	assert.equal(gate(many(11)).shouldFail, false);
	const twelve = gate(many(12));
	assert.equal(twelve.shouldFail, true);
	assert.deepEqual(twelve.repeats, []); // red on count alone, not the miss book
	// The empty run (no failures at all) is never red, whatever the book says.
	assert.deepEqual(gate([], [staleRec("x: ranks fetch failed:", HOUR, 9)]).shouldFail, false);
});

test("gate: the operator console lines — oldest firstStaleAt rendered, clause absent when the book is empty", () => {
	const older = staleRec(failureKey(VOTE, "sfdp"), 40 * HOUR, 2);
	const newer = staleRec(failureKey(VOTE, "ranks"), HOUR, 1);
	// Exact green bytes, out-of-order input, oldest wins.
	assert.equal(
		staleSummaryLine(2, 11, [newer, older]),
		`Stale sections served from previous data: 2 (threshold 11, oldest since ${older.firstStaleAt}) — not failing`,
	);
	// Empty book: the clause is gone entirely, not "oldest since undefined".
	assert.equal(
		staleSummaryLine(0, 11, []),
		"Stale sections served from previous data: 0 (threshold 11) — not failing",
	);
	// Unparseable stamps from a tampered file are ignored; if none parse the
	// clause disappears instead of printing garbage.
	assert.ok(
		!staleSummaryLine(1, 11, [
			{
				key: "k: ranks fetch failed:",
				firstStaleAt: "garbage",
				lastTouchedAt: new Date(NOW).toISOString(),
				misses: 1,
			},
		]).includes("oldest since"),
	);
	// Red-side annotation: the open record tags its failure line with the
	// age; unknown keys (e.g. a hard failure) are left byte-identical.
	assert.equal(
		annotateFailureLine(`${newer.key} HTTP 502, serving previous data`, [newer, older]),
		`${newer.key} HTTP 502, serving previous data (stale since ${newer.firstStaleAt})`,
	);
	assert.equal(
		annotateFailureLine("cluster-epochs fetch failed: boom", [newer, older]),
		"cluster-epochs fetch failed: boom",
	);
});

test("failureKey: the refactored push strings are byte-identical to the old format", () => {
	const v = voteKey("wirecheck");
	// Per-section, carriable and not.
	assert.equal(
		`${failureKey(v, "sfdp")} HTTP 502, serving previous data`,
		`${v}: sfdp fetch failed: HTTP 502, serving previous data`,
	);
	assert.equal(`${failureKey(v, "sfdp")} HTTP 502`, `${v}: sfdp fetch failed: HTTP 502`);
	// Cluster (voteAccount null).
	assert.equal(
		`${failureKey(null, "cluster-epochs")} upstream timeout`,
		"cluster-epochs fetch failed: upstream timeout",
	);
	// The gate's key is that same message minus the detail.
	assert.equal(failureKey(v, "sfdp"), `${v}: sfdp fetch failed:`);
});

// --- evaluateIndexRun: the extracted tail of run() (FIX 3). The published
// indexFields and the gate inputs are produced by ONE call, so the three
// mutations that once survived the suite — dropping `stale` from the
// published fields, never feeding the previous book to the gate, and
// totalValidators never reaching the threshold — fail HERE instead of
// leaving the cron permanently green.

const INDEX_INPUT = {
	indexRead: { status: "absent" } as PreviousJson,
	staleSections: [] as FailureEntry[],
	refetchedKeys: NO_FETCHES,
	currentVoteAccounts: [VOTE],
	totalValidators: 525,
	nowMs: NOW,
	generatedAt: new Date(NOW).toISOString(),
	epoch: 1051,
	validatorSetSource: "stakebot+siteList",
	failed: [] as string[],
	failures: [] as string[],
	validators: [{ voteAccount: VOTE, identity: "ident", name: "Ident" }],
};

const indexRun = (over: Partial<typeof INDEX_INPUT> = {}) =>
	evaluateIndexRun({ ...INDEX_INPUT, ...over });

test("indexRun seam: the published fields ARE the miss book, in wire order", () => {
	const entry = gateEntry(VOTE, "sfdp", true);
	const failedList = [`${failureKey(VOTE, "ranks")} HTTP 502`];
	const run = indexRun({
		staleSections: [entry],
		failed: ["gone"],
		failures: failedList,
	});
	// One tested source: the stale field is the very same value as the
	// gate-side book object...
	assert.equal(run.indexFields.stale, run.staleState);
	// ...and deleting `stale: staleState` from the fields breaks BOTH the
	// key list and the deepEqual below.
	assert.deepEqual(Object.keys(run.indexFields), [
		"$schemaVersion",
		"generatedAt",
		"epoch",
		"validatorSetSource",
		"total",
		"wrote",
		"failed",
		"failures",
		"stale",
		"validators",
	]);
	assert.deepEqual(run.indexFields.stale, [
		{
			key: entry.key,
			firstStaleAt: new Date(NOW).toISOString(),
			lastTouchedAt: new Date(NOW).toISOString(),
			misses: 1,
		},
	]);
	assert.equal(run.indexFields.failures, failedList); // wire format passes through
	assert.equal(run.indexFields.total, 525);
	assert.equal(run.indexFields.wrote, 524);
	assert.equal(run.indexFields.generatedAt, INDEX_INPUT.generatedAt);
	// Deterministic bytes: same inputs (and an unsorted-but-equivalent
	// merge) rebuild identically, so the publisher can stay quiet on
	// unchanged state.
	assert.deepEqual(
		indexRun({ staleSections: [entry], failed: ["gone"], failures: failedList })
			.indexFields,
		run.indexFields,
	);
});

test("indexRun seam: the previous book reaches the gate (previousStale: [] would go green)", () => {
	const entry = gateEntry(VOTE, "sfdp", true);
	const withBook = indexRun({
		indexRead: { status: "found", data: { stale: [staleRec(entry.key, HOUR, 1)] } },
		staleSections: [entry],
	});
	assert.equal(withBook.gate.shouldFail, true);
	assert.deepEqual(withBook.gate.repeats, [entry.key]);
	// The same run with the book never reaching the gate (the swap to
	// previousStale: []) is a first blip — GREEN. The pair of assertions is
	// what pins the threading, not either one alone.
	assert.equal(indexRun({ staleSections: [entry] }).gate.shouldFail, false);
});

test("indexRun seam: totalValidators reaches the threshold (525 => 11, never 0)", () => {
	const many = Array.from({ length: 11 }, (_, i) =>
		gateEntry(voteKey(`flood${i}`), "sfdp", true),
	);
	const real = indexRun({ staleSections: many });
	assert.equal(real.gate.threshold, 11);
	assert.equal(real.gate.shouldFail, false); // 11 is AT the threshold, not over
	// totalValidators: 0 drops the threshold to the floor of 10 => these 11
	// entries page red: the mutation cannot hide behind a hardcoded count.
	assert.equal(
		indexRun({ staleSections: many, totalValidators: 0 }).gate.shouldFail,
		true,
	);
});

test("indexRun seam: an unreadable book reds AND still publishes (publish precedes exit)", () => {
	const entry = gateEntry(VOTE, "sfdp", true);
	const run = indexRun({ indexRead: { status: "unreadable" }, staleSections: [entry] });
	assert.equal(run.gate.shouldFail, true);
	assert.equal(run.gate.bookUnreadable, true);
	// The previous book cannot be republished unchanged when the read
	// failed (its bytes were never parsed and are not retained) — the
	// rebuilt book goes out with the red run, and that red run is what
	// tells the human (see evaluateIndexRun's comment).
	assert.ok(Array.isArray(run.indexFields.stale));
	assert.deepEqual(run.indexFields.stale, [
		{
			key: entry.key,
			firstStaleAt: new Date(NOW).toISOString(),
			lastTouchedAt: new Date(NOW).toISOString(),
			misses: 1,
		},
	]);
});

// --- readPreviousJson: the absent-vs-unreadable split the whole FIX 1
// hinge stands on. 404 is a definite answer (never retried); 5xx / timeout
// / unparseable JSON are NOT evidence of absence; a corrupt local file
// cannot be downgraded to "absent" by a fallback 404.

const jsonResponse = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

test("readPreviousJson: 404 is absent (never retried); 5xx/timeout/parse-fail are unreadable", async (t) => {
	// Silence the function's own console.error noise; keep the statuses.
	t.mock.method(console, "error", () => undefined);
	const cases: {
		name: string;
		handle: (attempt: number) => Promise<Response>;
		status: PreviousJson["status"];
		attempts: number;
	}[] = [
		{
			name: "404 -> absent, no retry",
			handle: async () => new Response("nope", { status: 404 }),
			status: "absent",
			attempts: 1,
		},
		{
			name: "5xx -> unreadable after both retries",
			handle: async () => jsonResponse({ error: "boom" }, 500),
			status: "unreadable",
			attempts: 2,
		},
		{
			name: "timeout -> unreadable after both retries",
			handle: async () => {
				throw new Error("AbortError: timeout");
			},
			status: "unreadable",
			attempts: 2,
		},
		{
			name: "unparseable body -> unreadable (parse failure is not absence)",
			handle: async () => new Response("not json {{{", { status: 200 }),
			status: "unreadable",
			attempts: 2,
		},
		{
			name: "200 -> found",
			handle: async () => jsonResponse({ stale: [] }),
			status: "found",
			attempts: 1,
		},
	];
	for (const testCase of cases) {
		let calls = 0;
		const fetchMock = t.mock.method(globalThis, "fetch", async () => {
			calls += 1;
			return testCase.handle(calls);
		});
		const read = await readPreviousJson("index.json");
		assert.equal(read.status, testCase.status, testCase.name);
		assert.equal(calls, testCase.attempts, `${testCase.name}: retry count`);
		fetchMock.mock.restore();
	}
	// A validator file 404 stays completely normal for the null callers.
	t.mock.method(globalThis, "fetch", async () => new Response("nope", { status: 404 }));
	// ...and readPreviousJson is null-free by contract; the wrapper that
	// run() uses for validator files (fetchPreviousJson) maps every
	// non-found status to null — proven end-to-end by the publisher e2e.
	const missing = await readPreviousJson("unknown-validator.json");
	assert.equal(missing.status, "absent");
});

test("readPreviousJson: a corrupt local index.json cannot be laundered to absent by a 404 fallback", async (t) => {
	t.mock.method(console, "error", () => undefined);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-prev-"));
	try {
		fs.mkdirSync(path.join(dir, "validator-metrics"));
		fs.writeFileSync(path.join(dir, "validator-metrics", "index.json"), "{{{");
		const fetchMock = t.mock.method(globalThis, "fetch", async () =>
			new Response("nope", { status: 404 }),
		);
		// Local corrupt => even a remote 404 reads UNREADABLE: the state
		// once existed here and is now lost, not "was never there" — the
		// gate must treat it as the blocker case, never as a fresh start.
		const read = await readPreviousJson("index.json", dir);
		assert.equal(read.status, "unreadable");
		assert.equal(fetchMock.mock.callCount(), 1);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// --- Publisher end-to-end: the REAL run() driven as a child process
// against a local always-502 metrics server and (for FIX 1) a local
// always-502 published-state server, with previous state staged through
// --out-dir. This is the only coverage of run()'s tail as actually
// executed — it proves, on published bytes, that the stale key ships, the
// accumulated book reaches the gate (previousStale: [] would exit 0 here),
// expiry unpages on the real path, and an unreadable index reads red. It
// also re-proves "a missing per-validator file (404) is completely normal"
// never having to be special-cased: the staged files simply exist.

const E2E_VOTE = voteKey("e2e1");

const writeFixture = (dir: string, mutate?: (index: Record<string, unknown>) => void) => {
	const vdir = path.join(dir, "validator-metrics");
	fs.mkdirSync(vdir, { recursive: true });
	const index: Record<string, unknown> = {
		$schemaVersion: 1,
		// 30 h back: every section's clock says due (the 6 h sections even
		// without --force, but the run passes it anyway).
		generatedAt: new Date(Date.now() - 30 * HOUR).toISOString(),
		epoch: 1051,
		validatorSetSource: "stakebot+siteList",
		total: 1,
		wrote: 1,
		failed: [],
		failures: [],
		stale: [],
		validators: [{ voteAccount: E2E_VOTE, identity: null, name: null }],
	};
	mutate?.(index);
	fs.writeFileSync(path.join(vdir, "index.json"), `${JSON.stringify(index, null, 2)}\n`);
	fs.writeFileSync(
		path.join(vdir, "cluster.json"),
		`${JSON.stringify({ $schemaVersion: 1, epochs: [{ epoch: 1050 }] }, null, 2)}\n`,
	);
	// A complete previous payload for the vote so every failed section is
	// CARRIABLE (servedPrevious: true) — the state that makes the miss book
	// and the gate arms observable at all.
	fs.writeFileSync(
		path.join(vdir, `${E2E_VOTE}.json`),
		`${JSON.stringify(
			{
				$schemaVersion: 1,
				voteAccount: E2E_VOTE,
				identity: null,
				epoch: 1051,
				sections: {
					ranks: { ok: true, data: { epoch: 1051 } },
					delinquency: { ok: true, data: { epochs: [] } },
					blockRewards: { ok: true, data: { epochs: [{ epoch: 1050 }], recentBlocks: [] } },
					bonds: { ok: true, data: { epoch: 1051, jpool: null } },
					software: { ok: true, data: { version: "2.2.14", sfdp: null } },
				},
			},
			null,
			2,
		)}\n`,
	);
};

const startE2eServers = async (): Promise<{
	upstreamBase: string;
	publishedBase: string;
	close: () => void;
}> => {
	// Metrics gateway: every section endpoint always 502s ({"error":
	// "gateway boom"} — NOT the vote-not-found body, so failures stay
	// genuine upstream erros); cluster epochs answer so the cluster path
	// itself stays green and only the per-validator sections carry.
	const upstream = http.createServer((req, res) => {
		if ((req.url ?? "").startsWith("/v1/cluster-epochs")) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ epochs: Array.from({ length: 30 }, (_, i) => ({ epoch: 1021 + i })) }));
			return;
		}
		res.writeHead(502, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "gateway boom" }));
	});
	// Published-state origin: always 502. run() only falls back to it when
	// the local out-dir read failed — the sole case the FIX 1 e2e wants.
	const published = http.createServer((_req, res) => {
		res.writeHead(502, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "published boom" }));
	});
	const listen = (server: http.Server) =>
		new Promise<string>((resolve) => {
			server.listen(0, "127.0.0.1", () => {
				const addr = server.address();
				resolve(`http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`);
			});
		});
	const [upstreamBase, publishedBase] = await Promise.all([listen(upstream), listen(published)]);
	return {
		upstreamBase,
		publishedBase,
		close: () => {
			upstream.close();
			published.close();
		},
	};
};

const runPublisher = (args: string[]) =>
	new Promise<{ code: number | null; out: string }>((resolve, reject) => {
		const child = spawn(process.execPath, ["--import", "tsx", "validator-metrics.ts", ...args], {
			cwd: process.cwd(),
		});
		let out = "";
		child.stdout.on("data", (chunk) => (out += chunk));
		child.stderr.on("data", (chunk) => (out += chunk));
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, out }));
	});

const readPublishedIndex = (dir: string): { stale: StaleRecord[]; failures: string[] } =>
	JSON.parse(
		fs.readFileSync(path.join(dir, "validator-metrics", "index.json"), "utf8"),
	);

test("publisher e2e: blip run publishes the book, the next attempt pages, expiry unpages, unreadable index pages", async () => {
	const servers = await startE2eServers();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-e2e-"));
	try {
		const baseArgs = [
			"--votes",
			E2E_VOTE,
			"--out-dir",
			dir,
			"--base-url",
			servers.upstreamBase,
			"--published-base-url",
			servers.publishedBase,
			"--force",
		];
		// Run 1: every section 502s, every section is carried from the
		// staged previous file => first blips, GREEN, and the miss book is
		// in the PUBLISHED bytes (a dropped `stale: staleState` dies here).
		writeFixture(dir);
		const first = await runPublisher(baseArgs);
		assert.equal(first.code, 0, first.out);
		assert.match(first.out, /Stale sections served from previous data: 4 /);
		const book1 = readPublishedIndex(dir).stale;
		const sectionKeys = ["ranks", "bonds", "delinquency", "blockRewards"]
			.map((section) => failureKey(E2E_VOTE, section))
			.sort();
		assert.deepEqual(
			book1.map((record) => record.key),
			sectionKeys,
		);
		for (const record of book1) {
			assert.deepEqual(Object.keys(record), ["key", "firstStaleAt", "lastTouchedAt", "misses"]);
			assert.equal(record.misses, 1);
			assert.equal(record.firstStaleAt, record.lastTouchedAt);
		}
		// Run 2: same 502s, but now the book began the run OPEN for every
		// key => repeats => RED with publish-before-exit (misses 2 proves
		// the receipt shipped). previousStale-swapped-to-[] would exit 0
		// and the misses would reset to 1: both fail here.
		const index2 = JSON.parse(
			fs.readFileSync(path.join(dir, "validator-metrics", "index.json"), "utf8"),
		);
		index2.generatedAt = new Date(Date.now() - 30 * HOUR).toISOString();
		fs.writeFileSync(
			path.join(dir, "validator-metrics", "index.json"),
			`${JSON.stringify(index2, null, 2)}\n`,
		);
		const second = await runPublisher(baseArgs);
		assert.equal(second.code, 1, second.out);
		assert.match(second.out, /Failing run: .*second consecutive failed attempt/);
		const book2 = readPublishedIndex(dir).stale;
		assert.deepEqual(
			book2.map((record) => record.misses),
			[2, 2, 2, 2],
		);
		// Run 3: same setup, but the book's lastTouchedAt is 10 days back —
		// every record is expired, so the 502s are fresh first blips and
		// the run is GREEN. Without the expiry arm this is the false
		// "second consecutive failed attempt" FIX 2 exists to kill.
		index2.generatedAt = new Date(Date.now() - 30 * HOUR).toISOString();
		index2.stale = (book2 as StaleRecord[]).map((record) => ({
			...record,
			lastTouchedAt: new Date(Date.now() - 10 * DAY).toISOString(),
		}));
		fs.writeFileSync(
			path.join(dir, "validator-metrics", "index.json"),
			`${JSON.stringify(index2, null, 2)}\n`,
		);
		const third = await runPublisher(baseArgs);
		assert.equal(third.code, 0, third.out);
		assert.match(third.out, /Stale sections served from previous data: 4 /);
		const book3 = readPublishedIndex(dir).stale;
		assert.ok(book3.length === 4 && book3.every((record) => record.misses === 1));
		// Run 4 (FIX 1, real path): the index.json a run MUST read is
		// corrupt and the published-state origin 502s => the book is
		// genuinely unloaded while stale carries are being served => HARD
		// red with the exact reason, and it still published (the rebuilt
		// book shipped: publish precedes exit; republishing the previous
		// book unchanged is not achievable without reading it).
		writeFixture(dir);
		fs.writeFileSync(path.join(dir, "validator-metrics", "index.json"), "{{{ corrupt");
		const fourth = await runPublisher(baseArgs);
		assert.equal(fourth.code, 1, fourth.out);
		assert.match(
			fourth.out,
			/previous index\.json unreadable: the miss book could not be loaded, so stale carries cannot be verified and republishing would reset it/,
		);
		const book4 = readPublishedIndex(dir).stale;
		assert.ok(book4.length === 4);
	} finally {
		servers.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// Cluster-epochs failure sinks on the real path: the entry lands in the
// sinks only AFTER the previous-cluster.json fallback has run, so
// servedPrevious says what was ACTUALLY served, and only a successful
// non-empty fetch marks the key paid off. The main e2e always answers
// /v1/cluster-epochs with 200, so a dedicated variant drives the 502: a
// first run with nothing to carry must be HARD red, a staged run must be
// carried (GREEN with a book record), and recovery must pay the record
// off. Together these catch: literal `true` at servedPrevious (first-run
// cluster death mislabeled as a green blip), pushing inside the catch
// (serve-time truth lost), and dropping the refetchedKeys.add (record can
// never be paid off).

const startClusterFailServer = async (): Promise<{
	upstreamBase: string;
	publishedBase: string;
	setClusterFail: (fail: boolean) => void;
	close: () => void;
}> => {
	const state = { clusterFail: true };
	// Per-validator endpoints all answer normally — only cluster-epochs
	// fails — so the cluster sinks are the sole thing under test.
	const upstream = http.createServer((req, res) => {
		const url = req.url ?? "";
		const json = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (url.startsWith("/v1/cluster-epochs")) {
			if (state.clusterFail) {
				json(502, { error: "cluster gateway boom" });
			} else {
				json(200, { epochs: [{ epoch: 1051 }, { epoch: 1052 }] });
			}
			return;
		}
		if (url.startsWith("/v1/ranks/")) {
			json(200, { epoch: 1051 });
			return;
		}
		if (url.startsWith("/v1/bonds/")) {
			json(200, { epoch: 1051, jpool: null });
			return;
		}
		if (url.startsWith("/v1/delinquency/")) {
			json(200, { epochs: [] });
			return;
		}
		if (url.startsWith("/v1/block-rewards/")) {
			json(200, { epochs: [{ epoch: 1050, rewards: 7 }], recentBlocks: [] });
			return;
		}
		json(502, { error: `unexpected upstream path ${url}` });
	});
	const published = http.createServer((_req, res) => {
		res.writeHead(502, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "published boom" }));
	});
	const listen = (server: http.Server) =>
		new Promise<string>((resolve) => {
			server.listen(0, "127.0.0.1", () => {
				const addr = server.address();
				resolve(`http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`);
			});
		});
	const [upstreamBase, publishedBase] = await Promise.all([listen(upstream), listen(published)]);
	return {
		upstreamBase,
		publishedBase,
		// Mutable flag: the cluster-epochs branch reads it per request.
		// Closure capture (not a param) — mutating `state` after the
		// server was created is what lets run 3 flip the endpoint healthy.
		setClusterFail: (fail: boolean) => {
			state.clusterFail = fail;
		},
		close: () => {
			upstream.close();
			published.close();
		},
	};
};

test("publisher e2e (cluster-epochs): hard-red with nothing to carry, green on carry, paid off on recovery", async () => {
	const servers = await startClusterFailServer();
	const dirFresh = fs.mkdtempSync(path.join(os.tmpdir(), "vm-e2e-clu-"));
	const dirStaged = fs.mkdtempSync(path.join(os.tmpdir(), "vm-e2e-clu2-"));
	try {
		const argsFor = (dir: string) => [
			"--votes",
			E2E_VOTE,
			"--out-dir",
			dir,
			"--base-url",
			servers.upstreamBase,
			"--published-base-url",
			servers.publishedBase,
			"--force",
		];
		servers.setClusterFail(true);
		// Run 1: cluster-epochs 502s and there is NO previous cluster.json
		// (not even locally) => clusterEpochs stays null => servedPrevious
		// MUST be false => HARD red. A literal `true` at the sink exits 0
		// here (first-run cluster death laundered into a green blip).
		const first = await runPublisher(argsFor(dirFresh));
		assert.equal(first.code, 1, first.out);
		assert.match(first.out, /had no previous data to serve \(reader would see blanks\)/);
		const idx1 = readPublishedIndex(dirFresh);
		assert.ok(
			idx1.failures.some((f) => f.startsWith(`${failureKey(null, "cluster-epochs")} `)),
			`cluster failure missing from published failures: ${JSON.stringify(idx1.failures)}`,
		);
		// A hard failure opens no miss book entry: the whole book is empty.
		assert.deepEqual(idx1.stale, []);
		// Run 2: same 502, but a previous cluster.json is staged => the
		// entry pushed after the fallback has servedPrevious true =>
		// carried, GREEN, book opens at misses 1. Moving the push inside
		// the catch makes this hard (=> exit 1) instead: the serve-time
		// truth is lost there, which is why the push lives after it.
		writeFixture(dirStaged); // stages index.json + cluster.json + <VOTE>.json
		const second = await runPublisher(argsFor(dirStaged));
		assert.equal(second.code, 0, second.out);
		const book2 = readPublishedIndex(dirStaged).stale;
		assert.deepEqual(
			book2.map((record) => record.key),
			[failureKey(null, "cluster-epochs")],
		);
		assert.equal(book2[0].misses, 1);
		// Run 3: the endpoint recovers => the fresh non-empty fetch pays
		// the record off (refetchedKeys.add). Deleting that add leaves the
		// now-unattempted key carried, so the published book still lists
		// it — and any later blip would page as a FALSE repeat.
		servers.setClusterFail(false);
		const third = await runPublisher(argsFor(dirStaged));
		assert.equal(third.code, 0, third.out);
		assert.deepEqual(
			readPublishedIndex(dirStaged).stale,
			[],
			"recovered cluster record must be paid off",
		);
	} finally {
		servers.close();
		fs.rmSync(dirFresh, { recursive: true, force: true });
		fs.rmSync(dirStaged, { recursive: true, force: true });
	}
});

// --- fetchDueSections sinks: a genuine failure puts exactly one aligned
// entry into failures + staleSections; a success puts its key into
// refetchedKeys; the expected not_found / not_recorded states are genuine
// fetch outcomes too: they put NOTHING into the two failure sinks but DO
// pay off the miss book — the page shows a fresh authoritative payload, so
// an open record for them could only manufacture a false repeat later.
// Deleting any push site has to fail this suite.

const SINKS_VOTE = voteKey("sinkcheck");
const GATE_BASE = "http://127.0.0.1:0"; // never dialed: the fetcher is injected

const runSinks = async (
	identity: string | null,
	force: boolean,
	isDue: (section: string) => boolean,
	previousSections: Record<string, unknown> | null,
	fetchJson: (baseUrl: string, endpoint: string) => Promise<unknown>,
) => {
	const failures: string[] = [];
	const staleSections: FailureEntry[] = [];
	const refetchedKeys = new Set<string>();
	const fresh = await fetchDueSections(
		GATE_BASE,
		SINKS_VOTE,
		identity,
		force,
		isDue,
		previousSections,
		failures,
		staleSections,
		refetchedKeys,
		fetchJson,
	);
	return { failures, staleSections, refetchedKeys, fresh };
};

const boom = async (): Promise<unknown> => {
	throw new Error("Request failed with HTTP 502");
};

test("sinks: every genuine upstream failure puts exactly one aligned entry in failures + staleSections, nothing in refetchedKeys", async () => {
	// identity null -> ranks/bonds/delinquency/blockRewards attempted.
	const { failures, staleSections, refetchedKeys } = await runSinks(
		null,
		true,
		() => true,
		null,
		boom,
	);
	assert.equal(failures.length, 4);
	assert.deepEqual(
		staleSections.map((entry) => entry.key),
		["ranks", "bonds", "delinquency", "blockRewards"].map((section) =>
			failureKey(SINKS_VOTE, section),
		),
	);
	assert.equal(refetchedKeys.size, 0);
	for (const [i, entry] of staleSections.entries()) {
		// Nothing carried (no previous file): hard failure.
		assert.equal(entry.servedPrevious, false);
		assert.equal(failures[i], `${entry.key} Request failed with HTTP 502`);
	}
});

test("sinks: a blip over a not_recorded previous is a carry, not a hard failure", async () => {
	// The dominant blockRewards state: the published page says not_recorded
	// (validator runs no mobile app) and this run's fetch takes a transient
	// 502. resolveSectionValue keeps the calm not_recorded, so the entry is
	// an servedPrevious carry for the gate — `hard` would blame the run for
	// blanks the reader never sees.
	const previousSections = {
		blockRewards: {
			ok: false,
			reason: "not_recorded",
			detail: "no recorded block rewards (validator opt-in required)",
		},
	};
	const { failures, staleSections } = await runSinks(
		null,
		false,
		(section) => section === "blockRewards",
		previousSections,
		boom,
	);
	assert.deepEqual(failures, [
		`${SINKS_VOTE}: blockRewards fetch failed: Request failed with HTTP 502, serving previous data`,
	]);
	assert.deepEqual(staleSections, [
		{
			key: `${SINKS_VOTE}: blockRewards fetch failed:`,
			servedPrevious: true,
		},
	]);
});

test("sinks: authoritative answers feed refetchedKeys — ok:true, not_recorded and not_found alike, never the failure sinks", async () => {
	// blockRewards answers the empty-arrays shape (not_recorded), bonds answers
	// normally (paid off); everything else takes a genuine 502.
	const { failures, staleSections, refetchedKeys, fresh } = await runSinks(
		null,
		true,
		() => true,
		null,
		async (_baseUrl, url) => {
			if (url.includes("/v1/bonds/")) {
				return { epoch: 1051, jpool: null };
			}
			if (url.includes("/v1/block-rewards/")) {
				return { epochs: [], recentBlocks: [] };
			}
			throw new Error("Request failed with HTTP 502");
		},
	);
	// Two genuine failures -> one aligned entry per failure sink each.
	assert.deepEqual(failures, [
		`${SINKS_VOTE}: ranks fetch failed: Request failed with HTTP 502`,
		`${SINKS_VOTE}: delinquency fetch failed: Request failed with HTTP 502`,
	]);
	assert.deepEqual(staleSections, [
		{ key: `${SINKS_VOTE}: ranks fetch failed:`, servedPrevious: false },
		{
			key: `${SINKS_VOTE}: delinquency fetch failed:`,
			servedPrevious: false,
		},
	]);
	// Success pays off the miss book — and so does not_recorded: it is an
	// authoritative 200 answer the page will show, nothing is carried, so an
	// open record for it must be dropped rather than left to page a repeat.
	assert.deepEqual([...refetchedKeys].sort(), [
		failureKey(SINKS_VOTE, "blockRewards"),
		failureKey(SINKS_VOTE, "bonds"),
	]);
	assert.equal(fresh.blockRewards.ok, false);
});

test("sinks: vote-not-found is an expected state — zero failure entries, but it does pay off the miss book", async () => {
	const notFound = async (): Promise<unknown> => {
		throw new FetchJsonError("Request failed with HTTP 502", 502, {
			error: "vote account not found",
		});
	};
	const { failures, staleSections, refetchedKeys, fresh } = await runSinks(
		null,
		true,
		() => true,
		null,
		notFound,
	);
	assert.deepEqual(failures, []);
	assert.deepEqual(staleSections, []);
	// not_found is the upstream answering with authority: the page will
	// show not_found, not carried data, so the record is paid off (left
	// open it could only manufacture a false "second consecutive failed
	// attempt"). A truly delisted validator is dropped by the book's
	// delisting filter within its window regardless.
	assert.deepEqual(
		[...refetchedKeys].sort(),
		["ranks", "bonds", "delinquency", "blockRewards"]
			.map((section) => failureKey(SINKS_VOTE, section))
			.sort(),
	);
	for (const section of ["ranks", "bonds", "delinquency", "blockRewards"]) {
		assert.deepEqual(fresh[section], {
			ok: false,
			reason: "not_found",
			detail: "vote account not found in current voting set",
		});
	}
});

test("sinks: a carried sfdp reports servedPrevious (via the nested lookup) and wires the publish string", async () => {
	const previousSections = {
		software: {
			ok: true,
			data: { version: "2.2.14", sfdp: { participant: { state: "Approved" } } },
		},
	};
	const { failures, staleSections, refetchedKeys } = await runSinks(
		"ident",
		false,
		(section) => section === "sfdp",
		previousSections,
		boom,
	);
	assert.deepEqual(failures, [
		`${SINKS_VOTE}: sfdp fetch failed: Request failed with HTTP 502, serving previous data`,
	]);
	assert.deepEqual(staleSections, [
		{ key: `${SINKS_VOTE}: sfdp fetch failed:`, servedPrevious: true },
	]);
	assert.equal(refetchedKeys.size, 0);
	// Same shape with nothing carriable: no suffix, servedPrevious false.
	const { failures: bare, staleSections: bareEntries } = await runSinks(
		"ident",
		false,
		(section) => section === "sfdp",
		null,
		boom,
	);
	assert.deepEqual(bare, [
		`${SINKS_VOTE}: sfdp fetch failed: Request failed with HTTP 502`,
	]);
	assert.deepEqual(bareEntries, [
		{ key: `${SINKS_VOTE}: sfdp fetch failed:`, servedPrevious: false },
	]);
});
