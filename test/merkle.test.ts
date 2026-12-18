import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  addressScVal,
  buildMerkleRoot,
  leafHash,
  leafPayload,
  MerkleError,
  scvI128,
} from '../src/merkle.js';
import { Keypair, nativeToScVal } from '@stellar/stellar-sdk';

interface GoldenFixture {
  leaf: { stellar: string; amount: string; leafPayloadHex: string; leafHex: string };
  tree3: { leaves: Array<{ stellar: string; amount: string }>; rootHex: string };
  tree4: { leaves: Array<{ stellar: string; amount: string }>; rootHex: string };
}

const GOLDEN = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures', 'merkle.golden.json'), 'utf8'),
) as GoldenFixture;

describe('leaf hashing (cross-language golden)', () => {
  it('produces the exact pre-image bytes pinned in the golden fixture', () => {
    const payload = leafPayload(GOLDEN.leaf.stellar, BigInt(GOLDEN.leaf.amount));
    expect(payload.toString('hex')).toBe(GOLDEN.leaf.leafPayloadHex);
  });

  it('matches the golden leaf hash for the pinned (address, amount) pair', () => {
    const hash = leafHash(GOLDEN.leaf.stellar, BigInt(GOLDEN.leaf.amount));
    expect(hash.toString('hex')).toBe(GOLDEN.leaf.leafHex);
  });

  it('matches soroban-sdk nativeToScVal byte-for-byte for i128 (incl. negatives)', () => {
    for (const amount of [0n, 1n, 1052631578n, 2n ** 63n, 2n ** 127n - 1n, -1n, -(2n ** 127n)]) {
      expect(Buffer.from(scvI128(amount).toXDR()).equals(Buffer.from(nativeToScVal(amount, { type: 'i128' }).toXDR()))).toBe(true);
    }
  });

  it('encodes an address as the full ScVal XDR (44 bytes, ed25519 arm)', () => {
    const xdrBytes = Buffer.from(addressScVal(GOLDEN.leaf.stellar).toXDR());
    expect(xdrBytes.length).toBe(44);
    expect(xdrBytes.subarray(0, 8).toString('hex')).toBe('0000001200000000'); // SCV_ADDRESS | SC_ADDRESS_TYPE_ACCOUNT
  });

  it('rejects an invalid stellar pubkey', () => {
    expect(() => leafHash('not-a-key', 1n)).toThrow(MerkleError);
  });

  it('rejects amounts outside the i128 range', () => {
    expect(() => scvI128(2n ** 127n)).toThrow(MerkleError);
    expect(() => scvI128(-(2n ** 127n) - 1n)).toThrow(MerkleError);
  });
});

describe('sorted-pair tree', () => {
  it('matches the golden root for the 3-leaf fixture (odd node promoted)', () => {
    const tree = buildMerkleRoot(
      GOLDEN.tree3.leaves.map((l) => ({ stellar: l.stellar, amount: BigInt(l.amount) })),
    );
    expect(tree.root.toString('hex')).toBe(GOLDEN.tree3.rootHex);
  });

  it('matches the golden root for the 4-leaf fixture', () => {
    const tree = buildMerkleRoot(
      GOLDEN.tree4.leaves.map((l) => ({ stellar: l.stellar, amount: BigInt(l.amount) })),
    );
    expect(tree.root.toString('hex')).toBe(GOLDEN.tree4.rootHex);
  });

  it('is deterministic regardless of input order (leaf order pinned by pubkey bytes)', () => {
    const leaves = GOLDEN.tree4.leaves.map((l) => ({ stellar: l.stellar, amount: BigInt(l.amount) }));
    const a = buildMerkleRoot(leaves).root;
    const b = buildMerkleRoot([...leaves].reverse()).root;
    const c = buildMerkleRoot([leaves[2]!, leaves[0]!, leaves[3]!, leaves[1]!]).root;
    expect(a.equals(b)).toBe(true);
    expect(a.equals(c)).toBe(true);
  });

  it('pairs children in ascending byte order at every level', () => {
    // Two leaves: the root must be sha256(sorted(leafA, leafB)), which differs
    // from sha256(unsorted(leafA, leafB)) — proving we sort, not concat in order.
    const leafA = leafHash(GOLDEN.tree4.leaves[0]!.stellar, BigInt(GOLDEN.tree4.leaves[0]!.amount));
    const leafB = leafHash(GOLDEN.tree4.leaves[1]!.stellar, BigInt(GOLDEN.tree4.leaves[1]!.amount));
    const { root } = buildMerkleRoot([
      { stellar: GOLDEN.tree4.leaves[0]!.stellar, amount: BigInt(GOLDEN.tree4.leaves[0]!.amount) },
      { stellar: GOLDEN.tree4.leaves[1]!.stellar, amount: BigInt(GOLDEN.tree4.leaves[1]!.amount) },
    ]);
    const sorted = Buffer.compare(leafA, leafB) <= 0 ? [leafA, leafB] : [leafB, leafA];
    const unsorted = Buffer.compare(leafA, leafB) <= 0 ? [leafB, leafA] : [leafA, leafB];
    const expectedSorted = createHash('sha256').update(Buffer.concat(sorted)).digest();
    const expectedUnsorted = createHash('sha256').update(Buffer.concat(unsorted)).digest();
    expect(root.equals(expectedSorted)).toBe(true);
    expect(root.equals(expectedUnsorted)).toBe(false);
  });

  it('handles a single leaf (root == leaf)', () => {
    const { root, leaves } = buildMerkleRoot([
      { stellar: GOLDEN.leaf.stellar, amount: BigInt(GOLDEN.leaf.amount) },
    ]);
    expect(root.equals(leaves[0]!)).toBe(true);
    expect(root.toString('hex')).toBe(GOLDEN.leaf.leafHex);
  });

  it('rejects an empty leaf set with an explicit MerkleError', () => {
    expect(() => buildMerkleRoot([])).toThrow(MerkleError);
    expect(() => buildMerkleRoot([])).toThrow('cannot build a Merkle tree from zero leaves');
    let caught: unknown;
    try {
      buildMerkleRoot([]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(MerkleError);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as MerkleError).name).toBe('MerkleError');
    expect((caught as MerkleError).message).toBe('cannot build a Merkle tree from zero leaves');
  });
});

