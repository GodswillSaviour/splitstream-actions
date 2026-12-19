import { afterEach, describe, expect, it, vi } from 'vitest';
import process from 'node:process';
import {
  Account,
  BASE_FEE,
  Contract,
  FeeBumpTransaction,
  Keypair,
  nativeToScVal,
  rpc,
  scValToBigInt,
  SorobanDataBuilder,
  TimeoutInfinite,
  Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import {
  formatSimulationFootprint,
  ledgerCloseTime,
  parseCycleInfo,
  queryCycleInfo,
  relayCycleRoot,
  verifyPostedCycle,
} from '../src/relay.js';
import { networkPassphrase } from '../src/registry.js';

/**
 * Testnet-only integration tests. Skipped unless every gate is satisfied:
 *
 *   RUN_RELAY_INTEGRATION=1        run the read-only suite
 *   SOROBAN_RPC_URL=...            e.g. https://soroban-testnet.stellar.org
 *   SPLITSTREAM_VAULT_CONTRACT=... deployed splitstream-core contract (C...)
 *   ORACLE_SECRET_KEY=...          funded relay keypair secret (S...)
 *
 * The submit test additionally requires RUN_RELAY_SUBMIT=1 because it is
 * state-changing on testnet (posts a real cycle root). Run it against a throwaway
 * vault/contract, never a shared one.
 */

const rpcUrl = process.env.SOROBAN_RPC_URL ?? '';
const vaultContract = process.env.SPLITSTREAM_VAULT_CONTRACT ?? '';
const oracleSecret = process.env.ORACLE_SECRET_KEY ?? '';

const runReadOnly =
  process.env.RUN_RELAY_INTEGRATION === '1' &&
  rpcUrl !== '' &&
  vaultContract !== '' &&
  oracleSecret !== '';
const runSubmit = runReadOnly && process.env.RUN_RELAY_SUBMIT === '1';

describe('relayCycleRoot oracle self-verification (unit)', () => {
  it('fails loudly before any RPC call when the secret does not match the registry oracleAccount', async () => {
    const keypair = Keypair.random();
    const otherKeypair = Keypair.random();
    // A trap server: if the identity check does not run first, getAccount
    // would be hit and throw — the mismatch must be caught before any RPC.
    const trapServer = {
      getAccount: async () => {
        throw new Error('RPC should never be reached: oracle identity mismatch must fail first');
      },
    } as unknown as rpc.Server;
    await expect(
      relayCycleRoot({
        server: trapServer,
        vault: new Contract('CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM'),
        keypair,
        expectedOracleAccount: otherKeypair.publicKey(),
        networkPassphrase: networkPassphrase('testnet'),
        cycleId: 1,
        root: Buffer.alloc(32, 0xab),
        totalAmount: 1n,
      }),
    ).rejects.toThrow(/oracle identity mismatch/);
  });

  it('accepts a matching secret and proceeds to the RPC layer', async () => {
    const keypair = Keypair.random();
    let rpcCalled = false;
    const stubServer = {
      getAccount: async () => {
        rpcCalled = true;
        throw new Error('getAccount reached (expected — identity matched)');
      },
    } as unknown as rpc.Server;
    await expect(
      relayCycleRoot({
        server: stubServer,
        vault: new Contract('CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM'),
        keypair,
        expectedOracleAccount: keypair.publicKey(),
        networkPassphrase: networkPassphrase('testnet'),
        cycleId: 1,
        root: Buffer.alloc(32, 0xab),
        totalAmount: 1n,
      }),
    ).rejects.toThrow(/getAccount reached/);
    expect(rpcCalled).toBe(true);
  });

  it('encodes total_amount as ScVal i128 (never u64 or JS number) in post_cycle_root (#126)', async () => {
    const keypair = Keypair.random();
    // Value exceeding Number.MAX_SAFE_INTEGER to also guard against JS number truncation.
    const totalAmount = 10_000_000_000_000_000_123n;
    const cycleId = 7;
    const root = Buffer.alloc(32, 0xcd);
    let capturedTx: Transaction | undefined;

    const stubServer = {
      getAccount: async (pubkey: string) => new Account(pubkey, '100'),
      prepareTransaction: async (tx: Transaction) => {
        capturedTx = tx;
        throw new Error('stop after prepareTransaction capture');
      },
    } as unknown as rpc.Server;

    await expect(
      relayCycleRoot({
        server: stubServer,
        vault: new Contract('CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM'),
        keypair,
        expectedOracleAccount: keypair.publicKey(),
        networkPassphrase: networkPassphrase('testnet'),
        cycleId,
        root,
        totalAmount,
      }),
    ).rejects.toThrow(/stop after prepareTransaction capture/);

    expect(capturedTx).toBeDefined();
    const envelope = capturedTx!.toEnvelope();
    expect(envelope.type).toBe('envelopeTypeTx');
    if (envelope.type !== 'envelopeTypeTx') throw new Error('expected envelopeTypeTx');
    const txBody = envelope.v1.tx.operations[0]!.body;
    expect(txBody.type).toBe('invokeHostFunction');
    if (txBody.type !== 'invokeHostFunction') throw new Error('expected invokeHostFunction');
    const hostFn = txBody.invokeHostFunctionOp.hostFunction;
    expect(hostFn.type).toBe('hostFunctionTypeInvokeContract');
    if (hostFn.type !== 'hostFunctionTypeInvokeContract') {
      throw new Error('expected hostFunctionTypeInvokeContract');
    }

    const args = hostFn.invokeContract.args;
    expect(args).toHaveLength(3);
    // arg 0: cycle_id as u64
    expect(args[0]!.type).toBe('scvU64');
    // arg 1: root as 32-byte Bytes
    expect(args[1]!.type).toBe('scvBytes');
    // arg 2: total_amount strictly encoded as i128
    expect(args[2]!.type).toBe('scvI128');
    expect(scValToBigInt(args[2]!)).toBe(totalAmount);
  });
});

describe('relayCycleRoot fee-bump signing (unit)', () => {
  const root = Buffer.alloc(32, 7);
  const totalAmount = 5000000000n;
  const vault = new Contract('CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM');

  /** Minimal CycleInfo map matching (root, totalAmount) for the post-submit readback. */
  function matchingCycleInfo(): xdr.ScVal {
    return xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('root'), val: xdr.ScVal.scvBytes(root) }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('total_amount'),
        val: nativeToScVal(totalAmount, { type: 'i128' }),
      }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('posted_at'), val: xdr.ScVal.scvU64(1757520000n) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('claims_started'), val: xdr.ScVal.scvBool(false) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('replaced'), val: xdr.ScVal.scvBool(false) }),
    ]);
  }

  /**
   * Stub RPC carrying relayCycleRoot end-to-end: account load, simulation
   * (the prepareTransaction passthrough), submit, confirm, and the readback
   * verifyPostedCycle performs. Captures whatever was submitted.
   */
  function stubServer(captured: { submitted?: Transaction | FeeBumpTransaction }): rpc.Server {
    return {
      getAccount: async (pubkey: string) => new Account(pubkey, '1'),
      prepareTransaction: async (tx: Transaction) => tx,
      sendTransaction: async (tx: Transaction | FeeBumpTransaction) => {
        captured.submitted = tx;
        return { hash: 'ab'.repeat(32), status: 'PENDING' };
      },
      pollTransaction: async () => ({
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        ledger: 1234,
      }),
      simulateTransaction: async () => ({ result: { retval: matchingCycleInfo() } }),
    } as unknown as rpc.Server;
  }

  it('wraps the prepared transaction in a fee bump signed by a distinct keypair', async () => {
    const oracle = Keypair.random();
    const feeBumpKeypair = Keypair.random();
    const captured: { submitted?: Transaction | FeeBumpTransaction } = {};

    const result = await relayCycleRoot({
      server: stubServer(captured),
      vault,
      keypair: oracle,
      expectedOracleAccount: oracle.publicKey(),
      networkPassphrase: networkPassphrase('testnet'),
      cycleId: 4,
      root,
      totalAmount,
      feeBumpKeypair,
    });

    expect(result).toEqual({ hash: 'ab'.repeat(32), status: 'SUCCESS', ledger: 1234 });
    const submitted = captured.submitted;
    expect(submitted).toBeInstanceOf(FeeBumpTransaction);
    const feeBumpTx = submitted as FeeBumpTransaction;

    // Two distinct identities: the oracle authors the inner transaction,
    // the fee-bump keypair only pays the fee on the outer envelope.
    expect(feeBumpKeypair.publicKey()).not.toBe(oracle.publicKey());
    expect(feeBumpTx.innerTransaction.source).toBe(oracle.publicKey());
    expect(feeBumpTx.feeSource).toBe(feeBumpKeypair.publicKey());

    // The inner envelope carries exactly the oracle's signature.
    expect(feeBumpTx.innerTransaction.signatures).toHaveLength(1);
    const innerSig = feeBumpTx.innerTransaction.signatures[0]!;
    expect(
      oracle.verify(feeBumpTx.innerTransaction.hash(), innerSig.signature.value),
    ).toBe(true);
    expect(
      feeBumpKeypair.verify(feeBumpTx.innerTransaction.hash(), innerSig.signature.value),
    ).toBe(false);
    expect(Buffer.compare(Buffer.from(innerSig.hint.value), Buffer.from(oracle.signatureHint()))).toBe(0);

    // The outer envelope carries exactly the fee-bump keypair's signature.
    expect(feeBumpTx.signatures).toHaveLength(1);
    const outerSig = feeBumpTx.signatures[0]!;
    expect(feeBumpKeypair.verify(feeBumpTx.hash(), outerSig.signature.value)).toBe(true);
    expect(oracle.verify(feeBumpTx.hash(), outerSig.signature.value)).toBe(false);
    expect(Buffer.compare(Buffer.from(outerSig.hint.value), Buffer.from(feeBumpKeypair.signatureHint()))).toBe(0);
  });

  it('submits the plain signed transaction when no fee-bump keypair is configured', async () => {
    const oracle = Keypair.random();
    const captured: { submitted?: Transaction | FeeBumpTransaction } = {};

    await relayCycleRoot({
      server: stubServer(captured),
      vault,
      keypair: oracle,
      expectedOracleAccount: oracle.publicKey(),
      networkPassphrase: networkPassphrase('testnet'),
      cycleId: 4,
      root,
      totalAmount,
    });

    const submitted = captured.submitted;
    expect(submitted).toBeInstanceOf(Transaction);
    expect(submitted).not.toBeInstanceOf(FeeBumpTransaction);
    expect((submitted as Transaction).signatures).toHaveLength(1);
  });
});

