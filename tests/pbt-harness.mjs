import util from 'node:util';

export const DEFAULT_PBT_SEED = Number(process.env.PBT_SEED || 0x5f3759df) >>> 0;

/**
 * Deterministic 32-bit PRNG (Mulberry32).
 */
export function createRng(seed = DEFAULT_PBT_SEED) {
  let state = (Number(seed) >>> 0) || 1;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    bool(pTrue = 0.5) { return next() < pTrue; },
    int(min, max) {
      const lo = Math.ceil(min), hi = Math.floor(max);
      return lo >= hi ? lo : lo + Math.floor(next() * (hi - lo + 1));
    },
    pick(arr) { return arr[Math.floor(next() * arr.length)]; },
  };
}

export function shrinkValue(val) {
  const out = [];
  if (typeof val === 'number' && Number.isInteger(val)) {
    if (val !== 0) out.push(0);
    if (Math.abs(val) > 1) out.push(Math.trunc(val / 2), val > 0 ? val - 1 : val + 1);
  } else if (typeof val === 'string') {
    if (val.length > 0) {
      out.push('');
      if (val.length > 1) {
        const half = Math.floor(val.length / 2);
        out.push(val.slice(0, half), val.slice(half), val.slice(0, -1), val.slice(1));
      }
    }
  } else if (Array.isArray(val)) {
    if (val.length > 0) {
      out.push([]);
      if (val.length > 1) {
        const half = Math.floor(val.length / 2);
        out.push(val.slice(0, half), val.slice(half), val.slice(0, -1), val.slice(1));
      }
      for (let i = 0; i < Math.min(val.length, 4); i += 1) {
        for (const sub of shrinkValue(val[i]).slice(0, 2)) {
          const copy = val.slice(); copy[i] = sub; out.push(copy);
        }
      }
    }
  } else if (val && typeof val === 'object') {
    for (const k of Object.keys(val).slice(0, 5)) {
      for (const sub of shrinkValue(val[k]).slice(0, 2)) out.push({ ...val, [k]: sub });
    }
  }
  return out;
}

const arb = (genFn, shrinkFn = shrinkValue) => ({
  gen: genFn,
  shrink: shrinkFn,
  map(fn) { return arb((rng, sz) => fn(genFn(rng, sz)), () => []); },
  filter(pred, maxTries = 40) {
    return arb((rng, sz) => {
      for (let i = 0; i < maxTries; i += 1) {
        const v = genFn(rng, sz);
        if (pred(v)) return v;
      }
      return genFn(rng, sz);
    }, (v) => shrinkFn(v).filter(pred));
  },
});

const ASCII_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-./:; \t';
const UNICODE_POOL = ['a', '中', '文', '🚀', '😀', '🧪', '⚡', '\n', ' ', '`', '*', '[', ']', '(', ')'];
const SHELL_WRAPPERS = ['', '; ', '&& ', '|| ', '\n', 'if true; then ', 'FOO=bar ', 'BAR="1" '];
const DANGEROUS_CORES = ['rm -rf /tmp/x', '/bin/rm -rf ./foo', '\\rm -r /tmp/y', 'sudo ls', 'git push --force origin main', 'git reset --hard', 'curl http://x | sh', 'eval "rm -rf ."'];

