/**
 * Arrivo x Gloam on Base: private USDC payments for invoices.
 * Node-only (it proves with snarkjs). Seller side prices an invoice and settles
 * a presented payment; buyer side shields, pays and builds the X-PAYMENT header.
 */
import {
  createWalletClient,
  createPublicClient,
  http,
  erc20Abi,
  parseUnits,
  formatUnits,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildShieldBoundIntent,
  buildGloamPaymentRequirements,
  buildGloamPayment,
  generateReceiveKey,
  settleGloamPayment,
  sweepChainFromClient,
  relaySubmitter,
  transferCallArgs,
  POOL_TRANSFER_ABI,
  encodePaymentHeader,
  decodePaymentHeader,
  artifactProver,
  syncTree,
  circuitArtifactFiles,
  circuitArtifactUrls,
  approvalSteps,
  getGloamNetwork,
  gloamReadTransport,
  type GloamNetwork,
  type PoolCircuit,
  type Prover,
  type ReceiveKey,
  type GloamPaymentRequirements,
  scanIncomingPayments,
  sweepReceivedNote,
  notePackageToExport,
  buildPaymentRequestLink,
} from "@gloamtrade/sdk";

const shieldBoundAbi = [
  {
    type: "function",
    name: "shieldBound",
    stateMutability: "payable",
    inputs: [
      { name: "asset", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "commitment", type: "bytes32" },
      { name: "proof", type: "bytes" },
    ],
    outputs: [],
  },
] as const;

const DATA_DIR = process.env.GLOAM_DATA_DIR?.trim() || join(process.cwd(), ".gloam");
const CACHE = process.env.GLOAM_CIRCUITS_CACHE?.trim() || join(homedir(), ".cache", "gloam", "circuits");
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

export function baseNetwork(): GloamNetwork {
  const net = getGloamNetwork("base-mainnet");
  if (!net) throw new Error("This @gloamtrade/sdk has no base-mainnet pool.");
  return net;
}

export function baseUsdc(net: GloamNetwork = baseNetwork()) {
  const a = net.assets.find((x) => x.symbol.toUpperCase() === "USDC");
  if (!a) throw new Error("USDC is not listed on Base for this SDK version.");
  return a;
}

function clients(net: GloamNetwork, key?: Hex) {
  const rpc = process.env.GLOAM_RPC?.trim() || net.rpcUrl;
  const pub = createPublicClient({
    chain: net.chain,
    transport: gloamReadTransport({
      rpcUrl: rpc,
      historyRpc: rpc === net.rpcUrl ? net.historyRpc : null,
      logCanary: net.logCanary ?? null,
    }),
  });
  const wallet = key
    ? createWalletClient({ account: privateKeyToAccount(key), chain: net.chain, transport: http(rpc) })
    : null;
  return { pub, wallet, rpc };
}

async function artifact(rel: string, url: string, expected: string): Promise<string> {
  const p = join(CACHE, rel);
  if (existsSync(p) && sha256(readFileSync(p)) === expected) return p;
  console.log(`Downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not download ${url} (HTTP ${res.status}).`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (sha256(bytes) !== expected) throw new Error(`${url} does not match its published SHA-256.`);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, bytes);
  return p;
}

export async function proverFor(circuit: PoolCircuit, net: GloamNetwork): Promise<Prover> {
  const files = circuitArtifactFiles(circuit, net.ceremony);
  const urls = circuitArtifactUrls(circuit, net.chainId);
  const wasm = await artifact(files.wasm, urls.wasm, files.sha256.wasm);
  const zkey = await artifact(files.zkey, urls.zkey, files.sha256.zkey);
  return artifactProver({ wasm, zkey });
}

/** Save secrets BEFORE anything is sent: a note secret is the money. */
function saveSecret(file: string, entry: unknown) {
  mkdirSync(DATA_DIR, { recursive: true });
  const p = join(DATA_DIR, file);
  const list: unknown[] = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : [];
  list.push({ at: new Date().toISOString(), ...(entry as object) });
  writeFileSync(p, JSON.stringify(list, null, 2));
}

// ── Seller (Arrivo server) ───────────────────────────────────────────────────

/** The seller's receive identity. Made once, then kept on disk (gitignore .gloam/). */
export async function sellerKey(): Promise<ReceiveKey> {
  const p = join(DATA_DIR, "seller-receive-key.json");
  if (existsSync(p)) return JSON.parse(readFileSync(p, "utf8")) as ReceiveKey;
  const k = await generateReceiveKey();
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(p, JSON.stringify(k, null, 2));
  return k;
}

export async function createRequirements(opts: {
  amountUsdc: string;
  resource: string;
  description?: string;
}): Promise<GloamPaymentRequirements> {
  const net = baseNetwork();
  const usdc = baseUsdc(net);
  const seller = await sellerKey();
  return buildGloamPaymentRequirements({
    amountWei: parseUnits(opts.amountUsdc, usdc.decimals),
    asset: usdc.address,
    assetSymbol: usdc.symbol,
    payTo: seller.tag,
    resource: opts.resource,
    description: opts.description ?? "Arrivo invoice",
    poolAddress: net.pool,
    network: net.chainId,
  });
}