describe.skipIf(!runReadOnly)('relay integration (testnet, read-only)', () => {
  // Construction happens inside the tests: describe.skipIf still evaluates the
  // callback body, so building the client here would throw when gated off.

  it('queries cycle info for an explicit cycle id without error', async () => {
    const server = new rpc.Server(rpcUrl);
    const vault = new Contract(vaultContract);
    const keypair = Keypair.fromSecret(oracleSecret);
    // The contract cannot enumerate cycles: the caller supplies the id. Cycle 0
    // exists on a vault that has run once; a never-posted cycle returns None
    // (ScVal void). Either is a well-formed reply.
    const cycle = await queryCycleInfo(
      server,
      vault,
      keypair.publicKey(),
      networkPassphrase('testnet'),
      0,
    );
    if (cycle !== null) {
      expect(cycle.root).toHaveLength(32);
      expect(cycle.postedAt).toBeGreaterThan(0);
      expect(typeof cycle.totalAmount).toBe('bigint');
      expect(typeof cycle.claimsStarted).toBe('boolean');
      expect(typeof cycle.replaced).toBe('boolean');
    }
  });

  it('resolves a ledger close time to ISO 8601', async () => {
    const server = new rpc.Server(rpcUrl);
    const latest = await server.getLatestLedger();
    const iso = await ledgerCloseTime(server, latest.sequence);
    expect(Number.isNaN(Date.parse(iso))).toBe(false);
    expect(new Date(iso).getUTCFullYear()).toBeGreaterThan(2020);
  });
});