describe('pair sorting invariance (property)', () => {
  // Deterministic PRNG so any failing case reproduces identically.
  function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function randomPubkey(rng: () => number): string {
    const seed = Buffer.alloc(32);
    for (let i = 0; i < 32; i++) seed[i] = Math.floor(rng() * 256);
    return Keypair.fromRawEd25519Seed(seed).publicKey();
  }

  function randomLeaves(rng: () => number, n: number) {
    return Array.from({ length: n }, () => ({
      stellar: randomPubkey(rng),
      amount: BigInt(Math.floor(rng() * 1_000_000_000) + 1),
    }));
  }

  function shuffled<T>(rng: () => number, items: T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  }

  /** Reference implementation of the contract's sorted-pair parent hash. */
  function sortedPairHash(a: Buffer, b: Buffer): Buffer {
    const [lo, hi] = Buffer.compare(a, b) <= 0 ? [a, b] : [b, a];
    return createHash('sha256').update(Buffer.concat([lo, hi])).digest();
  }

  it('produces the same root and leaf order for every permutation of a leaf set', () => {
    const rng = mulberry32(0x5eed);
    for (let trial = 0; trial < 30; trial++) {
      const size = 1 + Math.floor(rng() * 7); // 1..7 leaves
      const leaves = randomLeaves(rng, size);
      const expected = buildMerkleRoot(leaves);
      const expectedLeafHex = expected.leaves.map((leaf) => leaf.toString('hex'));
      for (let permutation = 0; permutation < 6; permutation++) {
        const tree = buildMerkleRoot(shuffled(rng, leaves));
        expect(tree.root.equals(expected.root)).toBe(true);
        expect(tree.leaves.map((leaf) => leaf.toString('hex'))).toEqual(expectedLeafHex);
      }
    }
  });

  it('orders each leaf pair by hash bytes, whichever side the smaller hash lands on', () => {
    const rng = mulberry32(0xc0ffee);
    let sawSortedAlready = false;
    let sawFlipped = false;
    // Each orientation has ~1/2 probability per draw; 200 trials is far beyond need.
    for (let trial = 0; trial < 200 && !(sawSortedAlready && sawFlipped); trial++) {
      const tree = buildMerkleRoot(randomLeaves(rng, 2));
      const [left, right] = tree.leaves as [Buffer, Buffer];
      const order = Buffer.compare(left, right);
      if (order === 0) continue; // identical leaves — degenerate, skip
      expect(tree.root.equals(sortedPairHash(left, right))).toBe(true);
      if (order < 0) {
        sawSortedAlready = true;
      } else {
        sawFlipped = true;
        // An order-preserving concat (what a non-sorting impl would produce) must differ.
        const unsorted = createHash('sha256').update(Buffer.concat([left, right])).digest();
        expect(tree.root.equals(unsorted)).toBe(false);
      }
    }
    expect(sawSortedAlready).toBe(true);
    expect(sawFlipped).toBe(true);
  });

  it('sorts pairs by hash at every level, not just the leaves', () => {
    const rng = mulberry32(0xbeef);
    let sawInternalFlip = false;
    for (let trial = 0; trial < 200 && !sawInternalFlip; trial++) {
      const tree = buildMerkleRoot(randomLeaves(rng, 4));
      // The two real level-1 parents, in position order.
      const [p01, p23] = tree.levels[1] as [Buffer, Buffer];
      expect(tree.root.equals(sortedPairHash(p01, p23))).toBe(true);
      if (Buffer.compare(p01, p23) > 0) {
        sawInternalFlip = true;
        // If the upper-level pair were concatenated in position order, the root would differ.
        const unsorted = createHash('sha256').update(Buffer.concat([p01, p23])).digest();
        expect(tree.root.equals(unsorted)).toBe(false);
      }
    }
    expect(sawInternalFlip).toBe(true);
  });
});