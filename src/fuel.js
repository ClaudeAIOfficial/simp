// Fuel: auto-claims pump.fun creator fees into FUEL_WALLET, and every SOL_PER_REPLY
// claimed earns one reply you can approve. Replies are still approved by you, one by one.
//
// How a claim works:
//   1. PumpPortal builds an unsigned claim transaction for the wallet's public key.
//   2. We inspect it: fee payer must be the wallet, only known programs, no transfers
//      out of the wallet, no token approvals, capped priority fee.
//   3. We simulate it on-chain: the wallet must end up with MORE SOL, and no token balance may drop.
//   4. Only then is it signed on this computer and sent. The private key never leaves this machine.
import fs from "node:fs";
import path from "node:path";
import bs58 from "bs58";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { config } from "./config.js";
import { dataDir } from "./store.js";

const PUMPPORTAL_LOCAL_URL = "https://pumpportal.fun/api/trade-local";
const PUMPPORTAL_MIN_GAP_MS = 13_000; // PumpPortal allows 5 collectCreatorFee requests a minute

// Where unclaimed creator fees sit on-chain, so we can watch them every second for free
// (verified against a real PumpPortal claim for this wallet).
export function feeVaults(wallet) {
  const pump = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
  const amm = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
  const [bondingVault] = PublicKey.findProgramAddressSync([Buffer.from("creator-vault"), wallet.toBuffer()], pump);
  const [ammAuthority] = PublicKey.findProgramAddressSync([Buffer.from("creator_vault"), wallet.toBuffer()], amm);
  const ammWsol = getAssociatedTokenAddressSync(NATIVE_MINT, ammAuthority, true);
  return { bondingVault, ammWsol };
}

// ---------- pump.fun fee sharing (FEE_SHARE_MINT) ----------
// When a coin's fees are shared, they wait on the bonding curve and in the sharing config's vault.
// Anyone may pay them out: sweep_creator_fee then distribute_creator_fees_v2 (pump public docs,
// docs/instructions/CREATOR_FEE_SHARING.md and SWEEP_FEES.md). Lamports go straight to each shareholder.
const PUMP_ID = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const PFEE_ID = new PublicKey("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ");
const IX_SWEEP_CREATOR_FEE = Buffer.from([32, 246, 191, 52, 8, 201, 73, 186]);
const IX_DISTRIBUTE_V2 = Buffer.from([255, 203, 19, 79, 244, 68, 8, 159, 0]); // initialize_ata = false