describe.skipIf(!runSubmit)('relay submit (testnet, state-changing)', () => {
  it('posts a cycle root and confirms it landed', async () => {
    const server = new rpc.Server(rpcUrl);
    const vault = new Contract(vaultContract);
    const keypair = Keypair.fromSecret(oracleSecret);
    const result = await relayCycleRoot({
      server,
      vault,
      keypair,
      expectedOracleAccount: keypair.publicKey(),
      networkPassphrase: networkPassphrase('testnet'),
      // Deliberately absurd cycle id so it can never collide with a real cycle.
      cycleId: 999_999,
      root: Buffer.alloc(32, 0xab),
      totalAmount: 1n,
    });
    expect(result.status).toBe('SUCCESS');
    expect(result.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.ledger).toBeGreaterThan(0);
  });
});

describe('ledgerCloseTime (unit)', () => {
  /** Stub RPC returning one ledger record. */
  function ledgerServer(ledger: { sequence: number; ledgerCloseTime: string | number }) {
    return {
      getLedgers: async () => ({ ledgers: [ledger], oldestLedger: 1 }),
    } as unknown as rpc.Server;
  }

  it('treats the RPC close time as unix seconds, not a date string', async () => {
    await expect(
      ledgerCloseTime(ledgerServer({ sequence: 42, ledgerCloseTime: '1757520000' }), 42),
    ).resolves.toBe('2025-09-10T16:00:00.000Z');
  });

  it('accepts a numeric close time', async () => {
    await expect(
      ledgerCloseTime(ledgerServer({ sequence: 42, ledgerCloseTime: 1757520000 }), 42),
    ).resolves.toBe('2025-09-10T16:00:00.000Z');
  });

  it('throws on a missing or unparseable close time', async () => {
    await expect(
      ledgerCloseTime(ledgerServer({ sequence: 42, ledgerCloseTime: 'not-a-time' }), 42),
    ).rejects.toThrow(/unusable ledger close time/);
  });

  it('throws when the RPC returns no ledger for that sequence', async () => {
    const empty = { getLedgers: async () => ({ ledgers: [], oldestLedger: 1 }) } as unknown as rpc.Server;
    await expect(ledgerCloseTime(empty, 42)).rejects.toThrow(/no ledger 42/);
  });
});

