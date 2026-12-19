import { afterEach, describe, expect, it, vi } from 'vitest';
import { Account, Contract, Keypair, nativeToScVal, rpc, xdr } from '@stellar/stellar-sdk';

const mocks = vi.hoisted(() => ({
  serverCtor: vi.fn(),
  fromSecret: vi.fn(),
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();

  class MockServer {
    constructor(...args: unknown[]) {
      mocks.serverCtor(...args);
    }
  }

  const MockKeypair = new Proxy(actual.Keypair, {
    get(target, prop, receiver) {
      if (prop === 'fromSecret') {
        return (secret: string) => {
          mocks.fromSecret(secret);
          return target.fromSecret(secret);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  return {
    ...actual,
    rpc: { ...actual.rpc, Server: MockServer },
    Keypair: MockKeypair,
  };
});

const {
  createRelayContext,
  createRelayContextForRun,
  queryCycleInfo,
  relayCycleRoot,
  resolveRpcUrl,
} = await import('../src/relay.js');
const { defaultRpcUrl, networkPassphrase } = await import('../src/registry.js');

const VAULT_CONTRACT = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';

afterEach(() => {
  mocks.serverCtor.mockClear();
  mocks.fromSecret.mockClear();
});

describe('relay dry-run context (unit)', () => {
  it('never constructs a Soroban server or keypair during dry_run', () => {
    const context = createRelayContextForRun({
      dryRun: true,
      rpcUrlInput: 'https://override.example',
      network: 'mainnet',
      vaultContract: VAULT_CONTRACT,
      oracleSecret: 'S_NOT_USED_IN_DRY_RUN',
    });

    expect(context).toBeUndefined();
    expect(mocks.serverCtor).not.toHaveBeenCalled();
    expect(mocks.fromSecret).not.toHaveBeenCalled();
  });
});

describe('relay RPC URL resolution (unit)', () => {
  it('lets an explicit rpc_url input override the network default', () => {
    const override = 'https://rpc.example.invalid/override';
    const keypair = Keypair.random();

    expect(resolveRpcUrl(override, 'testnet')).toBe(override);
    expect(resolveRpcUrl(override, 'mainnet')).toBe(override);

    const context = createRelayContext({
      rpcUrlInput: override,
      network: 'mainnet',
      vaultContract: VAULT_CONTRACT,
      oracleSecret: keypair.secret(),
    });

    expect(context.rpcUrl).toBe(override);
    expect(mocks.serverCtor).toHaveBeenCalledWith(override);
  });

  it('uses the registry network default when rpc_url is absent', () => {
    for (const network of ['testnet', 'mainnet'] as const) {
      expect(resolveRpcUrl('', network)).toBe(defaultRpcUrl(network));
    }
    expect(resolveRpcUrl('', 'testnet')).toBe('https://soroban-testnet.stellar.org');
    expect(resolveRpcUrl('', 'mainnet')).toBe('https://soroban-rpc.mainnet.stellar.gateway.fm');
  });
});

describe('relay poll status handling (unit)', () => {
  const root = Buffer.alloc(32, 0xab);
  const totalAmount = 5000n;
  const hash = 'a'.repeat(64);

  /** Minimal CycleInfo map, as soroban-sdk returns it from get_cycle_info. */
  function cycleInfoMap(overrides: { root?: Buffer; total?: bigint } = {}): xdr.ScVal {
    return xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('root'),
        val: xdr.ScVal.scvBytes(overrides.root ?? root),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('total_amount'),
        val: nativeToScVal(overrides.total ?? totalAmount, { type: 'i128' }),
      }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('posted_at'), val: xdr.ScVal.scvU64(1757520000n) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('claims_started'), val: xdr.ScVal.scvBool(false) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('replaced'), val: xdr.ScVal.scvBool(false) }),
    ]);
  }

  function relayServer(opts: {
    pollStatus: rpc.Api.GetTransactionStatus;
    readback?: xdr.ScVal;
  }): { server: rpc.Server; simulateCalls: () => number } {
    let simulateCalls = 0;
    const server = {
      getAccount: async (pubkey: string) => new Account(pubkey, '1'),
      prepareTransaction: async (tx: unknown) => tx,
      sendTransaction: async () => ({ status: 'PENDING', hash }),
      pollTransaction: async () => ({ status: opts.pollStatus, ledger: 42 }),
      simulateTransaction: async () => {
        simulateCalls += 1;
        return { result: { retval: opts.readback ?? cycleInfoMap() } };
      },
    } as unknown as rpc.Server;
    return { server, simulateCalls: () => simulateCalls };
  }

  async function runRelay(opts: {
    pollStatus: rpc.Api.GetTransactionStatus;
    readback?: xdr.ScVal;
  }) {
    const keypair = Keypair.random();
    const stub = relayServer(opts);
    const promise = relayCycleRoot({
      server: stub.server,
      vault: new Contract(VAULT_CONTRACT),
      keypair,
      expectedOracleAccount: keypair.publicKey(),
      networkPassphrase: networkPassphrase('testnet'),
      cycleId: 1,
      root,
      totalAmount,
    });
    return { promise, simulateCalls: stub.simulateCalls };
  }

  it('does not report FAILED poll results as relayed', async () => {
    const { promise, simulateCalls } = await runRelay({
      pollStatus: rpc.Api.GetTransactionStatus.FAILED,
    });
    await expect(promise).rejects.toThrow(/did not land: status=FAILED/);
    expect(simulateCalls()).toBe(0);
  });

  it('does not report NOT_FOUND poll results as relayed', async () => {
    const { promise, simulateCalls } = await runRelay({
      pollStatus: rpc.Api.GetTransactionStatus.NOT_FOUND,
    });
    await expect(promise).rejects.toThrow(/did not land: status=NOT_FOUND/);
    expect(simulateCalls()).toBe(0);
  });

  it('does not report SUCCESS without a matching readback as relayed', async () => {
    const { promise } = await runRelay({
      pollStatus: rpc.Api.GetTransactionStatus.SUCCESS,
      readback: cycleInfoMap({ root: Buffer.alloc(32, 0x11) }),
    });
    await expect(promise).rejects.toThrow(/on-chain root mismatch/);
  });

  it('reports SUCCESS only when the readback matches the submitted root and total', async () => {
    const { promise } = await runRelay({
      pollStatus: rpc.Api.GetTransactionStatus.SUCCESS,
      readback: cycleInfoMap(),
    });
    await expect(promise).resolves.toEqual({
      hash,
      status: rpc.Api.GetTransactionStatus.SUCCESS,
      ledger: 42,
    });
  });
});

describe('relay simulation error handling (unit)', () => {
  function cycleInfoMap(): xdr.ScVal {
    return xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('root'),
        val: xdr.ScVal.scvBytes(Buffer.alloc(32, 7)),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('total_amount'),
        val: nativeToScVal(5000n, { type: 'i128' }),
      }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('posted_at'), val: xdr.ScVal.scvU64(1757520000n) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('claims_started'), val: xdr.ScVal.scvBool(false) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('replaced'), val: xdr.ScVal.scvBool(false) }),
    ]);
  }

  function simulationServer(simulation: unknown): rpc.Server {
    return {
      getAccount: async (pubkey: string) => new Account(pubkey, '1'),
      simulateTransaction: async () => simulation,
    } as unknown as rpc.Server;
  }

  const args = (server: rpc.Server) =>
    [
      server,
      new Contract(VAULT_CONTRACT),
      Keypair.random().publicKey(),
      networkPassphrase('testnet'),
      1,
    ] as const;

  it('throws instead of returning null when simulation returns an error object', async () => {
    const server = simulationServer({ error: 'HostError: contract trap' });
    const query = queryCycleInfo(...args(server));

    await expect(query).rejects.toThrow(/get_cycle_info simulation failed: HostError: contract trap/);
    let resolvedToNull = false;
    try {
      const result = await query;
      resolvedToNull = result === null;
    } catch {
      // Expected: the simulation error was thrown.
    }
    expect(resolvedToNull).toBe(false);
  });

  it('does not throw for a clean simulation response', async () => {
    const server = simulationServer({ result: { retval: cycleInfoMap() } });
    const info = await queryCycleInfo(...args(server));
    expect(info).not.toBeNull();
    expect(info?.totalAmount).toBe(5000n);
  });
});