async function feeShareAccounts(connection, wallet) {
  const mint = new PublicKey(config.feeShareMint);
  const pda = (seeds, program) => PublicKey.findProgramAddressSync(seeds, program)[0];
  const bondingCurve = pda([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP_ID);
  const sharingConfig = pda([Buffer.from("sharing-config"), mint.toBuffer()], PFEE_ID);
  const creatorVault = pda([Buffer.from("creator-vault"), sharingConfig.toBuffer()], PUMP_ID);
  const [bc, sc, cv] = await connection.getMultipleAccountsInfo([bondingCurve, sharingConfig, creatorVault]);
  if (!bc) throw new Error("FEE_SHARE_MINT: no pump.fun bonding curve for that coin.");
  if (!sc) throw new Error("FEE_SHARE_MINT: fee sharing isn't set up for that coin.");
  if (!new PublicKey(bc.data.subarray(49, 81)).equals(sharingConfig)) throw new Error("FEE_SHARE_MINT: the coin's fees don't go to its sharing config.");
  if (bc.data[48] === 1) throw new Error("FEE_SHARE_MINT: the coin has moved to PumpSwap; claiming from the pool isn't built yet.");
  const shareholders = [];
  for (let i = 0, n = sc.data.readUInt32LE(76); i < n; i++) {
    const o = 80 + i * 34;
    shareholders.push({ address: new PublicKey(sc.data.subarray(o, o + 32)), bps: sc.data.readUInt16LE(o + 32) });
  }
  const mine = shareholders.find((h) => h.address.equals(wallet));
  if (!mine) throw new Error("FEE_SHARE_MINT: this wallet isn't one of the coin's fee shareholders.");
  const quoteRaw = bc.data.length >= 115 ? new PublicKey(bc.data.subarray(83, 115)) : PublicKey.default;
  const quoteMint = quoteRaw.equals(PublicKey.default) ? NATIVE_MINT : quoteRaw;
  if (!quoteMint.equals(NATIVE_MINT)) throw new Error("FEE_SHARE_MINT: only SOL-paired coins are supported.");
  const onCurve = bc.data.length >= 133 ? Number(bc.data.readBigUInt64LE(125)) : 0; // BondingCurve.creator_fee
  const inVault = cv ? Math.max(0, cv.lamports - (await rentFor(connection, cv.data.length))) : 0;
  return { mint, bondingCurve, sharingConfig, creatorVault, shareholders, quoteMint, myBps: mine.bps, pendingLamports: onCurve + inVault };
}

async function buildFeeShareClaim(connection, wallet) {
  const a = await feeShareAccounts(connection, wallet);
  const pda = (seeds) => PublicKey.findProgramAddressSync(seeds, PUMP_ID)[0];
  const ata = (owner) => getAssociatedTokenAddressSync(a.quoteMint, owner, true, TOKEN_PROGRAM_ID);
  const K = (pubkey, isWritable, isSigner = false) => ({ pubkey, isWritable, isSigner });
  const eventAuthority = pda([Buffer.from("__event_authority")]);
  const sweep = new TransactionInstruction({
    programId: PUMP_ID,
    data: IX_SWEEP_CREATOR_FEE,
    keys: [K(wallet, true, true), K(pda([Buffer.from("global")]), false), K(a.mint, false), K(a.quoteMint, false),
      K(TOKEN_PROGRAM_ID, false), K(ASSOCIATED_TOKEN_PROGRAM_ID, false), K(SystemProgram.programId, false),
      K(a.bondingCurve, true), K(ata(a.bondingCurve), true), K(a.creatorVault, true), K(ata(a.creatorVault), true),
      K(eventAuthority, false), K(PUMP_ID, false)],
  });
  const distribute = new TransactionInstruction({
    programId: PUMP_ID,
    data: IX_DISTRIBUTE_V2,
    keys: [K(wallet, true, true), K(a.mint, false), K(a.bondingCurve, false), K(a.sharingConfig, false), K(a.creatorVault, true),
      K(SystemProgram.programId, false), K(eventAuthority, false), K(PUMP_ID, false), K(ata(a.creatorVault), true),
      K(a.quoteMint, false), K(TOKEN_PROGRAM_ID, false), K(ASSOCIATED_TOKEN_PROGRAM_ID, false),
      ...a.shareholders.map((h) => K(h.address, true))],
  });
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const priceMicroLamports = Math.max(1, Math.floor((config.priorityFeeSol * LAMPORTS_PER_SOL * 1e6) / 250_000));
  return new VersionedTransaction(new TransactionMessage({
    payerKey: wallet,
    recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 250_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priceMicroLamports }), sweep, distribute],
  }).compileToV0Message());
}

// SOL waiting in the vaults, minus the rent each account must keep. One RPC call.
export async function pendingFeesSol(connection, wallet) {
  if (config.feeShareMint) {
    const a = await feeShareAccounts(connection, wallet);
    return ((a.pendingLamports * a.myBps) / 10_000) / LAMPORTS_PER_SOL; // this wallet's share
  }
  const { bondingVault, ammWsol } = feeVaults(wallet);
  const [a, b] = await connection.getMultipleAccountsInfo([bondingVault, ammWsol]);
  let lamports = 0;
  if (a) lamports += Math.max(0, a.lamports - (await rentFor(connection, a.data.length)));
  if (b && b.data.length >= 72) lamports += Number(b.data.readBigUInt64LE(64)); // token amount of the WSOL account
  return lamports / LAMPORTS_PER_SOL;
}
const rentCache = new Map();
async function rentFor(connection, size) {
  if (!rentCache.has(size)) rentCache.set(size, await connection.getMinimumBalanceForRentExemption(size));
  return rentCache.get(size);
}

// Pump program (bonding curve), PumpSwap AMM, Pump Fees. If PumpPortal's transaction uses a
// program not listed here, the claim is refused and the program ID is shown, so you can
// check it and add it with EXTRA_ALLOWED_PROGRAMS.
export const PUMP_PROGRAMS = [
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
  "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ",
];

const ALLOWED_PROGRAMS = new Set([
  ...PUMP_PROGRAMS,
  ...config.extraAllowedPrograms,
  ComputeBudgetProgram.programId.toBase58(),
  SystemProgram.programId.toBase58(),
  TOKEN_PROGRAM_ID.toBase58(),
  TOKEN_2022_PROGRAM_ID.toBase58(),
  ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
]);

const MAX_PRIORITY_LAMPORTS = 1_000_000; // 0.001 SOL