describe('verifyPostedCycle (unit)', () => {
  const root = Buffer.alloc(32, 7);
  const totalAmount = 5000000000n;
  const ctx = {
    vault: new Contract('CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM'),
    sourcePubkey: Keypair.random().publicKey(),
    networkPassphrase: networkPassphrase('testnet'),
    cycleId: 4,
    root,
    totalAmount,
  };

  /** Minimal CycleInfo map, as soroban-sdk returns it from get_cycle_info. */
  function cycleInfoMap(overrides: { root?: Buffer; total?: bigint; retval?: xdr.ScVal } = {}) {
    if (overrides.retval !== undefined) return overrides.retval;
    return xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('root'), val: xdr.ScVal.scvBytes(overrides.root ?? root) }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('total_amount'),
        val: nativeToScVal(overrides.total ?? totalAmount, { type: 'i128' }),
      }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('posted_at'), val: xdr.ScVal.scvU64(1757520000n) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('claims_started'), val: xdr.ScVal.scvBool(false) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('replaced'), val: xdr.ScVal.scvBool(false) }),
    ]);
  }

  /** Stub RPC: load the source account, then return the supplied retval. */
  function stubServer(retval: xdr.ScVal): rpc.Server {
    return {
      getAccount: async (pubkey: string) => new Account(pubkey, '1'),
      simulateTransaction: async () => ({ result: { retval } }),
    } as unknown as rpc.Server;
  }

  it('accepts a readback that matches the submitted root and total', async () => {
    const info = await verifyPostedCycle({ ...ctx, server: stubServer(cycleInfoMap()) });
    expect(info.root.equals(root)).toBe(true);
    expect(info.totalAmount).toBe(totalAmount);
    expect(info.postedAt).toBe(1757520000);
  });

  it('throws when the stored root differs from the submitted root', async () => {
    await expect(
      verifyPostedCycle({ ...ctx, server: stubServer(cycleInfoMap({ root: Buffer.alloc(32, 9) })) }),
    ).rejects.toThrow(/on-chain root mismatch/);
  });

  it('throws when the stored total differs from the submitted total', async () => {
    await expect(
      verifyPostedCycle({ ...ctx, server: stubServer(cycleInfoMap({ total: 1n })) }),
    ).rejects.toThrow(/on-chain total mismatch/);
  });

  it('throws when the cycle is missing on-chain', async () => {
    await expect(
      verifyPostedCycle({ ...ctx, server: stubServer(xdr.ScVal.scvVoid()) }),
    ).rejects.toThrow(/returned no cycle/);
  });
});

