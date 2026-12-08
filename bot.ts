import { Octokit } from "@octokit/rest";
import { getMetadataAccount } from "./helpers/metadata";
import { decodeMetadata } from "./helpers/metadata";
import { Connection, Keypair, StakeProgram } from "@solana/web3.js";
import { PublicKey } from "@solana/web3.js";
import { DST_PROGRAM_ID, findDSTInfoAddress } from "@thevault/dst";
import _ from "lodash";
import { directorParser, findDirectorAddress } from "@thevault/directed-stake";
import { dstInfoParser } from "./helpers/dstInfoParser";
import { SANCTUM_PROGRAM_ID, SANCTUM_SPL_MULTI_PROGRAM_ID, STAKE_POOL_PROGRAM_ID } from "./constants";
import { getStakePoolAccounts, StakePool } from "@solana/spl-stake-pool";
import { saveDataToGitHub } from "./helpers/github";
import BigNumber from "bignumber.js";
import { AnchorProvider, Program, Wallet } from "@coral-xyz/anchor";
import { LiquidUnstaker } from "./helpers/liquidUnstaker";
import IDL from "./helpers/liquidUnstaker.json";
import { fetchSafeJsonWithRetry, isSafeHttpsUrl } from "./helpers/safeUrl";
import { restorePreviousMetadata } from "./helpers/merge";
import { extractStoredRows, mergeVlpHistory } from "./helpers/vlpHistory";
import { createFailoverConnection } from "./helpers/vendor/failoverRpcFetch";
import { fetchDuneResults } from "./helpers/dune";

const LIQUID_UNSTAKER_POOL_ACCOUNT = new PublicKey(
  "9nyw5jxhzuSs88HxKJyDCsWBZMhxj2uNXsFcyHF5KBAb"
);

let tokenListCache: any;
const getOldTokenMetadata = async () => {
  if (tokenListCache) {
    return tokenListCache;
  }

  const tokenList = await fetch(
    "https://raw.githubusercontent.com/solana-labs/token-list/main/src/tokens/solana.tokenlist.json"
  );
  const tokenListData = await tokenList.json();
  tokenListCache = tokenListData;
  return tokenListData;
};

const getTokenMetadatasFromChain = async (
  connection: Connection,
  mints: PublicKey[]
) => {
  const oldMetadata = await getOldTokenMetadata();

  const chunks = _.chunk(mints, 100);
  const results: (Record<string, unknown> | undefined)[] = [];
  for (const chunk of chunks) {
    try {
      const metadataAccounts = chunk.map((_mint) =>
        getMetadataAccount(_mint.toString())
      );
      const metadataAccountInfos = await connection.getMultipleAccountsInfo(
        metadataAccounts.map(
          (_metadataAccount) => new PublicKey(_metadataAccount)
        )
      );
      const infos = await connection.getMultipleParsedAccounts(chunk);

      // finally, decode metadata
      const result = await Promise.all(
        metadataAccountInfos.map(async (_metadataAccountInfo, _index) => {
          try {
            const data = decodeMetadata(_metadataAccountInfo!.data);
            const info = infos.value[_index];
            if (!isSafeHttpsUrl(data.data.uri)) {
              console.warn(
                `Skipping metadata for ${chunk[_index].toString()}: unsafe URI`
              );
              return undefined;
            }

            const meta = await fetchSafeJsonWithRetry<Record<string, unknown>>(
              data.data.uri
            );
            let image: string | undefined;
            if (isSafeHttpsUrl(meta.image)) {
              image = meta.image;
            } else {
              console.warn(
                `Keeping metadata for ${chunk[_index].toString()}: unsafe image URL, omitting image`
              );
            }

            return {
              ...data,
              ...meta,
              data: data.data,
              image,
              // @ts-expect-error ignore
              decimals: info?.data?.parsed?.info?.decimals,
            };
          } catch (e) {
            // Try old metadata
            const _oldMetadata = oldMetadata.tokens.find(
              (token: any) => token.address === chunk[_index].toString()
            ) as {
              chainId: number;
              address: string;
              symbol: string;
              name: string;
              decimals: number;
              logoURI: string;
              tags: string[];
              extensions: {
                facebook: string;
                twitter: string;
                website: string;
              };
            };
            if (_oldMetadata && isSafeHttpsUrl(_oldMetadata.logoURI)) {
              return {
                ..._oldMetadata,
                image: _oldMetadata.logoURI,
              };
            }
          }
        })
      );
      console.log(result);
      results.push(...result);
    } catch (e) {
      console.error("Metadata error");
      console.error(e);
      // return null;
    }
  }

  return results;
};

