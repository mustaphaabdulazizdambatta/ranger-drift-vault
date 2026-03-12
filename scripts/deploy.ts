#!/usr/bin/env ts-node
/**
 * Deployment Script
 * Deploys vault program, initializes vault state, creates Drift subaccount
 *
 * Usage:
 *   DRY_RUN=true ts-node scripts/deploy.ts          # Simulate
 *   RPC_URL=https://... ts-node scripts/deploy.ts    # Deploy to mainnet
 */

import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  AnchorProvider,
  Program,
  Wallet,
  BN,
  setProvider,
  workspace,
} from "@coral-xyz/anchor";
import {
  DriftClient,
  initialize as driftInitialize,
  getUserAccountPublicKey,
} from "@drift-labs/sdk";
import * as fs from "fs";

// ─── Config ──────────────────────────────────────────────────────────────────

const RPC_URL = process.env.RPC_URL || "https://api.mainnet-beta.solana.com";
const KEYPAIR_PATH = process.env.KEYPAIR || "./keypair.json";
const DRY_RUN = process.env.DRY_RUN !== "false";

const VAULT_PARAMS = {
  minDepositAmount: new BN(10_000_000),   // 10 USDC (6 decimals)
  maxLeverage: new BN(15_000),            // 1.5x
  performanceFeeBps: new BN(2_000),       // 20%
  managementFeeBps: new BN(200),          // 2% annual
};

// ─── Main Deploy ─────────────────────────────────────────────────────────────

async function deploy() {
  console.log("=== Ranger-Drift Vault Deployment ===");
  console.log(`Network: ${RPC_URL}`);
  console.log(`Dry Run: ${DRY_RUN}`);
  console.log("");

  // Load keypair
  const keypairData = JSON.parse(fs.readFileSync(KEYPAIR_PATH, "utf-8"));
  const authority = Keypair.fromSecretKey(Uint8Array.from(keypairData));
  console.log(`Authority: ${authority.publicKey.toBase58()}`);

  const connection = new Connection(RPC_URL, "confirmed");

  // Check balance
  const balance = await connection.getBalance(authority.publicKey);
  console.log(`SOL Balance: ${balance / LAMPORTS_PER_SOL} SOL`);

  if (balance < 0.1 * LAMPORTS_PER_SOL) {
    throw new Error("Insufficient SOL for deployment. Need at least 0.1 SOL.");
  }

  // Derive vault PDA
  const [vaultPda, vaultBump] = await PublicKey.findProgramAddress(
    [Buffer.from("vault"), authority.publicKey.toBuffer()],
    new PublicKey("8Nybbb5Lx2GhMUF5PnLVQiGbrrikDiZDMqArzgGmXpJw")
  );
  console.log(`\nVault PDA: ${vaultPda.toBase58()} (bump: ${vaultBump})`);

  // Derive vault USDC account PDA
  const [vaultUsdcPda] = await PublicKey.findProgramAddress(
    [Buffer.from("vault_usdc"), vaultPda.toBuffer()],
    new PublicKey("8Nybbb5Lx2GhMUF5PnLVQiGbrrikDiZDMqArzgGmXpJw")
  );
  console.log(`Vault USDC Account: ${vaultUsdcPda.toBase58()}`);

  if (DRY_RUN) {
    console.log("\n[DRY RUN] Would deploy with params:");
    console.log(JSON.stringify({
      vaultPda: vaultPda.toBase58(),
      vaultUsdcPda: vaultUsdcPda.toBase58(),
      params: {
        minDepositAmount: VAULT_PARAMS.minDepositAmount.toString(),
        maxLeverage: VAULT_PARAMS.maxLeverage.toString(),
        performanceFeeBps: VAULT_PARAMS.performanceFeeBps.toString(),
        managementFeeBps: VAULT_PARAMS.managementFeeBps.toString(),
      }
    }, null, 2));

    // Write deployment config
    writeDeploymentConfig(authority.publicKey.toBase58(), vaultPda.toBase58(), vaultUsdcPda.toBase58());
    console.log("\n[DRY RUN] Deployment config written to deployment.json");
    return;
  }

  // === LIVE DEPLOYMENT ===
  const provider = new AnchorProvider(
    connection,
    new Wallet(authority),
    { commitment: "confirmed" }
  );
  setProvider(provider);

  // Initialize Drift client
  const driftClient = new DriftClient({
    connection,
    wallet: provider.wallet as any,
    programID: new PublicKey("dRiftyHA39MWEi3m9aunc5MzRF1JYuBsbn6VPcn33UH"),
    env: "mainnet-beta",
  });
  await driftClient.subscribe();

  // Create Drift subaccount for vault
  console.log("\nCreating Drift subaccount for vault...");
  try {
    const [txSig] = await driftClient.initializeUserAccount(0, "RangerDriftVault");
    console.log(`Drift subaccount created: ${txSig}`);
  } catch (e: any) {
    if (e.message?.includes("already in use")) {
      console.log("Drift subaccount already exists, continuing...");
    } else {
      throw e;
    }
  }

  const [driftSubaccount] = await getUserAccountPublicKey(
    new PublicKey("dRiftyHA39MWEi3m9aunc5MzRF1JYuBsbn6VPcn33UH"),
    authority.publicKey,
    0
  );
  console.log(`Drift Subaccount: ${driftSubaccount.toBase58()}`);

  // Load and call our program
  const program = workspace.RangerDriftVault as Program;

  console.log("\nInitializing vault...");
  const txSig = await program.methods
    .initializeVault(VAULT_PARAMS)
    .accounts({
      authority: authority.publicKey,
      vault: vaultPda,
      vaultUsdcAccount: vaultUsdcPda,
      usdcMint: new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), // USDC mainnet
      driftSubaccount,
    })
    .signers([authority])
    .rpc();

  console.log(`✅ Vault initialized! TX: ${txSig}`);
  console.log(`   Explorer: https://solscan.io/tx/${txSig}`);

  writeDeploymentConfig(
    authority.publicKey.toBase58(),
    vaultPda.toBase58(),
    vaultUsdcPda.toBase58(),
    driftSubaccount.toBase58(),
    txSig
  );

  await driftClient.unsubscribe();
  console.log("\n✅ Deployment complete!");
}

function writeDeploymentConfig(
  authority: string,
  vaultPda: string,
  vaultUsdcPda: string,
  driftSubaccount?: string,
  initTxSig?: string
) {
  const config = {
    deployedAt: new Date().toISOString(),
    network: RPC_URL.includes("mainnet") ? "mainnet-beta" : "devnet",
    authority,
    vaultPda,
    vaultUsdcPda,
    driftSubaccount: driftSubaccount || "PENDING",
    initTxSig: initTxSig || "DRY_RUN",
    params: {
      minDepositAmount: VAULT_PARAMS.minDepositAmount.toString(),
      maxLeverageBps: VAULT_PARAMS.maxLeverage.toString(),
      performanceFeeBps: VAULT_PARAMS.performanceFeeBps.toString(),
      managementFeeBps: VAULT_PARAMS.managementFeeBps.toString(),
    },
    explorerLinks: initTxSig ? {
      transaction: `https://solscan.io/tx/${initTxSig}`,
      vault: `https://solscan.io/account/${vaultPda}`,
    } : {},
  };

  fs.writeFileSync("deployment.json", JSON.stringify(config, null, 2));
}

deploy().catch((err) => {
  console.error("Deployment failed:", err);
  process.exit(1);
});