describe('parseCycleInfo (unit)', () => {
  /** Builds the ScVal map soroban-sdk emits for a #[contracttype] CycleInfo. */
  function cycleInfoMap(overrides: {
    root?: xdr.ScVal;
    totalAmount?: xdr.ScVal;
    postedAt?: xdr.ScVal;
    claimsStarted?: xdr.ScVal;
    replaced?: xdr.ScVal;
    extra?: Array<[string, xdr.ScVal]>;
    drop?: string[];
    nonSymbolKey?: boolean;
  } = {}): xdr.ScVal {
    const entry = (key: string, val: xdr.ScVal) =>
      new xdr.ScMapEntry({
        key: overrides.nonSymbolKey === true ? xdr.ScVal.scvU32(1) : xdr.ScVal.scvSymbol(key),
        val,
      });
    const fields: Array<[string, xdr.ScVal]> = [
      ['root', xdr.ScVal.scvBytes(Buffer.alloc(32, 7))],
      ['total_amount', nativeToScVal(5000000000n, { type: 'i128' })],
      ['posted_at', xdr.ScVal.scvU64(1757520000n)],
      ['claims_started', xdr.ScVal.scvBool(false)],
      ['replaced', xdr.ScVal.scvBool(true)],
      ...(overrides.extra ?? []),
    ];
    const byName = {
      root: overrides.root,
      total_amount: overrides.totalAmount,
      posted_at: overrides.postedAt,
      claims_started: overrides.claimsStarted,
      replaced: overrides.replaced,
    };
    const entries = fields
      .filter(([name]) => !(overrides.drop ?? []).includes(name))
      .map(([name, val]) => entry(name, (byName as Record<string, xdr.ScVal | undefined>)[name] ?? val));
    return xdr.ScVal.scvMap(entries);
  }

  it('parses the real 5-field CycleInfo map', () => {
    const info = parseCycleInfo(cycleInfoMap());
    expect(info).toEqual({
      root: Buffer.alloc(32, 7),
      totalAmount: 5000000000n,
      postedAt: 1757520000,
      claimsStarted: false,
      replaced: true,
    });
  });

  it('is order-independent (soroban-sdk emits keys sorted alphabetically)', () => {
    const info = parseCycleInfo(
      cycleInfoMap({ extra: [['zzz', xdr.ScVal.scvU32(9)]] }), // unsorted extra entry
    );
    expect(info?.postedAt).toBe(1757520000);
    expect(info?.replaced).toBe(true);
  });

  it('treats void / missing results as "no such cycle"', () => {
    expect(parseCycleInfo(xdr.ScVal.scvVoid())).toBeNull();
    expect(parseCycleInfo(undefined)).toBeNull();
    expect(parseCycleInfo(null)).toBeNull();
  });

  it('throws on a non-map reply rather than guessing', () => {
    expect(() => parseCycleInfo(xdr.ScVal.scvU32(1))).toThrow();
    expect(() => parseCycleInfo(xdr.ScVal.scvVec([]))).toThrow();
  });

  it('throws on an empty map', () => {
    expect(() => parseCycleInfo(xdr.ScVal.scvMap([]))).toThrow();
  });

  it('throws when a required field is missing', () => {
    expect(() => parseCycleInfo(cycleInfoMap({ drop: ['root'] }))).toThrow(/missing required fields/);
    expect(() => parseCycleInfo(cycleInfoMap({ drop: ['posted_at', 'replaced'] }))).toThrow(
      /missing required fields/,
    );
  });

  it('throws on a non-symbol map key', () => {
    expect(() => parseCycleInfo(cycleInfoMap({ nonSymbolKey: true }))).toThrow(/non-symbol key/);
  });

  it('throws on wrong field types', () => {
    expect(() =>
      parseCycleInfo(cycleInfoMap({ root: xdr.ScVal.scvU32(1) })),
    ).toThrow(/root must be a 32-byte Bytes/);
    expect(() =>
      parseCycleInfo(cycleInfoMap({ root: xdr.ScVal.scvBytes(Buffer.alloc(16)) })),
    ).toThrow(/32-byte/);
    expect(() =>
      parseCycleInfo(cycleInfoMap({ postedAt: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64(0n), lo: xdr.Uint64(0n) })) })),
    ).toThrow(/posted_at must be a u64/);
    expect(() =>
      parseCycleInfo(cycleInfoMap({ claimsStarted: xdr.ScVal.scvU64(1n) })),
    ).toThrow(/must be booleans/);
    expect(() =>
      parseCycleInfo(cycleInfoMap({ totalAmount: xdr.ScVal.scvU64(1n) })),
    ).toThrow(/total_amount must be an i128/);
  });
});