const getLstList = async (connection: Connection) => {
  const info = (await connection.getProgramAccounts(DST_PROGRAM_ID))
    .map((account) => {
      const data = dstInfoParser.parse(Buffer.from(account.account.data));
      return {
        address: account.pubkey,
        data: data,
      };
    })
    .map((account) => {
      const dstAddress = findDSTInfoAddress(account.data.tokenMint);
      const directorAddress = findDirectorAddress(dstAddress);
      return { ...account, directorAddress };
    });

  // batch call on director addresses
  const directors = (
    await connection.getMultipleAccountsInfo(
      info.map((account) => account.directorAddress)
    )
  ).map((account, i) => {
    if (!account) {
      return undefined;
    }

    const data = directorParser.parse(Buffer.from(account.data));
    return {
      address: info[i].directorAddress,
      data: data,
    };
  });

  // Merge arrays
  const merged = info.flatMap((account) => {
    const director = directors.find(
      (director) =>
        director?.address.toString() === account.directorAddress.toString()
    );
    if (!director) {
      console.warn(
        `Skipping DST ${account.address.toString()}: director account not found`
      );
      return [];
    }

    return [{ ...account, director: director.data }];
  });

  // Metadata append
  const data = await Promise.all(
    _.chunk(merged, 100).map(async (accounts) => {
      const mints = accounts.map((account) => account.data.tokenMint);
      const metadata = await getTokenMetadatasFromChain(connection, mints);
      return accounts.flatMap((account, index) => {
        const tokenMetadata = metadata[index];
        if (!tokenMetadata) {
          console.warn(
            `Skipping DST ${account.address.toString()}: safe metadata not found`
          );
          return [];
        }

        return [
          {
            ...account,
            metadata: { ...tokenMetadata, createdOn: undefined },
          },
        ];
      });
    })
  );

  return JSON.stringify(
    data.flat(),
    (key, value) => (typeof value === "bigint" ? value.toString() : value), // return everything else unchanged
    2
  );
};

const getStakePoolProgramLsts = async (
  connection: Connection,
  stakePoolProgramId: PublicKey
) => {
  // @ts-expect-error ignore
  const data = await getStakePoolAccounts(connection, stakePoolProgramId);

  if (!data) {
    return [];
  }

  const lsts = data
    .map((stakePool) => ({
      accountType: 0,
      ...stakePool?.account.data,
      stakePool: stakePool?.pubkey,
    }))
    .filter((account) => account?.accountType === 1) as StakePool[];

  // Append metadata for each
  const mints = lsts.map((lst) => lst.poolMint);
  const metadata = await getTokenMetadatasFromChain(connection, mints);

  return lsts.map((lst, index) => {
    return {
      ...lst,
      programId: stakePoolProgramId.toString(),
      metadata: metadata[index],
    };
  });
};

const getVLPAPY = async () => {
  // fetchDuneResults retries transient Dune/gateway failures (5xx, timeouts,
  // non-JSON bodies, {"error":...} envelopes) so a single blip no longer reddens
  // the cron. The "no results" check below now fires only on a clean response
  // that genuinely came back empty.
  const data = await fetchDuneResults(
    5304965,
    "limit=1000&sort_by=block_slot+desc"
  );
  if (!data.result?.rows?.length) {
    console.error("Dune VLP APY response:", JSON.stringify(data, null, 2));
    throw new Error("Dune VLP APY query returned no results");
  }
  const row = data.result.rows.sort(
    (a: any, b: any) => b.block_slot - a.block_slot
  )[0];
  return {
    apy: row.vlp_7_days_apy as number,
    fullResponse: data,
  };
};

// The wrapper query only emits the last ~90 days, but dune.json is the full
// series the dapp and dashboards chart. Read the stored history so the daily
// window can be merged back onto it (see helpers/vlpHistory.ts).
const readStoredDuneRows = async () => {
  const resp = await fetch(
    "https://raw.githubusercontent.com/SolanaVault/vault-lst-list-generator/main/dune.json",
    { headers: { "cache-control": "no-cache" } }
  );
  if (resp.status === 404) {
    console.log("No stored dune.json yet (404) - starting history from this run");
    return [];
  }
  if (!resp.ok) {
    // A transient 429/5xx here must NEVER be mistaken for "no history", or we
    // would rebalance dune.json onto a single window and lose the backlog.
    throw new Error(`stored dune.json fetch failed: HTTP ${resp.status}`);
  }
  return extractStoredRows(await resp.json());
};

const getStakePoolAPY = async () => {
  // See getVLPAPY: fetchDuneResults absorbs transient Dune/gateway failures; the
  // "no results" check now only trips on a clean-but-empty response.
  const data = await fetchDuneResults(
    3936523,
    "limit=1000&sort_by=block_date+desc"
  );
  if (!data.result?.rows?.length) {
    console.error("Dune Stake Pool APY response:", JSON.stringify(data, null, 2));
    throw new Error("Dune Stake Pool APY query returned no results");
  }
  return {
    fullResponse: data,
  };
};

