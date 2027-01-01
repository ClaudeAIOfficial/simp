// Offline tests for the fee claimer. Uses a fake Solana connection and a fake PumpPortal:
// no real transaction is ever sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import bs58 from "bs58";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createApproveInstruction, createCloseAccountInstruction } from "@solana/spl-token";

const signer = Keypair.generate();
const wallet = signer.publicKey;
const attacker = Keypair.generate().publicKey;

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "simp-fuel-"));
process.env.FUEL_WALLET = wallet.toBase58();
process.env.BASE_REPLIES = "0"; // tests count fee-earned replies only
process.env.SOL_PER_REPLY = "0.01";
process.env.MIN_CLAIM_SOL = "0.002";
delete process.env.SOLANA_PRIVATE_KEY;

const fuel = await import("../src/fuel.js");

const PUMP = new PublicKey(fuel.PUMP_PROGRAMS[0]);
const claimIx = () =>
  new TransactionInstruction({
    programId: PUMP,
    keys: [{ pubkey: wallet, isSigner: true, isWritable: true }],
    data: Buffer.from([20, 22, 86, 123, 198, 28, 219, 132]),
  });

function buildTx(instructions, payer = wallet) {
  const msg = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
    instructions,
  }).compileToV0Message();
  return new VersionedTransaction(msg).serialize();
}

const fakePumpPortal = (bytes) => async () => ({ ok: true, arrayBuffer: async () => bytes });

function tokenAccount(mint, amount) {
  const data = Buffer.alloc(165);
  mint.toBuffer().copy(data, 0);
  wallet.toBuffer().copy(data, 32);
  data.writeBigUInt64LE(amount, 64);
  return { pubkey: Keypair.generate().publicKey, account: { data } };
}

function fakeConnection({ gainLamports = 50_000_000, tokens = [], tokenAfter = null } = {}) {
  let balance = 1_000_000_000;
  const sent = [];
  return {
    sent,
    getAddressLookupTable: async () => ({ value: null }),
    getTokenAccountsByOwner: async (_w, { programId }) => ({ value: programId.equals(TOKEN_PROGRAM_ID) ? tokens : [] }),
    getBalance: async () => balance,
    simulateTransaction: async () => ({
      value: {
        err: null,
        logs: [],
        accounts: [
          { lamports: balance + gainLamports },
          ...tokens.map((t, i) => {
            const d = Buffer.from(t.account.data);
            if (tokenAfter) d.writeBigUInt64LE(tokenAfter[i], 64);
            return { lamports: 2039280, data: [d.toString("base64"), "base64"] };
          }),
        ],
      },
    }),
    sendRawTransaction: async (raw) => {
      sent.push(raw);
      balance += gainLamports - 5000;
      return "FAKE_SIGNATURE";
    },
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }),
  };
}

const claim = (bytes, conn) => fuel.claimFees({ connection: conn, fetchImpl: fakePumpPortal(bytes), signer });

test("a normal claim is signed, sent and turned into replies", async () => {
  const conn = fakeConnection({ gainLamports: 50_000_000 }); // 0.05 SOL
  const tx = buildTx([ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1000 }), claimIx()]);
  const r = await claim(tx, conn);
  assert.equal(conn.sent.length, 1);
  const sentTx = VersionedTransaction.deserialize(conn.sent[0]);
  assert.ok(sentTx.signatures[0].some((b) => b !== 0), "transaction was signed");
  assert.ok(Math.abs(r.claimed - 0.049995) < 1e-9);
  assert.equal(fuel.fuelStatus().earned, 4);
  assert.equal(fuel.fuelStatus().left, 4);
});

test("dust is not claimed", async () => {
  const conn = fakeConnection({ gainLamports: 100_000 }); // 0.0001 SOL
  const r = await claim(buildTx([claimIx()]), conn);
  assert.match(r.skipped, /Only/);
  assert.equal(conn.sent.length, 0);
});

const refused = [
  ["a SOL transfer out of the wallet", () => buildTx([claimIx(), SystemProgram.transfer({ fromPubkey: wallet, toPubkey: attacker, lamports: 1e9 })]), /System instruction 2/],
  ["an unknown program", () => buildTx([new TransactionInstruction({ programId: attacker, keys: [], data: Buffer.alloc(1) })]), /unknown program/],
  ["a token approval", () => buildTx([claimIx(), createApproveInstruction(Keypair.generate().publicKey, attacker, wallet, 1n)]), /token instruction 4/],
  ["closing a token account into someone else's wallet", () => buildTx([claimIx(), createCloseAccountInstruction(Keypair.generate().publicKey, attacker, wallet)]), /someone else's wallet/],
  ["a fee payer that isn't the wallet", () => buildTx([claimIx()], attacker), /fee payer/],
  ["a huge priority fee", () => buildTx([ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000_000 }), claimIx()]), /priority fee/],
];

for (const [name, make, reason] of refused) {
  test(`refuses ${name}`, async () => {
    const conn = fakeConnection();
    await assert.rejects(claim(make(), conn), reason);
    assert.equal(conn.sent.length, 0, "nothing was sent");
  });
}

test("refuses a claim that would lower a token balance", async () => {
  const coin = Keypair.generate().publicKey;
  const conn = fakeConnection({ tokens: [tokenAccount(coin, 1_000_000n)], tokenAfter: [0n] });
  await assert.rejects(claim(buildTx([claimIx()]), conn), /reduce your/);
  assert.equal(conn.sent.length, 0);
});

test("a claim that would only cost fees is skipped, not sent", async () => {
  const conn = fakeConnection({ gainLamports: -760_000 });
  const r = await claim(buildTx([claimIx()]), conn);
  assert.equal(r.skipped, "Nothing to claim yet.");
  assert.equal(conn.sent.length, 0);
});

test("only the FUEL_WALLET key is accepted", () => {
  assert.equal(fuel.loadSigner(bs58.encode(signer.secretKey)).publicKey.toBase58(), wallet.toBase58());
  assert.equal(fuel.loadSigner(JSON.stringify([...signer.secretKey])).publicKey.toBase58(), wallet.toBase58());
  assert.throws(() => fuel.loadSigner(bs58.encode(Keypair.generate().secretKey)), /does not belong/);
  assert.throws(() => fuel.loadSigner("not-a-key!!"), /not a valid/);
  assert.equal(fuel.loadSigner(""), null);
});

test("approvals use fuel and stop at zero", () => {
  const left = fuel.fuelStatus().left;
  for (let i = 0; i < left; i++) fuel.useFuel(+1);
  assert.equal(fuel.hasFuel(), false);
  fuel.useFuel(-1); // a reply that wasn't posted gives its fuel back
  assert.equal(fuel.hasFuel(), true);
});

test("pending fees are read from the on-chain vaults, minus rent", async () => {
  const { pendingFeesSol, feeVaults } = await import("../src/fuel.js");
  const { Keypair } = await import("@solana/web3.js");
  const w = Keypair.generate().publicKey;
  const v = feeVaults(w);
  const wsol = Buffer.alloc(165);
  wsol.writeBigUInt64LE(30_000_000n, 64); // 0.03 WSOL waiting in the AMM vault
  const conn = {
    getMultipleAccountsInfo: async (keys) => {
      assert.ok(keys[0].equals(v.bondingVault) && keys[1].equals(v.ammWsol));
      return [{ lamports: 20_890_880, data: Buffer.alloc(0) }, { lamports: 2_039_280, data: wsol }];
    },
    getMinimumBalanceForRentExemption: async () => 890_880,
  };
  assert.equal(await pendingFeesSol(conn, w), 0.05);
});