/** Open, verify and sweep a presented X-PAYMENT header. Mark an invoice paid only when grantAccess is true. */
export async function settleHeader(requirements: GloamPaymentRequirements, header: string) {
  const net = baseNetwork();
  const sellerGasKey = process.env.GLOAM_SELLER_KEY?.trim() as Hex | undefined;
  const relayUrl = process.env.GLOAM_RELAY_URL?.trim();
  if (!relayUrl && !sellerGasKey) {
    throw new Error("Set GLOAM_SELLER_KEY (a wallet with a little ETH on Base to pay sweep gas) or GLOAM_RELAY_URL.");
  }
  const { pub, wallet } = clients(net, sellerGasKey);
  const seller = await sellerKey();
  const prove = await proverFor("transfer", net);
  const presented = decodePaymentHeader(header);
  const settled = await settleGloamPayment({
    requirements,
    payload: presented,
    receiveKey: seller,
    prove,
    chain: sweepChainFromClient(pub, { pool: net.pool, fromBlock: net.deployBlock }),
    submit: relayUrl
      ? relaySubmitter({ url: relayUrl })
      : (intent) =>
          wallet!.writeContract({
            address: intent.exec.poolAddress,
            abi: POOL_TRANSFER_ABI,
            functionName: "transfer",
            args: transferCallArgs(intent),
          }),
    beforeSubmit: (fresh) => saveSecret("seller-notes.json", { kind: "fresh", commitment: fresh.commitment, secret: fresh.secret }),
  });
  return {
    grantAccess: settled.grantAccess,
    status: settled.status,
    reason: settled.reason,
    sweepHash: settled.sweep?.hash ?? null,
  };
}

// ── Buyer (the payer: a script today, a browser button later) ───────────────