// ---------- ledger ----------

const LEDGER_FILE = path.join(dataDir, "fuel.json");
const emptyLedger = () => ({ claims: [], used: 0, lastCheckAt: null, lastError: null });
let ledger = fs.existsSync(LEDGER_FILE) ? JSON.parse(fs.readFileSync(LEDGER_FILE, "utf8")) : emptyLedger();

function saveLedger() {
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = `${LEDGER_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2));
  fs.renameSync(tmp, LEDGER_FILE);
}

export const fuelEnabled = () => Boolean(config.fuelWallet);

export function fuelStatus() {
  const claimedSol = ledger.claims.reduce((sum, c) => sum + c.sol, 0);
  // BASE_REPLIES are free; every SOL_PER_REPLY of claimed fees adds one more on top.
  const earned = config.baseReplies + Math.floor(claimedSol / config.solPerReply + 1e-9);
  let canClaim = false;
  let keyProblem = null;
  try {
    canClaim = Boolean(loadSigner());
    if (!canClaim) keyProblem = "No SOLANA_PRIVATE_KEY set, so auto-claim is off.";
  } catch (err) {
    keyProblem = err.message;
  }
  return {
    enabled: fuelEnabled(),
    wallet: config.fuelWallet,
    canClaim,
    keyProblem,
    solPerReply: config.solPerReply,
    claimedSol: +claimedSol.toFixed(6),
    earned,
    used: ledger.used,
    left: Math.max(0, earned - ledger.used),
    claims: ledger.claims.slice(-10).reverse(),
    lastCheckAt: ledger.lastCheckAt,
    pendingSol: ledger.pendingSol ?? null,
    lastError: ledger.lastError,
    claimEverySeconds: config.claimEverySeconds,
  };
}

export const hasFuel = () => !fuelEnabled() || fuelStatus().left > 0;

export function useFuel(delta) {
  ledger.used = Math.max(0, ledger.used + delta);
  saveLedger();
}

// ---------- key ----------

// Accepts a base58 secret key (Phantom/Solflare export) or a JSON byte array (solana-keygen file contents).
export function loadSigner(raw = process.env.SOLANA_PRIVATE_KEY) {
  const secretText = (raw ?? "").trim();
  if (!secretText) return null;
  let secret;
  try {
    secret = secretText.startsWith("[") ? Uint8Array.from(JSON.parse(secretText)) : bs58.decode(secretText);
  } catch {
    throw new Error("SOLANA_PRIVATE_KEY is not a valid base58 key or JSON byte array.");
  }
  const signer = Keypair.fromSecretKey(secret);
  if (signer.publicKey.toBase58() !== config.fuelWallet) {
    throw new Error("SOLANA_PRIVATE_KEY does not belong to FUEL_WALLET. Refusing to use it.");
  }
  return signer;
}

// ---------- inspection ----------

async function resolveKeys(tx, connection) {
  const lookups = await Promise.all(
    tx.message.addressTableLookups.map(async (l) => {
      const { value } = await connection.getAddressLookupTable(l.accountKey);
      if (!value) throw new Error(`Lookup table ${l.accountKey.toBase58()} not found.`);
      return value;
    }),
  );
  return tx.message.getAccountKeys({ addressLookupTableAccounts: lookups });
}

// Throws with a plain reason if the transaction does anything a fee claim shouldn't.
export async function inspectClaimTx(tx, wallet, connection) {
  const msg = tx.message;
  const keys = await resolveKeys(tx, connection);
  const key = (i) => keys.get(i);

  if (!key(0).equals(wallet)) throw new Error("Refused: the fee payer is not your wallet.");
  if (msg.header.numRequiredSignatures !== 1) throw new Error("Refused: the transaction wants extra signers.");

  let unitLimit = 200_000 * msg.compiledInstructions.length;
  let microLamports = 0;

  for (const ix of msg.compiledInstructions) {
    const program = key(ix.programIdIndex).toBase58();
    if (!ALLOWED_PROGRAMS.has(program)) {
      throw new Error(`Refused: unknown program ${program}. Check it, then add it to EXTRA_ALLOWED_PROGRAMS if it's legit.`);
    }
    const data = Buffer.from(ix.data);
    const acct = (i) => key(ix.accountKeyIndexes[i]);

    if (program === ComputeBudgetProgram.programId.toBase58()) {
      if (data[0] === 2) unitLimit = data.readUInt32LE(1);
      if (data[0] === 3) microLamports = Number(data.readBigUInt64LE(1));
    } else if (program === SystemProgram.programId.toBase58()) {
      // Only account creation (rent) is fine. Transfers, assign and allocate are not.
      const op = data.readUInt32LE(0);
      if (op !== 0 && op !== 3) throw new Error(`Refused: System instruction ${op} (transfer/assign/allocate) in a claim.`);
      if (acct(1).equals(wallet)) throw new Error("Refused: the transaction tries to re-create your wallet account.");
    } else if (program === TOKEN_PROGRAM_ID.toBase58() || program === TOKEN_2022_PROGRAM_ID.toBase58()) {
      const op = data[0];
      if (op === 9) {
        // CloseAccount: the SOL must come back to your wallet (unwrapping WSOL).
        if (!acct(1).equals(wallet)) throw new Error("Refused: a token account would be closed into someone else's wallet.");
      } else if (op === 1) {
        if (!acct(2).equals(wallet)) throw new Error("Refused: creates a token account owned by someone else.");
      } else if (op === 16 || op === 18) {
        if (!new PublicKey(data.subarray(1, 33)).equals(wallet)) throw new Error("Refused: creates a token account owned by someone else.");
      } else if (op !== 17) {
        throw new Error(`Refused: token instruction ${op} (transfer/approve/authority change) in a claim.`);
      }
    } else if (program === ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()) {
      // Create / create-idempotent only. Pump's claim creates a WSOL account for its own fee vault,
      // which can only cost rent; the simulation below refuses any claim that leaves you with less SOL.
      if (data.length > 0 && data[0] > 1) throw new Error("Refused: unexpected associated-token instruction.");
      if (!acct(0).equals(wallet)) throw new Error("Refused: an associated-token instruction with an unexpected payer.");
    }
  }

  const priorityLamports = (microLamports * unitLimit) / 1_000_000;
  if (priorityLamports > MAX_PRIORITY_LAMPORTS) {
    throw new Error(`Refused: priority fee of ${(priorityLamports / LAMPORTS_PER_SOL).toFixed(6)} SOL is too high.`);
  }
}