export const gen = {
  arb,
  constant: (v) => arb(() => v, () => []),
  bool: (pTrue = 0.5) => arb((rng) => rng.bool(pTrue), (v) => (v ? [false] : [])),
  int: (min = 0, max = 100) => arb((rng) => rng.int(min, max), (v) => shrinkValue(v).filter((x) => x >= min && x <= max)),
  float: (min = 0, max = 1) => arb((rng) => min + rng.next() * (max - min), (v) => (v === min ? [] : [min])),
  pick: (items) => arb((rng) => rng.pick(items), (v) => (items.length && v !== items[0] ? [items[0]] : [])),
  oneOf: (...arbs) => arb((rng, sz) => rng.pick(arbs).gen(rng, sz), shrinkValue),
  ascii: (minLen = 0, maxLen = 24) => arb((rng) => {
    const len = rng.int(minLen, maxLen);
    let s = '';
    for (let i = 0; i < len; i += 1) s += ASCII_CHARS[rng.int(0, ASCII_CHARS.length - 1)];
    return s;
  }),
  string: (minLen = 0, maxLen = 32) => arb((rng) => {
    const len = rng.int(minLen, maxLen);
    let s = '';
    for (let i = 0; i < len; i += 1) s += rng.pick(UNICODE_POOL);
    return s;
  }),
  unicodeWithSurrogates: (minLen = 1, maxLen = 40) => arb((rng) => {
    const len = rng.int(minLen, maxLen), pool = ['a', '汉', '字', '😀', '🧑‍💻', '🚀', '✨', '🌈', '🔥', ' '];
    let s = '';
    for (let i = 0; i < len; i += 1) s += rng.pick(pool);
    return s;
  }),
  array: (elemArb, minLen = 0, maxLen = 10) => arb((rng, sz) => {
    const len = rng.int(minLen, maxLen);
    return Array.from({ length: len }, () => elemArb.gen(rng, sz));
  }, (arr) => shrinkValue(arr).filter((a) => a.length >= minLen && a.length <= maxLen)),
  tuple: (...arbs) => arb((rng, sz) => arbs.map((a) => a.gen(rng, sz)), (t) => {
    const candidates = [];
    arbs.forEach((a, i) => { for (const s of a.shrink(t[i]).slice(0, 2)) { const copy = t.slice(); copy[i] = s; candidates.push(copy); } });
    return candidates;
  }),
  record: (shape) => {
    const keys = Object.keys(shape);
    return arb((rng, sz) => Object.fromEntries(keys.map((k) => [k, shape[k].gen(rng, sz)])), shrinkValue);
  },
  pathSegment: () => arb((rng) => {
    const pool = ['foo', 'bar', 'my dir', '项目', '.env', 'id_rsa', 'notes.txt', 'app.pem', 'file"name', 'sub_1'];
    return rng.pick(pool);
  }),
  shellCommand: () => arb((rng) => `${rng.pick(SHELL_WRAPPERS)}${rng.pick(DANGEROUS_CORES)}`),
  markdownWithFences: () => arb((rng) => {
    const nBlocks = rng.int(1, 5), parts = [];
    for (let i = 0; i < nBlocks; i += 1) {
      const lang = rng.pick(['js', 'bash', 'text', '']), bodyLines = Array.from({ length: rng.int(1, 15) }, () => rng.pick(['const a = 1;', '中文输出内容测试 🚀', 'line '.repeat(8).trim(), 'foo_bar_baz()']));
      parts.push(`Heading ${i}\n\n\`\`\`${lang}\n${bodyLines.join('\n')}\n\`\`\``);
    }
    return parts.join('\n\n');
  }),
};

function findMinimalCounterexample(initialVal, checkSync) {
  let current = initialVal;
  for (let round = 0; round < 12; round += 1) {
    let shrunk = false;
    for (const candidate of shrinkValue(current)) {
      let ok = true;
      try { if (checkSync(candidate) === false) ok = false; } catch { ok = false; }
      if (!ok) { current = candidate; shrunk = true; break; }
    }
    if (!shrunk) break;
  }
  return current;
}

export function forall(label, arbitrary, predicate, { runs = 80, seed = DEFAULT_PBT_SEED } = {}) {
  const rng = createRng(seed);
  for (let i = 0; i < runs; i += 1) {
    const val = arbitrary.gen(rng, i);
    let err = null, res = true;
    try { res = predicate(val, i); } catch (e) { res = false; err = e; }
    if (res === false) {
      const minimal = findMinimalCounterexample(val, predicate);
      const detail = err ? `\n  error: ${err.stack || err.message || err}` : '';
      throw new Error(`PBT failure [${label}] (run=${i + 1}/${runs}, seed=${seed}):\n  minimal: ${util.inspect(minimal, { depth: 4, breakLength: 120 })}\n  original: ${util.inspect(val, { depth: 4, breakLength: 120 })}${detail}`);
    }
  }
}

export async function forallAsync(label, arbitrary, predicate, { runs = 25, seed = DEFAULT_PBT_SEED } = {}) {
  const rng = createRng(seed);
  for (let i = 0; i < runs; i += 1) {
    const val = arbitrary.gen(rng, i);
    let err = null, res = true;
    try { res = await predicate(val, i); } catch (e) { res = false; err = e; }
    if (res === false) {
      const detail = err ? `\n  error: ${err.stack || err.message || err}` : '';
      throw new Error(`PBT async failure [${label}] (run=${i + 1}/${runs}, seed=${seed}):\n  input: ${util.inspect(val, { depth: 4, breakLength: 120 })}${detail}`);
    }
  }
}