const run = async () => {
  const rpcUrl = process.env.RPC_URL;
  if (!rpcUrl) {
    throw new Error("RPC_URL is not set; refusing to start without an RPC endpoint");
  }
  const connection = createFailoverConnection(
    rpcUrl,
    process.env.SOLANA_FALLBACK_RPC_URL || undefined,
  );

  const files = [];

  // Dune failures must never be silent: a green run with stale dune.json hid
  // an API quota outage for days. We still publish the other datasets, but the
  // run exits non-zero at the end so the workflow alerts.
  const duneFailures: string[] = [];

  // Get VLP price
  console.log("Getting VLP apy");
  try {
    const vlpData = await getVLPAPY();
    files.push({
      path: "vlp-apy.json",
      content: JSON.stringify({ apy: vlpData.apy }, null, 2),
    });
    const existingRows = await readStoredDuneRows();
    const incomingRows: any[] = vlpData.fullResponse?.result?.rows ?? [];
    const mergedRows = mergeVlpHistory(incomingRows, existingRows);
    console.log(
      `VLP history: incoming=${incomingRows.length} stored=${existingRows.length} merged=${mergedRows.length}`
    );
    if (mergedRows.length < incomingRows.length) {
      throw new Error(
        `merge sanity check failed: merged(${mergedRows.length}) < incoming(${incomingRows.length})`
      );
    }
    const rowKey = (r: any) => `${r?.block_slot}|${r?.block_time}`;
    const unchanged =
      existingRows.length > 0 &&
      mergedRows.length === existingRows.length &&
      rowKey(mergedRows[0]) === rowKey(existingRows[0]);
    if (unchanged) {
      // Dune cache did not advance (or an upstream refresh is pending); keep
      // the stored file untouched instead of churning a multi-MB commit.
      console.log("No new VLP rows - dune.json unchanged");
    } else {
      const { next_uri, next_offset, ...rest } = vlpData.fullResponse;
      files.push({
        path: "dune.json",
        content: JSON.stringify({
          timestamp: new Date().toISOString(),
          ...rest,
          result: {
            ...vlpData.fullResponse.result,
            row_count: mergedRows.length,
            total_row_count: mergedRows.length,
            rows: mergedRows,
          },
        }),
      });
    }
  } catch (e) {
    console.error("VLP APY update failed:", e);
    duneFailures.push(`VLP APY (query 5304965): ${(e as Error).message}`);
  }

  // Get Stake Pool APY
  console.log("Getting Stake Pool APY");
  try {
    const stakePoolData = await getStakePoolAPY();
    files.push({
      path: "dune-stakepool.json",
      content: JSON.stringify(
        {
          timestamp: new Date().toISOString(),
          ...stakePoolData.fullResponse,
        },
        null,
        2
      ),
    });
  } catch (e) {
    console.error("Stake Pool APY update failed:", e);
    duneFailures.push(`Stake Pool APY (query 3936523): ${(e as Error).message}`);
  }

  // Get all DSTs
  console.log("Getting DSTs");
  const data = await getLstList(connection);
  files.push({
    path: "lst-list.json",
    content: data,
  });

  // Get all Stake pool program LSTs
  console.log("Getting Stake pool program LSTs");
  const stakePoolProgramLsts = await getStakePoolProgramLsts(
    connection,
    STAKE_POOL_PROGRAM_ID
  );

  // Get all sanctum program LSTs
  console.log("Getting Sanctum program LSTs");
  const sanctumProgramLsts = await getStakePoolProgramLsts(
    connection,
    SANCTUM_PROGRAM_ID
  );

  // Get all Sanctum SPL Multi program LSTs (e.g. hyloSOL)
  console.log("Getting Sanctum SPL Multi program LSTs");
  const sanctumSplMultiLsts = await getStakePoolProgramLsts(
    connection,
    SANCTUM_SPL_MULTI_PROGRAM_ID
  );
  const sanctumLists = [...sanctumProgramLsts, ...sanctumSplMultiLsts];

  // Restore metadata that a previous run had for pools whose metadata fetch
  // failed this time, so one bad run does not permanently erase metadata.
  await restorePreviousMetadata("stakepool-lists.json", stakePoolProgramLsts);
  await restorePreviousMetadata("sanctum-lists.json", sanctumLists);

  files.push({
    path: "stakepool-lists.json",
    content: JSON.stringify(stakePoolProgramLsts, null, 2),
  });
  files.push({
    path: "sanctum-lists.json",
    content: JSON.stringify(sanctumLists, null, 2),
  });

  console.log("Saving data to GitHub");
  await saveDataToGitHub(files);

  if (duneFailures.length > 0) {
    console.error(
      `Failing run: ${duneFailures.length} Dune update(s) failed (other datasets were still saved):`
    );
    for (const failure of duneFailures) {
      console.error(` - ${failure}`);
    }
    process.exit(1);
  }
};

run();