// Simulates the claim. Returns the SOL the wallet gains. Throws if any token balance would drop.
export async function simulateGain(tx, wallet, connection) {
  const tokenAccounts = [
    ...(await connection.getTokenAccountsByOwner(wallet, { programId: TOKEN_PROGRAM_ID })).value,
    ...(await connection.getTokenAccountsByOwner(wallet, { programId: TOKEN_2022_PROGRAM_ID })).value,
  ];
  const preLamports = await connection.getBalance(wallet, "confirmed");
  const sim = await connection.simulateTransaction(tx, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: "confirmed",
    accounts: { encoding: "base64", addresses: [wallet, ...tokenAccounts.map((a) => a.pubkey)].map(String) },
  });
  if (sim.value.err) {
    const logs = (sim.value.logs ?? []).slice(-4).join(" | ");
    throw new Error(`Claim simulation failed (often means nothing to claim): ${JSON.stringify(sim.value.err)} ${logs}`);
  }
  const post = sim.value.accounts ?? [];

  tokenAccounts.forEach((acc, i) => {
    const pre = Buffer.from(acc.account.data);
    const mint = new PublicKey(pre.subarray(0, 32));
    const preAmount = pre.readBigUInt64LE(64);
    const after = post[i + 1];
    const postAmount = after?.data ? Buffer.from(after.data[0], "base64").readBigUInt64LE(64) : 0n;
    if (postAmount < preAmount && !mint.equals(NATIVE_MINT)) {
      throw new Error(`Refused: the claim would reduce your ${mint.toBase58()} token balance.`);
    }
  });

  const postLamports = post[0]?.lamports ?? 0;
  // Negative means nothing to claim (only fees). claimFees never sends unless this is >= MIN_CLAIM_SOL.
  return (postLamports - preLamports) / LAMPORTS_PER_SOL;
}

async function waitForConfirmation(connection, signature, timeoutMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const { value } = await connection.getSignatureStatuses([signature]);
    const status = value[0];
    if (status?.err) throw new Error(`Claim failed on-chain: ${JSON.stringify(status.err)}`);
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return;
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`Claim not confirmed within ${timeoutMs / 1000}s. Check https://solscan.io/tx/${signature}`);
}

// ---------- claim ----------

let claiming = false;