describe('relayCycleRoot hardening and timeout paths (unit)', () => {
  const vault = new Contract('CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM');
  const testnetPassphrase = networkPassphrase('testnet');
  const root = Buffer.alloc(32, 0xab);
  const totalAmount = 5_000_000_000n;
  const cycleId = 7;

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function buildPreparedTx(
    sourcePubkey: string,
    opts: {
      cpu?: number;
      readBytes?: number;
      writeBytes?: number;
      readOnlyCount?: number;
      readWriteCount?: number;
    } = {},
  ): Transaction {
    const baseTx = new TransactionBuilder(new Account(sourcePubkey, '1'), {
      fee: BASE_FEE,
      networkPassphrase: testnetPassphrase,
    })
      .addOperation(vault.call('post_cycle_root'))
      .setTimeout(TimeoutInfinite)
      .build();

    const dummyKey = (index: number) =>
      xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: vault.address().toScAddress(),
          key: xdr.ScVal.scvU32(index),
          durability: xdr.ContractDataDurability.persistent,
        }),
      );

    const readOnly = Array.from({ length: opts.readOnlyCount ?? 1 }, (_, i) => dummyKey(i));
    const readWrite = Array.from({ length: opts.readWriteCount ?? 2 }, (_, i) => dummyKey(i + 100));

    const sorobanData = new SorobanDataBuilder()
      .setResources(opts.cpu ?? 42_000, opts.readBytes ?? 512, opts.writeBytes ?? 256)
      .setFootprint(readOnly, readWrite);

    return rpc
      .assembleTransaction(baseTx, {
        id: '1',
        latestLedger: 100,
        events: [],
        _parsed: true,
        transactionData: sorobanData,
        minResourceFee: '100',
        result: { auth: [], retval: xdr.ScVal.scvVoid() },
      })
      .build();
  }

  function cycleInfoRetval(cycleRoot: Buffer = root, amount: bigint = totalAmount): xdr.ScVal {
    return xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('root'), val: xdr.ScVal.scvBytes(cycleRoot) }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('total_amount'),
        val: nativeToScVal(amount, { type: 'i128' }),
      }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('posted_at'), val: xdr.ScVal.scvU64(1757520000n) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('claims_started'), val: xdr.ScVal.scvBool(false) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('replaced'), val: xdr.ScVal.scvBool(false) }),
    ]);
  }

  function successfulRelayServer(preparedTx: Transaction, txHash = 'a'.repeat(64)): rpc.Server {
    return {
      getAccount: async (pubkey: string) => new Account(pubkey, '1'),
      prepareTransaction: async () => preparedTx,
      sendTransaction: async () => ({ status: 'PENDING', hash: txHash }),
      pollTransaction: async () => ({
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        ledger: 12345,
        txHash,
      }),
      simulateTransaction: async () => ({
        result: { retval: cycleInfoRetval() },
      }),
    } as unknown as rpc.Server;
  }

  it('logs the simulation CPU and read/write footprint size', async () => {
    const keypair = Keypair.random();
    const preparedTx = buildPreparedTx(keypair.publicKey(), {
      cpu: 42_000,
      readOnlyCount: 1,
      readWriteCount: 2,
      readBytes: 512,
      writeBytes: 256,
    });
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await relayCycleRoot({
      server: successfulRelayServer(preparedTx),
      vault,
      keypair,
      expectedOracleAccount: keypair.publicKey(),
      networkPassphrase: testnetPassphrase,
      cycleId,
      root,
      totalAmount,
    });

    const footprintLogs = stdoutSpy.mock.calls
      .map(([chunk]) => String(chunk))
      .filter((msg) => msg.includes('simulation footprint'));
    expect(footprintLogs).toHaveLength(1);
    expect(footprintLogs[0]).toContain('cpu=42000 instructions');
    expect(footprintLogs[0]).toContain('read_only=1 key(s)');
    expect(footprintLogs[0]).toContain('read_write=2 key(s)');
    expect(footprintLogs[0]).toContain('read_bytes=512');
    expect(footprintLogs[0]).toContain('write_bytes=256');
  });

  it('formatSimulationFootprint returns null for non-Soroban transactions', () => {
    const plainTx = new TransactionBuilder(new Account(Keypair.random().publicKey(), '1'), {
      fee: BASE_FEE,
      networkPassphrase: testnetPassphrase,
    })
      .addOperation(vault.call('post_cycle_root'))
      .setTimeout(TimeoutInfinite)
      .build();
    expect(formatSimulationFootprint(plainTx)).toBeNull();
  });

  it('asserts the built transaction source matches the oracle keypair before prepareTransaction', async () => {
    const keypair = Keypair.random();
    const otherKeypair = Keypair.random();
    const prepareSpy = vi.fn();
    const server = {
      getAccount: async () => new Account(otherKeypair.publicKey(), '1'),
      prepareTransaction: prepareSpy,
    } as unknown as rpc.Server;

    await expect(
      relayCycleRoot({
        server,
        vault,
        keypair,
        expectedOracleAccount: keypair.publicKey(),
        networkPassphrase: testnetPassphrase,
        cycleId,
        root,
        totalAmount,
      }),
    ).rejects.toThrow(/transaction source mismatch/);
    expect(prepareSpy).not.toHaveBeenCalled();
  });

  it('asserts the prepared transaction source matches the oracle keypair before signing', async () => {
    const keypair = Keypair.random();
    const otherKeypair = Keypair.random();
    const mismatchedPrepared = buildPreparedTx(otherKeypair.publicKey());
    const signSpy = vi.spyOn(mismatchedPrepared, 'sign');
    const sendSpy = vi.fn();
    const server = {
      getAccount: async (pubkey: string) => new Account(pubkey, '1'),
      prepareTransaction: async () => mismatchedPrepared,
      sendTransaction: sendSpy,
    } as unknown as rpc.Server;

    await expect(
      relayCycleRoot({
        server,
        vault,
        keypair,
        expectedOracleAccount: keypair.publicKey(),
        networkPassphrase: testnetPassphrase,
        cycleId,
        root,
        totalAmount,
      }),
    ).rejects.toThrow(/transaction source mismatch/);
    expect(signSpy).not.toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('calls verifyPostedCycle after every successful post and fails if readback disagrees', async () => {
    const keypair = Keypair.random();
    const preparedTx = buildPreparedTx(keypair.publicKey());
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    const verifySpy = vi.fn(verifyPostedCycle);
    const server = successfulRelayServer(preparedTx);

    const result = await relayCycleRoot({
      server,
      vault,
      keypair,
      expectedOracleAccount: keypair.publicKey(),
      networkPassphrase: testnetPassphrase,
      cycleId,
      root,
      totalAmount,
      verifyPostedCycle: verifySpy,
    });

    expect(result.status).toBe('SUCCESS');
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(verifySpy).toHaveBeenCalledWith({
      server,
      vault,
      sourcePubkey: keypair.publicKey(),
      networkPassphrase: testnetPassphrase,
      cycleId,
      root,
      totalAmount,
    });

    const mismatchServer = {
      ...successfulRelayServer(buildPreparedTx(keypair.publicKey())),
      simulateTransaction: async () => ({
        result: { retval: cycleInfoRetval(Buffer.alloc(32, 0x00)) },
      }),
    } as unknown as rpc.Server;

    const mismatchVerifySpy = vi.fn(verifyPostedCycle);
    await expect(
      relayCycleRoot({
        server: mismatchServer,
        vault,
        keypair,
        expectedOracleAccount: keypair.publicKey(),
        networkPassphrase: testnetPassphrase,
        cycleId,
        root,
        totalAmount,
        verifyPostedCycle: mismatchVerifySpy,
      }),
    ).rejects.toThrow(/on-chain root mismatch/);
    expect(mismatchVerifySpy).toHaveBeenCalledTimes(1);
  });

  it('fails loudly on poll timeout using fake timers without waiting for real time', async () => {
    vi.useFakeTimers();
    const keypair = Keypair.random();
    const preparedTx = buildPreparedTx(keypair.publicKey());
    const txHash = 'b'.repeat(64);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    const server = new rpc.Server('https://rpc.example.com');
    vi.spyOn(server, 'getAccount').mockResolvedValue(new Account(keypair.publicKey(), '1'));
    vi.spyOn(server, 'prepareTransaction').mockResolvedValue(preparedTx);
    vi.spyOn(server, 'sendTransaction').mockResolvedValue({
      status: 'PENDING',
      hash: txHash,
    } as unknown as rpc.Api.SendTransactionResponse);
    const getTxSpy = vi.spyOn(server, 'getTransaction').mockResolvedValue({
      status: rpc.Api.GetTransactionStatus.NOT_FOUND,
      txHash,
      latestLedger: 100,
      latestLedgerCloseTime: 1757520000,
      oldestLedger: 1,
      oldestLedgerCloseTime: 1757500000,
    });

    const assertion = expect(
      relayCycleRoot({
        server,
        vault,
        keypair,
        expectedOracleAccount: keypair.publicKey(),
        networkPassphrase: testnetPassphrase,
        cycleId,
        root,
        totalAmount,
      }),
    ).rejects.toThrow(/did not land: status=NOT_FOUND/);

    await vi.runAllTimersAsync();
    await assertion;
    expect(getTxSpy).toHaveBeenCalledTimes(90);
  });
});