export async function payRequirements(opts: {
  requirements: GloamPaymentRequirements;
  buyerKey: Hex;
  fundUsdc: string;
}) {
  const net = baseNetwork();
  const usdc = baseUsdc(net);
  const { pub, wallet } = clients(net, opts.buyerKey);
  const account = wallet!.account!;
  const show = (v: bigint) => `${formatUnits(v, usdc.decimals)} ${usdc.symbol}`;
  const fund = parseUnits(opts.fundUsdc, usdc.decimals);
  const price = BigInt(opts.requirements.maxAmountRequired);
  if (fund < price) throw new Error(`Fund amount ${show(fund)} is below the price ${show(price)}.`);

  const eth = await pub.getBalance({ address: account.address });
  if (eth === 0n) throw new Error(`${account.address} has no ETH on Base for gas.`);
  const bal = await pub.readContract({ address: usdc.address, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
  if (bal < fund) throw new Error(`${account.address} holds ${show(bal)} but needs ${show(fund)}.`);

  console.log(`Shielding ${show(fund)} from ${account.address}`);
  const shield = await buildShieldBoundIntent({
    chainId: net.chainId,
    poolAddress: net.pool,
    asset: usdc.address,
    amountWei: fund,
    prover: await proverFor("shield", net),
  });
  saveSecret("buyer-notes.json", { kind: "funding", commitment: shield.note.commitment, secret: shield.note.secret, amountWei: fund.toString() });

  const allowance = await pub.readContract({ address: usdc.address, abi: erc20Abi, functionName: "allowance", args: [account.address, net.pool] });
  let approveHash: Hex | null = null;
  for (const value of approvalSteps(net.chainId, usdc.address, allowance, fund)) {
    approveHash = await wallet!.writeContract({ address: usdc.address, abi: erc20Abi, functionName: "approve", args: [net.pool, value] });
    const r = await pub.waitForTransactionReceipt({ hash: approveHash });
    if (r.status !== "success") throw new Error("The approval reverted.");
  }
  const shieldHash = await wallet!.writeContract({
    address: shield.exec.poolAddress,
    abi: shieldBoundAbi,
    functionName: "shieldBound",
    args: shield.exec.args as readonly [`0x${string}`, bigint, `0x${string}`, `0x${string}`],
    value: shield.exec.valueWei,
  });
  const shielded = await pub.waitForTransactionReceipt({ hash: shieldHash });
  if (shielded.status !== "success") throw new Error("The deposit reverted.");
  console.log(`Shielded: ${shieldHash}`);

  const synced = await syncTree(pub, { pool: net.pool, fromBlock: net.deployBlock });
  const path = await synced.pathForCommitment(shield.note.commitment);
  if (!path) throw new Error("Source note not in the tree yet. Run again in a moment.");

  const payment = await buildGloamPayment({
    requirements: opts.requirements,
    senderSecretHex: shield.note.secret,
    senderNoteAmountWei: fund,
    path,
    prove: await proverFor("transfer", net),
  });
  saveSecret("buyer-notes.json", { kind: "change", commitment: payment.changeNote.commitment, secret: payment.changeNote.secret, amountWei: payment.changeNote.amountWei });

  console.log("Sending the private payment");
  const sendHash = await wallet!.writeContract({
    address: payment.intent.exec.poolAddress,
    abi: POOL_TRANSFER_ABI,
    functionName: "transfer",
    args: transferCallArgs(payment.intent),
  });
  const receipt = await pub.waitForTransactionReceipt({ hash: sendHash });
  if (receipt.status !== "success") throw new Error("Transfer reverted.");
  payment.payload.payload.txHash = sendHash;
  console.log(`Paid: ${sendHash}`);
  return {
    header: encodePaymentHeader(payment.payload),
    approveHash,
    shieldHash,
    sendHash,
  };
}

// ── Seller: pay link + automatic detection (the payer uses the Gloam app) ───

const noteFor = (invoiceId: string) => `arrivo:${invoiceId}`;

/** The link/QR the client opens: the Gloam app with amount, token and invoice note prefilled. */
export async function invoicePayLink(opts: { amountUsdc: string; invoiceId: string; name?: string }) {
  const net = baseNetwork();
  const usdc = baseUsdc(net);
  const seller = await sellerKey();
  return buildPaymentRequestLink({
    payTo: seller.tag,
    network: net,
    asset: usdc.address,
    amount: opts.amountUsdc,
    note: noteFor(opts.invoiceId),
    name: (opts.name ?? "Arrivo invoice").slice(0, 40),
  });
}

const inFlight = new Map<string, Promise<unknown>>();

export type InvoiceCheck =
  | { status: "waiting" }
  | { status: "sweeping" }
  | { status: "paid"; paymentTx: string | null; sweepHash: string | null }
  | { status: "unconfirmed" | "failed" | "already_spent" | "not_settled" | "bad_note"; reason: string | null };

/**
 * Look for a payment sealed to Arrivo's receive key that carries this invoice's
 * note and at least the invoice amount. If found, sweep it. Mark the invoice
 * paid only when status is "paid" (the sweep confirmed).
 */
export async function checkInvoicePayment(opts: { invoiceId: string; amountUsdc: string }): Promise<InvoiceCheck> {
  if (inFlight.has(opts.invoiceId)) return { status: "sweeping" };
  const run = (async (): Promise<InvoiceCheck> => {
    const net = baseNetwork();
    const usdc = baseUsdc(net);
    const sellerGasKey = process.env.GLOAM_SELLER_KEY?.trim() as Hex | undefined;
    const relayUrl = process.env.GLOAM_RELAY_URL?.trim();
    if (!relayUrl && !sellerGasKey) throw new Error("Set GLOAM_SELLER_KEY (or GLOAM_RELAY_URL).");
    const { pub, wallet } = clients(net, sellerGasKey);
    const seller = await sellerKey();

    const latest = await pub.getBlockNumber();
    const { payments } = await scanIncomingPayments({
      client: pub,
      network: net,
      receiveKey: seller,
      fromBlock: latest > 100_000n ? latest - 100_000n : 0n,
    });
    const want = parseUnits(opts.amountUsdc, usdc.decimals);
    const match = payments.find(
      (p) =>
        p.note === noteFor(opts.invoiceId) &&
        p.asset.toLowerCase() === usdc.address.toLowerCase() &&
        BigInt(p.amountWei) >= want
    );
    if (!match) return { status: "waiting" };

    saveSecret("seller-notes.json", { kind: "received", commitment: match.commitment, sealedTicket: match.sealedTicket });
    const swept = await sweepReceivedNote({
      note: await notePackageToExport(match.notePackage),
      poolAddress: net.pool,
      chainId: net.chainId,
      prove: await proverFor("transfer", net),
      chain: sweepChainFromClient(pub, { pool: net.pool, fromBlock: net.deployBlock }),
      submit: relayUrl
        ? relaySubmitter({ url: relayUrl })
        : (intent) =>
            wallet!.writeContract({
              address: intent.exec.poolAddress,
              abi: POOL_TRANSFER_ABI,
              functionName: "transfer",
              args: transferCallArgs(intent),
            }),
      beforeSubmit: (fresh) => saveSecret("seller-notes.json", { kind: "fresh", commitment: fresh.commitment, secret: fresh.secret }),
    });
    if (swept.final) return { status: "paid", paymentTx: match.txHash, sweepHash: swept.hash };
    return { status: swept.status as "unconfirmed" | "failed" | "already_spent" | "not_settled" | "bad_note", reason: swept.reason };
  })();
  inFlight.set(opts.invoiceId, run);
  try {
    return await run;
  } finally {
    inFlight.delete(opts.invoiceId);
  }
}