export async function claimFees({
  connection = new Connection(config.solanaRpc, "confirmed"),
  fetchImpl = fetch,
  signer = loadSigner(),
} = {}) {
  if (!fuelEnabled()) throw new Error("Fuel is off: set FUEL_WALLET in .env.");
  if (!signer) throw new Error("No SOLANA_PRIVATE_KEY set, so auto-claim is off.");
  if (claiming) return { skipped: "A claim is already running." };
  claiming = true;
  ledger.lastCheckAt = new Date().toISOString(); // saved with the next claim or error
  try {
    const wallet = signer.publicKey;

    let tx;
    if (config.feeShareMint) {
      tx = await buildFeeShareClaim(connection, wallet); // built here, not by PumpPortal
    } else {
      const res = await fetchImpl(PUMPPORTAL_LOCAL_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ publicKey: wallet.toBase58(), action: "collectCreatorFee", priorityFee: config.priorityFeeSol }),
      });
      if (!res.ok) throw new Error(`PumpPortal answered ${res.status} ${res.statusText} (often means nothing to claim).`);
      tx = VersionedTransaction.deserialize(new Uint8Array(await res.arrayBuffer()));
    }

    await inspectClaimTx(tx, wallet, connection);
    const expected = await simulateGain(tx, wallet, connection);
    if (expected < config.minClaimSol) {
      if (ledger.lastError) {
        ledger.lastError = null;
        saveLedger();
      }
      return { skipped: expected > 0 ? `Only ${expected.toFixed(6)} SOL to claim (minimum ${config.minClaimSol}).` : "Nothing to claim yet." };
    }

    const before = await connection.getBalance(wallet, "confirmed");
    tx.sign([signer]);
    const signature = await connection.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
    await waitForConfirmation(connection, signature);
    const after = await connection.getBalance(wallet, "confirmed");

    const sol = Math.max(0, (after - before) / LAMPORTS_PER_SOL);
    ledger.claims.push({ at: new Date().toISOString(), signature, sol: +sol.toFixed(9) });
    ledger.lastError = null;
    saveLedger();
    return { claimed: sol, signature, repliesLeft: fuelStatus().left };
  } catch (err) {
    ledger.lastError = err.message;
    saveLedger();
    throw err;
  } finally {
    claiming = false;
  }
}

// Checks for fees every CLAIM_EVERY_SECONDS. A check with nothing to claim sends no transaction
// and costs nothing. On errors (e.g. rate limits) it waits longer, up to a minute, then speeds back up.
export function startClaimLoop(log = console) {
  if (!fuelEnabled() || config.claimEverySeconds <= 0) return;
  let signer;
  try {
    signer = loadSigner();
  } catch (err) {
    log.error(`Fuel: ${err.message}`);
    return;
  }
  if (!signer) {
    log.log("Fuel: no SOLANA_PRIVATE_KEY, so fees won't be claimed automatically.");
    return;
  }
  const base = config.claimEverySeconds * 1000;
  let delay = base;
  let lastMessage = "";
  const say = (fn, msg) => {
    if (msg !== lastMessage) fn(`Fuel: ${msg}`); // don't repeat the same line every second
    lastMessage = msg;
  };
  const connection = new Connection(config.solanaRpc, "confirmed");
  let lastPortalCall = 0;
  const tick = async () => {
    try {
      // Every second: read the fee vaults (free). Only ask PumpPortal when fees are waiting,
      // and never more than its limit of 5 times a minute.
      const waiting = await pendingFeesSol(connection, signer.publicKey);
      ledger.pendingSol = waiting;
      ledger.lastCheckAt = new Date().toISOString();
      if (ledger.lastError) {
        ledger.lastError = null; // the vault read worked, so any old error is stale
        saveLedger();
      }
      if (waiting < config.minClaimSol || (!config.feeShareMint && Date.now() - lastPortalCall < PUMPPORTAL_MIN_GAP_MS)) {
        say(log.log, "watching for fees…");
        delay = base;
        return setTimeout(tick, delay);
      }
      lastPortalCall = Date.now();
      const r = await claimFees({ signer, connection });
      if (r.claimed) say(log.log, `claimed ${r.claimed.toFixed(6)} SOL (https://solscan.io/tx/${r.signature})`);
      else say(log.log, "watching for fees…");
      delay = base;
    } catch (e) {
      say(log.error, e.message);
      delay = Math.min(60_000, Math.max(delay * 2, 2000));
    }
    setTimeout(tick, delay);
  };
  setTimeout(tick, 3000);
  log.log(`Fuel: checking for creator fees every ${config.claimEverySeconds}s.`);
}
