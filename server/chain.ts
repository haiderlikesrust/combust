// Everything that touches Solana. A transaction's signature is handed to `onSigned` (which writes it to disk)
// BEFORE broadcast, so a crash can never turn into a second claim, buy or burn.
//
// A strike is three transactions from one wallet, the one that receives the coin's creator fees:
//   1. claim: the fees waiting on pump.fun move into the wallet as SOL.
//   2. buy:   a slice of that SOL is swapped for the coin through Jupiter.
//   3. burn:  exactly the coins that buy brought in are burned.
import {
  ComputeBudgetProgram, Connection, Keypair, PublicKey, TransactionMessage, VersionedTransaction, type TransactionInstruction,
} from '@solana/web3.js';
import { AccountLayout, createBurnCheckedInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import {
  OnlinePumpSdk, PUMP_SDK, bondingCurvePda, canonicalPumpPoolPda, feeSharingConfigPda, isLegacyQuoteMint,
} from '@pump-fun/pump-sdk';
import bs58 from 'bs58';
import { LAMPORTS, SOL_MINT, config } from './config.ts';

export type Outcome = 'confirmed' | 'failed' | 'expired' | 'pending';
export type OnSigned = (sig: string, lastValid: number) => void;

export interface Chain {
  /** True when strikes really claim, buy and burn. */
  readonly canSign: boolean;
  /** The wallet that receives the creator fees; null when none is set. */
  readonly wallet: string | null;
  /** Creator fees waiting on pump.fun for this wallet, in lamports. */
  unclaimed(): Promise<bigint>;
  /** The wallet's SOL, in lamports. */
  balance(): Promise<bigint>;
  supply(): Promise<{ amount: bigint; decimals: number }>;
  /** True when the wallet holds any of the coin right now, read from the chain. */
  holds(wallet: string): Promise<boolean>;
  /** Moves the waiting fees into the wallet. null: nothing worth claiming yet. */
  claim(onSigned: OnSigned): Promise<Outcome | null>;
  /** Lamports a confirmed claim left in the wallet, after its network fee. Throws until the RPC has indexed it. */
  claimed(sig: string): Promise<bigint>;
  /** Swaps this much SOL for the coin. */
  buy(lamports: bigint, onSigned: OnSigned): Promise<Outcome>;
  /** Coins a confirmed buy brought in. Throws until the RPC has indexed it. */
  bought(sig: string): Promise<bigint>;
  burn(amount: bigint, onSigned: OnSigned): Promise<Outcome>;
  resolve(sig: string, lastValid: number): Promise<Outcome>;
  /** Coins this much SOL would buy right now; null when there is no quote. */
  quote(lamports: bigint): Promise<bigint | null>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const keypair = (secret: string): Keypair =>
  Keypair.fromSecretKey(secret.startsWith('[') ? Uint8Array.from(JSON.parse(secret)) : bs58.decode(secret));
/** Network fees and the coin's token account when a buy opens it. A buy that costs more SOL than this on top is refused. */
const BUY_SOL_SLACK = BigInt(Math.round(0.01 * LAMPORTS));

/** Where the coin's creator fees wait, and whether this wallet can claim them. */
export interface FeePath {
  /** `sharing`: the coin has its own fee-sharing vault. `creator`: fees go to the creator's vault, shared by every coin that wallet created. */
  kind: 'sharing' | 'creator';
  /** This wallet's share of each claim, in basis points. 0: it gets none of this coin's fees. */
  shareBps: number;
  /** Why the wallet gets nothing, when it does not. */
  problem: string | null;
}

export interface ChainOpts {
  mint: string;
  /** The fee wallet; null to only read. */
  signer: Keypair | null;
  /** The fee wallet's address when there is no key (a dry run). */
  watch?: string | null;
  live?: boolean;
  conn?: Connection;
}

export class SolanaChain implements Chain {
  readonly conn: Connection;
  readonly coin: PublicKey;
  private readonly signer: Keypair | null;
  private readonly owner: PublicKey | null;
  private readonly live: boolean;
  private readonly pump: OnlinePumpSdk;
  private coinInfo: { program: PublicKey; decimals: number } | null = null;
  private supplyCache = { at: 0, v: 0n };

  constructor(o: ChainOpts) {
    this.conn = o.conn ?? new Connection(config.rpcUrl, 'confirmed');
    this.coin = new PublicKey(o.mint);
    this.signer = o.signer;
    this.owner = o.signer?.publicKey ?? (o.watch ? new PublicKey(o.watch) : null);
    this.live = o.live ?? config.live;
    this.pump = new OnlinePumpSdk(this.conn as never);
  }

  get canSign() { return this.signer !== null && this.live; }
  get wallet() { return this.owner?.toBase58() ?? null; }
  private me(): Keypair {
    if (!this.signer || !this.live) throw new Error('live mode is off');
    return this.signer;
  }
  private async coinMeta() {
    if (!this.coinInfo) {
      const acc = await this.conn.getParsedAccountInfo(this.coin);
      if (!acc.value) throw new Error('coin mint not found on-chain');
      const data = acc.value.data as { parsed?: { info?: { decimals?: number } } };
      const decimals = data.parsed?.info?.decimals;
      if (decimals === undefined) throw new Error('MINT is not a token mint');
      this.coinInfo = { program: acc.value.owner, decimals };
    }
    return this.coinInfo;
  }
  private async coinAta(owner: PublicKey) {
    const { program } = await this.coinMeta();
    return getAssociatedTokenAddressSync(this.coin, owner, true, program);
  }

  async balance() {
    return this.owner ? BigInt(await this.conn.getBalance(this.owner)) : 0n;
  }
  async holds(wallet: string): Promise<boolean> {
    const { value } = await this.conn.getTokenAccountsByOwner(new PublicKey(wallet), { mint: this.coin });
    return value.some((a) => AccountLayout.decode(a.account.data).amount > 0n);
  }
  async supply() {
    const { decimals } = await this.coinMeta();
    if (Date.now() - this.supplyCache.at > 30_000) this.supplyCache = { at: Date.now(), v: BigInt((await this.conn.getTokenSupply(this.coin)).value.amount) };
    return { amount: this.supplyCache.v, decimals };
  }

  // ------------------------------------------------------------------ creator fees
  /** What the chain says about this coin's fees: the curve, the pool it graduated to, and its sharing vault if it has one. */
  private async feeState() {
    const [sharingInfo, curveInfo, poolInfo] = await this.conn.getMultipleAccountsInfo([
      feeSharingConfigPda(this.coin), bondingCurvePda(this.coin), canonicalPumpPoolPda(this.coin),
    ]);
    const curve = curveInfo ? PUMP_SDK.decodeBondingCurveNullable(curveInfo) : null;
    if (!curve) throw new Error('MINT is not a pump.fun coin: it has no bonding curve');
    if (!isLegacyQuoteMint(curve.quoteMint) && curve.quoteMint.toBase58() !== SOL_MINT) throw new Error('this coin is not paired with SOL; only SOL-paired pump.fun coins are supported');
    return { sharing: sharingInfo ? PUMP_SDK.decodeSharingConfig(sharingInfo) : null, curve, pool: poolInfo ? readPool(poolInfo.data) : null };
  }
  async feePath(): Promise<FeePath> {
    const { sharing, curve, pool } = await this.feeState();
    const me = this.owner;
    if (sharing) {
      const mine = me ? sharing.shareholders.find((s) => s.address.equals(me)) : undefined;
      return { kind: 'sharing', shareBps: mine?.shareBps ?? 0, problem: mine ? null : 'this wallet is not one of the coin\'s fee shareholders on pump.fun' };
    }
    const creator = pool && !pool.coinCreator.equals(PublicKey.default) ? pool.coinCreator : curve.creator;
    const ok = !!me && creator.equals(me);
    return { kind: 'creator', shareBps: ok ? 10_000 : 0, problem: ok ? null : `this wallet is not the coin's creator (${creator.toBase58()})` };
  }

  async unclaimed(): Promise<bigint> {
    const me = this.owner;
    if (!me) return 0n;
    const { sharing, curve, pool } = await this.feeState();
    if (sharing) {
      const mine = sharing.shareholders.find((s) => s.address.equals(me));
      if (!mine) return 0n;
      const due = await this.pump.getMinimumDistributableFee(this.coin, me, { payer: me });
      return (BigInt(due.distributableFees.toString()) * BigInt(mine.shareBps)) / 10_000n;
    }
    const creator = pool && !pool.coinCreator.equals(PublicKey.default) ? pool.coinCreator : curve.creator;
    if (!creator.equals(me)) return 0n;
    // The creator's vault on both programs, plus what recent trades left on the curve and in the pool.
    const vault = BigInt((await this.pump.getCreatorVaultBalanceBothPrograms(me)).toString());
    return vault + BigInt(curve.creatorFee.toString()) + (pool?.creatorFees ?? 0n);
  }

  /** The instructions that move this coin's waiting fees into the wallet, and how much they should bring. */
  private async claimIxs(me: PublicKey): Promise<{ ixs: TransactionInstruction[]; expect: bigint } | null> {
    const { sharing, curve, pool } = await this.feeState();
    if (sharing) {
      const mine = sharing.shareholders.find((s) => s.address.equals(me));
      if (!mine) return null;
      const due = await this.pump.getMinimumDistributableFee(this.coin, me, { payer: me });
      const expect = (BigInt(due.distributableFees.toString()) * BigInt(mine.shareBps)) / 10_000n;
      if (!due.canDistribute) return null;
      const { instructions } = await this.pump.buildDistributeCreatorFeesInstructions(this.coin, { payer: me });
      return { ixs: instructions, expect };
    }
    const creator = pool && !pool.coinCreator.equals(PublicKey.default) ? pool.coinCreator : curve.creator;
    if (!creator.equals(me)) return null;
    const expect = await this.unclaimed();
    const quoteMint = new PublicKey(SOL_MINT);
    const ixs: TransactionInstruction[] = [];
    // Fees the latest trades left on the curve or in the pool reach the vault through a sweep, which goes first.
    if (!curve.creatorFee.isZero()) ixs.push(await PUMP_SDK.sweepCreatorFeeInstruction({ payer: me, mint: this.coin, creator: curve.creator, quoteMint }));
    if (pool && pool.creatorFees > 0n) ixs.push(await PUMP_SDK.sweepPoolCreatorFeeInstruction({ payer: me, mint: this.coin, coinCreator: pool.coinCreator, quoteMint }));
    ixs.push(...(await this.pump.collectCoinCreatorFeeInstructions(me, me)));
    return { ixs, expect };
  }

  /**
   * Simulates the claim, then sends it. The simulation must show most of the waiting fees arriving in the wallet
   * as plain SOL: a claim that would leave them wrapped, or send them anywhere else, is refused before it is signed.
   */
  async claim(onSigned: OnSigned): Promise<Outcome | null> {
    const me = this.me().publicKey;
    const plan = await this.claimIxs(me);
    if (!plan || plan.expect < BigInt(Math.round(config.minClaimSol * LAMPORTS))) return null;
    const { tx, lastValid } = await this.build(plan.ixs, 400_000);
    await this.assertClaim(tx, me, plan.expect);
    return this.send(tx, lastValid, onSigned);
  }
  private async assertClaim(tx: VersionedTransaction, me: PublicKey, expect: bigint) {
    const before = BigInt(await this.conn.getBalance(me));
    const sim = await this.conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: 'base64', addresses: [me.toBase58()] } });
    if (sim.value.err) throw new Error(`claim would fail: ${JSON.stringify(sim.value.err)}`);
    const gained = BigInt(sim.value.accounts?.[0]?.lamports ?? 0) - before;
    if (gained < (expect * 9n) / 10n - 10_000_000n) throw new Error(`claim would bring ${Number(gained) / LAMPORTS} SOL into the wallet, not the ${Number(expect) / LAMPORTS} SOL waiting`);
    return gained;
  }
  /** For the doctor: builds the claim and simulates it without a key. Nothing is signed or sent. */
  async simulateClaim(): Promise<{ expect: bigint; gained: bigint } | null> {
    const me = this.owner;
    if (!me) throw new Error('no wallet set');
    const plan = await this.claimIxs(me);
    if (!plan || plan.expect === 0n) return null;
    const { tx } = await this.build(plan.ixs, 400_000, me);
    return { expect: plan.expect, gained: await this.assertClaim(tx, me, plan.expect) };
  }
  async claimed(sig: string) {
    const d = (await this.deltas(sig)).lamports;
    return d > 0n ? d : 0n;
  }

  // ------------------------------------------------------------------ sending
  private async build(ixs: TransactionInstruction[], units: number, payer = this.me().publicKey) {
    const { blockhash, lastValidBlockHeight } = await this.conn.getLatestBlockhash('confirmed');
    const msg = new TransactionMessage({
      payerKey: payer, recentBlockhash: blockhash,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: config.priorityMicroLamports }),
        ...ixs,
      ],
    }).compileToV0Message();
    return { tx: new VersionedTransaction(msg), lastValid: lastValidBlockHeight };
  }
  private async send(tx: VersionedTransaction, lastValid: number, onSigned: OnSigned): Promise<Outcome> {
    tx.sign([this.me()]);
    const sig = bs58.encode(tx.signatures[0]!);
    onSigned(sig, lastValid);
    const raw = tx.serialize();
    try {
      await this.conn.sendRawTransaction(raw, { maxRetries: 0, preflightCommitment: 'confirmed' });
    } catch (e) {
      // Preflight refused it, or the RPC dropped the call. Either way only the chain can say whether it landed,
      // so keep polling until the blockhash is provably dead.
      console.error('[chain] send:', e instanceof Error ? e.message : e);
    }
    const stop = Date.now() + 45_000;
    while (Date.now() < stop) {
      await sleep(2000);
      const out = await this.resolve(sig, lastValid);
      if (out !== 'pending') return out;
      await this.conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {});
    }
    return 'pending';
  }
  async resolve(sig: string, lastValid: number): Promise<Outcome> {
    // Height first: if it is already past the limit and the signature is still unknown, it can never land.
    const height = await this.conn.getBlockHeight('finalized');
    const st = (await this.conn.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
    // Only a confirmed verdict counts. A 'processed' error on a minority fork could still land elsewhere.
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return st.err ? 'failed' : 'confirmed';
    return !st && height > lastValid ? 'expired' : 'pending';
  }
  /** This wallet's SOL and coin change in one confirmed transaction. Throws until the RPC has indexed it. */
  private async deltas(sig: string): Promise<{ lamports: bigint; tokens: bigint }> {
    const tx = await this.conn.getParsedTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: 'confirmed' });
    if (!tx?.meta) throw new Error('transaction not indexed yet');
    const owner = this.owner!.toBase58();
    const mint = this.coin.toBase58();
    const i = tx.transaction.message.accountKeys.findIndex((k) => k.pubkey.toBase58() === owner);
    const lamports = i < 0 ? 0n : BigInt(tx.meta.postBalances[i] ?? 0) - BigInt(tx.meta.preBalances[i] ?? 0);
    const sum = (l: typeof tx.meta.preTokenBalances) => (l ?? []).filter((b) => b.mint === mint && b.owner === owner).reduce((n, b) => n + BigInt(b.uiTokenAmount.amount), 0n);
    return { lamports, tokens: sum(tx.meta.postTokenBalances) - sum(tx.meta.preTokenBalances) };
  }

  // ------------------------------------------------------------------ buy back and burn
  private jupiterHeaders(): Record<string, string> {
    return { 'content-type': 'application/json', ...(config.jupiterKey ? { 'x-api-key': config.jupiterKey } : {}) };
  }
  private async jupiterQuote(lamports: bigint) {
    const q = new URLSearchParams({ inputMint: SOL_MINT, outputMint: this.coin.toBase58(), amount: lamports.toString(), slippageBps: String(config.slippageBps) });
    return json(await fetch(`${config.jupiterBase}/quote?${q}`, { headers: this.jupiterHeaders(), signal: AbortSignal.timeout(10_000) }));
  }
  /** A Jupiter swap of SOL for the coin, for this wallet, unsigned. */
  private async jupiterSwap(lamports: bigint, user: PublicKey) {
    const quote = await this.jupiterQuote(lamports);
    const swap = await json(await fetch(`${config.jupiterBase}/swap`, {
      method: 'POST', headers: this.jupiterHeaders(), signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ quoteResponse: quote, userPublicKey: user.toBase58(), dynamicComputeUnitLimit: true, wrapAndUnwrapSol: true }),
    }));
    return { tx: VersionedTransaction.deserialize(Buffer.from(swap.swapTransaction, 'base64')), lastValid: Number(swap.lastValidBlockHeight), minOut: BigInt(quote.otherAmountThreshold) };
  }
  async quote(lamports: bigint): Promise<bigint | null> {
    try {
      return BigInt((await this.jupiterQuote(lamports)).outAmount);
    } catch {
      return null;
    }
  }

  /**
   * The swap is built by a third party, so prove what it does to the wallet before signing it: only this wallet
   * signs, the coin's token account stays its own with no delegate, it spends no more SOL than allowed and
   * returns at least the quoted coins.
   */
  private async assertSwap(tx: VersionedTransaction, me: PublicKey, o: { out: PublicKey; minOut: bigint; maxSol: bigint }) {
    if (!tx.message.staticAccountKeys[0]?.equals(me) || tx.message.header.numRequiredSignatures !== 1) throw new Error('swap: unexpected signers');
    const watch = [o.out, me];
    const before = await this.conn.getMultipleAccountsInfo(watch);
    const sim = await this.conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: 'base64', addresses: watch.map((k) => k.toBase58()) } });
    if (sim.value.err) throw new Error(`swap would fail: ${JSON.stringify(sim.value.err)}`);
    const after = sim.value.accounts ?? [];
    const got = decode(after[0]?.data);
    if (!got || !got.owner.equals(me) || got.delegateOption !== 0 || got.closeAuthorityOption !== 0) throw new Error('swap: token account authority would change');
    const had = before[0] && before[0].data.length >= AccountLayout.span ? AccountLayout.decode(before[0].data.subarray(0, AccountLayout.span)).amount : 0n;
    const gained = got.amount - had;
    if (gained < o.minOut) throw new Error('swap: returns less than quoted');
    const solSpent = BigInt(before[1]?.lamports ?? 0) - BigInt(after[1]?.lamports ?? 0);
    if (solSpent > o.maxSol) throw new Error('swap: spends too much SOL');
    return { gained, solSpent };
  }

  async buy(lamports: bigint, onSigned: OnSigned): Promise<Outcome> {
    const me = this.me().publicKey;
    const { tx, lastValid, minOut } = await this.jupiterSwap(lamports, me);
    await this.assertSwap(tx, me, { out: await this.coinAta(me), minOut, maxSol: lamports + BUY_SOL_SLACK });
    return this.send(tx, lastValid, onSigned);
  }
  /** For the doctor: builds a buy and simulates it without a key. Nothing is signed or sent. */
  async simulateBuy(lamports: bigint): Promise<{ gained: bigint; solSpent: bigint }> {
    const me = this.owner;
    if (!me) throw new Error('no wallet set');
    const { tx, minOut } = await this.jupiterSwap(lamports, me);
    return this.assertSwap(tx, me, { out: await this.coinAta(me), minOut, maxSol: lamports + BUY_SOL_SLACK });
  }
  async bought(sig: string) {
    const t = (await this.deltas(sig)).tokens;
    return t > 0n ? t : 0n;
  }
  /** Burns coins from the wallet. Only ever called with what a buy just brought in, so a bag the wallet already held is never touched. */
  async burn(amount: bigint, onSigned: OnSigned) {
    const me = this.me().publicKey;
    const { program, decimals } = await this.coinMeta();
    const { tx, lastValid } = await this.build([createBurnCheckedInstruction(await this.coinAta(me), this.coin, me, amount, decimals, [], program)], 60_000);
    return this.send(tx, lastValid, onSigned);
  }
}

/** The fields of a pump-amm pool this needs: who its creator fees belong to, and those its trades have left in it. */
function readPool(data: Buffer): { coinCreator: PublicKey; creatorFees: bigint } | null {
  if (data.length < 211) return null;
  return {
    coinCreator: data.length >= 243 ? new PublicKey(data.subarray(211, 243)) : PublicKey.default,
    creatorFees: data.length >= 287 ? data.readBigUInt64LE(279) : 0n,
  };
}
function decode(data: unknown) {
  const b64 = Array.isArray(data) ? (data[0] as string) : null;
  const buf = b64 ? Buffer.from(b64, 'base64') : null;
  return buf && buf.length >= AccountLayout.span ? AccountLayout.decode(buf.subarray(0, AccountLayout.span)) : null;
}
/* eslint-disable @typescript-eslint/no-explicit-any */
async function json(res: Response): Promise<any> {
  const body = (await res.json().catch(() => null)) as any;
  if (!res.ok) throw new Error(`Jupiter ${res.status}: ${body?.error ?? body?.message ?? 'no route'}`);
  return body;
}
