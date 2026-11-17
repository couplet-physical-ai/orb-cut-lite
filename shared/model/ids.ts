/**
 * Client-made ids for doc entities: a prefix + 10 base36 characters (`c_k3j9x0q2ma`).
 * Prefixes: c_ clip, t_ track, s_ scene, ch_ chapter, k_ marker (the contract's examples).
 */

export const ID_PREFIX = { clip: "c_", track: "t_", scene: "s_", chapter: "ch_", marker: "k_" } as const;
export type IdKind = keyof typeof ID_PREFIX;

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

type Rng = () => number;
let rng: Rng = () => {
  const c = globalThis.crypto;
  if (c?.getRandomValues) return c.getRandomValues(new Uint32Array(1))[0] / 0x1_0000_0000;
  return Math.random();
};

/** tests make ids deterministic with a seeded generator; returns the previous one */
export function setIdRandom(next: Rng): Rng {
  const prev = rng;
  rng = next;
  return prev;
}

export function randomSuffix(n = 10): string {
  let s = "";
  for (let i = 0; i < n; i++) s += ALPHABET[Math.floor(rng() * 36) % 36];
  return s;
}

export function newId(kind: IdKind, taken?: { has(id: string): boolean }): string {
  for (;;) {
    const id = ID_PREFIX[kind] + randomSuffix();
    if (!taken?.has(id)) return id;
  }
}

/** a tiny deterministic PRNG (mulberry32) for tests and fixtures */
export function seeded(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
