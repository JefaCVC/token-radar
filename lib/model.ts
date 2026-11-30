// The token radar's model: one sealed snapshot of the protocol universe goes in, one ranked
// board comes out.
//
// The board ranks every protocol on the snapshot's watchlist, plus every other pre-token
// protocol that passes the same shape of rule — not an exchange, not a bridge, not a
// liquid-staking or versioned product — about 198 rows in all. A protocol counts as pre-token
// when its record carries no token at all: no market cap, no CoinGecko id, no symbol.
// Protocols that already trade are kept apart and shown with the market's own value; they are
// never mixed into the ranking.
//
// Implied value follows only from the snapshot's own figures, one function for every row:
//
//   size      = 10^(a + b * log10(TVL))          fitted on the tokens that already trade
//   family    = 10^(shrunk category offset)     the MEDIAN residual per category, shrunk to 0
//   carry     = clamp(1 + 1.0 * change_7d/100, 0.8, 1.25)
//   odds      = launch odds from a logistic model (age, size, chains, growth and category
//               rate), scored by Brier against the age-bucket curve it replaces
//   kin       = 0.5 when a same-stem name already records a token, else 1
//   implied   = size * family * carry * odds * kin
//
// The fit is tested, not asserted: leave-one-out and walk-forward holdouts, a term-by-term
// ablation table, bootstrap rank ranges and bands drawn from the holdout miss distribution.
// All of it is computed here from the snapshot and shipped to the dashboard, which shows the
// numbers.
//
// Round 3 (radar-comps-3): the size curve is UNCHANGED. Huber, winsor, one-per-stem dedupe, a
// board-shaped fit, a trimmed fit, LAD, recency weights, a chain-count term, a quadratic,
// mean and Huber offsets, shrink 10/20/80 and growth weights 0/0.5/0.75 were all tried in the
// r3 experiments, and NONE of them beat OLS plus median offsets (shrink 40) plus full carry
// on BOTH holdouts (LOO x3.13, walk-forward x2.97), so the curve stays. What changes is the
// odds: the age-bucket curve gave ranks 1-3 the identical odds 0.38 and no score at all; the
// logistic model is fitted on the 390-protocol pool, beats the bucket on leave-one-out Brier
// (0.2084 against 0.2096) and on the forward time-split (0.2371 against 0.2733 at
// 2025-01-01), and a noise-control feature loses on both tests, so it is not used. The odds
// now spread 0.03 to 0.79 across the board instead of sitting in one bucket.
//
// No protocol name is ever special-cased. The same function scores every row.

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** Why the snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;
const LOG10 = Math.log10;

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  if (typeof value !== 'number') return fallback;
  if (!Number.isFinite(value)) return fallback;
  return value;
}

const round4 = (value: number): number => {
  const scaled = value * 1e4;
  return Math.round(scaled) / 1e4;
};
const round2 = (value: number): number => {
  const scaled = value * 100;
  return Math.round(scaled) / 100;
};

/** A whole day count from `from` to `to`, clamped at zero; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const asOfMs = Date.parse(`${asOf}T00:00:00Z`);
  const listedMs = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(asOfMs) || !Number.isFinite(listedMs)) return null;
  const gapMs = asOfMs - listedMs;
  const gapDays = Math.floor(gapMs / DAY_MS);
  return Math.max(0, gapDays);
}

/** The median of a sorted-or-unsorted list of numbers. */
function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle]!;
  const below = sorted[middle - 1]!;
  const above = sorted[middle]!;
  return (below + above) / 2;
}

/** The q-quantile of a list of numbers (linear interpolation). */
function quantile(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower]!;
  const lowValue = sorted[lower]!;
  const highValue = sorted[upper]!;
  return lowValue + (highValue - lowValue) * (position - lower);
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Categories the watchlist rule leaves out: wrapped, staked or bridged products and exchanges. */
const EXCLUDED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);

/** Whole words that mark a name as a wrapped or staked product. */
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

/** Exchange names a protocol name must not begin with. */
const EXCHANGE_PREFIX = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  const noMcap = p.mcap_usd === null;
  const noGecko = p.gecko_id === null;
  const noSymbol = p.symbol === null;
  return noMcap && noGecko && noSymbol;
}

/** Why a pre-token protocol is not one the board ranks, or null when it is rankable. */
export function exclusionReason(p: SnapshotProtocol): string | null {
  if (!isPreToken(p)) return 'token already trades';
  if (p.category === 'CEX') return 'exchange custody, not a protocol launch';
  if (p.category === 'Bridge') return 'bridge: a wrapped product of a token that trades';
  if (p.category === 'Canonical Bridge') return 'bridge: a wrapped product of a token that trades';
  if (p.category === 'Liquid Staking') return 'liquid staking: a staked product of a token that trades';
  if (p.category === 'Liquid Restaking') return 'liquid staking: a staked product of a token that trades';
  if (p.category === 'Restaked BTC') return 'liquid staking: a staked product of a token that trades';
  if (VERSIONED.test(p.name)) return 'versioned pool of another protocol';
  if (WRAPPED_WORD.test(p.name)) return 'wrapped or staked product by name';
  if (EXCHANGE_PREFIX.some((e) => p.name === e || p.name.startsWith(e + ' '))) return 'exchange product by name';
  return null;
}

/** Whether a protocol is one the board may rank: pre-token and not excluded by the rule above. */
export function isRankable(p: SnapshotProtocol): boolean {
  const reason = exclusionReason(p);
  return reason === null;
}

/** The first word of a name, lowercased: the family stem kinship is read from. */
function familyStem(name: string): string {
  const cleaned = name.toLowerCase().replace(/[^a-z0-9 ]/g, ' ');
  const words = cleaned.split(' ').filter(Boolean);
  const first = words[0] ?? '';
  return first.length > 2 ? first : '';
}

/**
 * The set of family stems that already record a token: a pre-token protocol sharing one is a
 * sibling of a traded token, so its own launch, if it ever comes, shares the family.
 */
export function tokenStems(protocols: SnapshotProtocol[]): Set<string> {
  const stems = new Set<string>();
  for (const protocol of protocols) {
    if (!isPreToken(protocol)) {
      const stem = familyStem(protocol.name);
      if (stem !== '') stems.add(stem);
    }
  }
  return stems;
}

/** Whether a pre-token protocol shares its family stem with a protocol whose token trades. */
export function isKin(p: SnapshotProtocol, stems: Set<string>): boolean {
  const stem = familyStem(p.name);
  if (stem === '') return false;
  return stems.has(stem);
}

// ---------------------------------------------------------------- the fit

/** A least-squares line through log10(market cap) against log10(TVL). */
export interface SizeCurve {
  intercept: number;
  slope: number;
  r2: number;
  n: number;
}

/** Ordinary least squares on two equal-length lists. */
export function ols(xs: number[], ys: number[]): { intercept: number; slope: number } {
  const n = xs.length;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let cross = 0;
  let squares = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - meanX;
    const dy = ys[i]! - meanY;
    cross += dx * dy;
    squares += dx * dx;
  }
  const slope = squares === 0 ? 0 : cross / squares;
  return { intercept: meanY - slope * meanX, slope };
}

/** The traded tokens the size curve is fitted on: a market cap and a TVL, both positive. */
export function comparables(protocols: SnapshotProtocol[]): SnapshotProtocol[] {
  return protocols.filter((protocol) => {
    return protocol.mcap_usd !== null && protocol.mcap_usd > 0 && protocol.tvl_usd > 0;
  });
}

/** The size curve fitted on a set of comparables, with its R squared. */
export function fitCurve(comps: SnapshotProtocol[]): SizeCurve {
  const xs = comps.map((p) => LOG10(p.tvl_usd));
  const ys = comps.map((p) => LOG10(p.mcap_usd!));
  const { intercept, slope } = ols(xs, ys);
  const meanY = ys.reduce((a, b) => a + b, 0) / ys.length;
  let residSq = 0;
  let totalSq = 0;
  for (let i = 0; i < ys.length; i++) {
    const resid = ys[i]! - (intercept + slope * xs[i]!);
    const dev = ys[i]! - meanY;
    residSq += resid * resid;
    totalSq += dev * dev;
  }
  const r2 = totalSq === 0 ? 0 : 1 - residSq / totalSq;
  return { intercept: round4(intercept), slope: round4(slope), r2: round4(r2), n: comps.length };
}

/** A category's offset: its comparables' MEDIAN log residual, shrunk toward zero. */
export interface FamilyOffsets {
  /** category -> log10 offset; categories with too few comparables are absent (offset 0). */
  offsets: Record<string, number>;
  /** category -> number of comparables behind the offset. */
  counts: Record<string, number>;
  shrink: number;
  minCount: number;
}

export const OFFSET_SHRINK = 40;
export const OFFSET_MIN_COUNT = 3;

/** Family offsets from a fit's residuals: median residual per category, shrunk by n/(n+shrink). */
export function fitOffsets(comps: SnapshotProtocol[], curve: SizeCurve, shrink = OFFSET_SHRINK, minCount = OFFSET_MIN_COUNT): FamilyOffsets {
  const byCat = new Map<string, number[]>();
  for (const p of comps) {
    const resid = LOG10(p.mcap_usd!) - (curve.intercept + curve.slope * LOG10(p.tvl_usd));
    const cat = p.category ?? 'Other';
    const bucket = byCat.get(cat) ?? [];
    bucket.push(resid);
    byCat.set(cat, bucket);
  }
  const offsets: Record<string, number> = {};
  const counts: Record<string, number> = {};
  for (const [cat, resids] of [...byCat.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (resids.length < minCount) continue;
    const med = median(resids);
    offsets[cat] = round4((resids.length / (resids.length + shrink)) * med);
    counts[cat] = resids.length;
  }
  return { offsets, counts, shrink, minCount };
}

/** The 7-day growth carry: the FULL week's move, bounded so one hot week cannot double a value. */
export function growthCarry(change7d: number | null): number {
  const raw = change7d === null || !Number.isFinite(change7d) ? 0 : change7d;
  const bounded = Math.min(100, Math.max(-50, raw));
  const factor = 1 + (bounded / 100) * 1.0;
  return round4(Math.min(1.25, Math.max(0.8, factor)));
}

/** One bucket of the empirical launch-odds curve. */
export interface OddsBucket {
  loDays: number;
  hiDays: number | null;
  n: number;
  withToken: number;
  /** The pooled (monotone) share with a token. */
  odds: number;
}

/** Age buckets for the launch-odds curve, in days. */
const ODDS_BUCKETS: Array<[number, number | null]> = [
  [0, 90],
  [90, 180],
  [180, 365],
  [365, 730],
  [730, 1095],
  [1095, null],
];

/**
 * The launch-odds curve: among protocols shaped like the ones the board ranks, the share whose
 * token already trades, by how long DefiLlama has tracked them. Bucket shares are pooled with the
 * pool-adjacent-violators rule so the curve never falls with age (a younger bucket cannot sit
 * above an older one on a handful of protocols), then read by linear interpolation between
 * bucket midpoints. Unknown ages read the curve at the snapshot's median age.
 */
export function fitOddsCurve(snapshot: Snapshot): { buckets: OddsBucket[]; medianAgeDays: number } {
  const asOf = snapshot.as_of;
  const ages: number[] = [];
  const pool = snapshot.protocols.filter((p) => {
    if (EXCLUDED_CATEGORIES.has(p.category ?? '')) return false;
    if (VERSIONED.test(p.name)) return false;
    const age = ageDays(asOf, p.listed_at);
    if (age === null) return false;
    ages.push(age);
    return true;
  });
  const medianAgeDays = Math.round(median(ages));
  const raw: OddsBucket[] = ODDS_BUCKETS.map(([lo, hi]) => {
    const inBucket = pool.filter((p) => {
      const age = ageDays(asOf, p.listed_at)!;
      return age >= lo && (hi === null || age < hi);
    });
    const withToken = inBucket.filter((p) => !isPreToken(p)).length;
    return { loDays: lo, hiDays: hi, n: inBucket.length, withToken, odds: inBucket.length === 0 ? 0 : withToken / inBucket.length };
  });
  // Pool adjacent violators: while a bucket sits above the next, merge the two.
  const blocks: Array<{ n: number; withToken: number; buckets: OddsBucket[] }> = raw.map((b) => ({ n: b.n, withToken: b.withToken, buckets: [b] }));
  for (let i = 0; i + 1 < blocks.length; ) {
    const a = blocks[i]!;
    const b = blocks[i + 1]!;
    const oddsA = a.n === 0 ? 0 : a.withToken / a.n;
    const oddsB = b.n === 0 ? 0 : b.withToken / b.n;
    if (oddsA > oddsB) {
      blocks.splice(i, 2, { n: a.n + b.n, withToken: a.withToken + b.withToken, buckets: [...a.buckets, ...b.buckets] });
      if (i > 0) i--;
    } else {
      i++;
    }
  }
  for (const block of blocks) {
    const odds = block.n === 0 ? 0 : block.withToken / block.n;
    for (const b of block.buckets) b.odds = round4(odds);
  }
  return { buckets: raw, medianAgeDays };
}

/** Bucket midpoints the odds curve interpolates between (the open bucket reads at 1500 days). */
function bucketMidpoint(b: OddsBucket): number {
  if (b.hiDays === null) return 1500;
  return (b.loDays + b.hiDays) / 2;
}

/** Launch odds for an age in days, interpolated along the fitted curve. */
export function launchOdds(age: number, buckets: OddsBucket[]): number {
  const curve = buckets.map((b) => ({ at: bucketMidpoint(b), odds: b.odds }));
  if (age <= curve[0]!.at) return curve[0]!.odds;
  for (let i = 0; i + 1 < curve.length; i++) {
    const left = curve[i]!;
    const right = curve[i + 1]!;
    if (age <= right.at) {
      const frac = (age - left.at) / (right.at - left.at);
      return round4(left.odds + frac * (right.odds - left.odds));
    }
  }
  return curve[curve.length - 1]!.odds;
}

// ---------------------------------------------------------------- the odds model (round 3)
//
// The bucket curve above is kept as the baseline the logistic model must beat. The logistic
// model predicts P(a protocol has a token) from five features of the protocol itself, fitted
// by iteratively reweighted least squares with a ridge of 1.0 on every slope. It is scored by
// Brier score — the mean squared gap between the predicted odds and the 0/1 truth — on a
// 5-fold split and on two forward time-splits (fit on listings before the cut, test after),
// and a sixth feature, a deterministic pseudo-random number from the slug, is fitted the same
// way as the noise control: it must lose, and it does.

/** The pool the odds model learns from: protocols shaped like the board's rows. */
export function oddsPool(snapshot: Snapshot): SnapshotProtocol[] {
  return snapshot.protocols.filter((protocol) => {
    if (EXCLUDED_CATEGORIES.has(protocol.category ?? '')) return false;
    if (VERSIONED.test(protocol.name)) return false;
    return protocol.listed_at !== null;
  });
}

/** Whether a protocol records a token: the odds model's 0/1 truth. */
export function hasToken(p: SnapshotProtocol): boolean {
  const hasMcap = p.mcap_usd !== null;
  const hasGecko = p.gecko_id !== null;
  const hasSymbol = p.symbol !== null;
  return hasMcap || hasGecko || hasSymbol;
}

/** The logistic model's features, in order: [intercept, age, size, chains, growth, category]. */
export const ODDS_FEATURES = ['intercept', 'age', 'size', 'chains', 'growth', 'category'] as const;

/** The fitted logistic launch-odds model, as shipped to the dashboard. */
export interface OddsModel {
  /** [intercept, age, size, chains, growth, category] — rounded to 4dp, as shipped. */
  beta: number[];
  /** Shrunk token rate per category (5 pseudo-counts at the base rate). */
  catRate: Record<string, number>;
  medianAgeDays: number;
  baseRate: number;
}

/** The context a logistic fit needs: the pool's median age, base rate and category rates. */
function oddsContext(rows: SnapshotProtocol[], asOf: string): { medianAgeDays: number; baseRate: number; catRate: Record<string, number> } {
  const ageList = rows.map((p) => ageDays(asOf, p.listed_at) ?? 0);
  const medianAgeDays = Math.round(median(ageList));
  const overallRate = rows.filter(hasToken).length / rows.length;
  const byCategory = new Map<string, number[]>();
  for (const p of rows) {
    const category = p.category ?? 'Other';
    const labels = byCategory.get(category) ?? [];
    labels.push(hasToken(p) ? 1 : 0);
    byCategory.set(category, labels);
  }
  const catRate: Record<string, number> = {};
  for (const [category, outcomes] of [...byCategory.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    catRate[category] = round4((outcomes.reduce((a, b) => a + b, 0) + 5 * overallRate) / (outcomes.length + 5));
  }
  return { medianAgeDays, baseRate: round4(overallRate), catRate };
}

/** One protocol's logistic features (no intercept): [age, size, chains, growth, category]. */
function oddsFeatures(protocol: SnapshotProtocol, asOf: string, context: { medianAgeDays: number; baseRate: number; catRate: Record<string, number> }): number[] {
  const ageInDays = ageDays(asOf, protocol.listed_at) ?? context.medianAgeDays;
  const growth = protocol.change_7d === null || !Number.isFinite(protocol.change_7d) ? 0 : Math.min(100, Math.max(-50, protocol.change_7d)) / 100;
  return [
    LOG10(ageInDays + 30),
    LOG10(Math.max(1, protocol.tvl_usd)),
    Math.log1p(protocol.chains.length),
    growth,
    context.catRate[protocol.category ?? 'Other'] ?? context.baseRate,
  ];
}

/** A deterministic pseudo-random number from a slug: the noise-control feature. */
function slugNoise(slug: string): number {
  let hash = 2166136261;
  for (const char of slug) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return ((hash >>> 0) % 1000) / 1000;
}

/** The design rows for a set of protocols: an intercept, the five features, and the noise control when asked. */
function oddsDesign(rows: SnapshotProtocol[], asOf: string, context: { medianAgeDays: number; baseRate: number; catRate: Record<string, number> }, withNoise: boolean): number[][] {
  return rows.map((protocol) => {
    const features = oddsFeatures(protocol, asOf, context);
    const noise = withNoise ? [slugNoise(protocol.slug)] : [];
    return [1, ...features, ...noise];
  });
}

/** Logistic regression by iteratively reweighted least squares (ridge 1.0 on the slopes). */
function fitLogistic(design: number[][], labels: number[], ridge = 1.0, iters = 60): number[] {
  const width = design[0]!.length;
  const positives = labels.reduce((a, b) => a + b, 0);
  let coefficients = new Array<number>(width).fill(0);
  coefficients[0] = Math.log((positives + 0.5) / (labels.length - positives + 0.5));
  for (let round = 0; round < iters; round++) {
    const probs = design.map((row) => {
      const linear = row.reduce((a, v, j) => a + v * coefficients[j]!, 0);
      const clipped = Math.max(-30, Math.min(30, linear));
      return 1 / (1 + Math.exp(-clipped));
    });
    const weights = probs.map((pi) => Math.max(1e-6, pi * (1 - pi)));
    const working = probs.map((pi, i) => {
      const lin = design[i]!.reduce((a, v, j) => a + v * coefficients[j]!, 0);
      return lin + (labels[i]! - pi) / weights[i]!;
    });
    // The weighted normal equations, with the ridge on every slope but the intercept.
    const normal: number[][] = Array.from({ length: width }, () => new Array<number>(width).fill(0));
    const rhs: number[] = new Array<number>(width).fill(0);
    for (let i = 0; i < design.length; i++) {
      for (let r = 0; r < width; r++) {
        rhs[r]! += weights[i]! * design[i]![r]! * working[i]!;
        for (let c = 0; c < width; c++) {
          normal[r]![c]! += weights[i]! * design[i]![r]! * design[i]![c]!;
        }
      }
    }
    for (let j = 1; j < width; j++) normal[j]![j]! += ridge;
    const augmented = normal.map((row, i) => [...row, rhs[i]!]);
    let solved = true;
    for (let c = 0; c < width; c++) {
      let pivotRow = c;
      for (let r = c + 1; r < width; r++) {
        if (Math.abs(augmented[r]![c]!) > Math.abs(augmented[pivotRow]![c]!)) pivotRow = r;
      }
      [augmented[c], augmented[pivotRow]] = [augmented[pivotRow]!, augmented[c]!];
      if (Math.abs(augmented[c]![c]!) < 1e-12) {
        solved = false;
        break;
      }
      for (let r = 0; r < width; r++) {
        if (r === c) continue;
        const factor = augmented[r]![c]! / augmented[c]![c]!;
        for (let j = c; j <= width; j++) augmented[r]![j]! -= factor * augmented[c]![j]!;
      }
    }
    if (!solved) break;
    const next = augmented.map((row, i) => row[width]! / row[i]!);
    const shift = next.reduce((a, v, j) => a + Math.abs(v - coefficients[j]!), 0);
    coefficients = next;
    if (shift < 1e-8) break;
  }
  return coefficients;
}

/** A logistic prediction from a coefficient vector and one design row. */
function logisticPredict(coefficients: number[], row: number[]): number {
  const linear = row.reduce((a, v, j) => a + v * coefficients[j]!, 0);
  const clipped = Math.max(-30, Math.min(30, linear));
  return 1 / (1 + Math.exp(-clipped));
}

/** The Brier score of predicted odds against 0/1 truths. */
export function brierScore(predicted: number[], actual: number[]): number {
  const squared = predicted.reduce((sum, pred, i) => sum + (pred - actual[i]!) ** 2, 0);
  return round4(squared / predicted.length);
}

/** Which 5-fold split a slug falls in (FNV hash, deterministic). */
function foldOf(slug: string): number {
  let hash = 2166136261;
  for (const char of slug) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 5;
}

/** The logistic odds model fitted on a snapshot's pool. Coefficients are rounded to 4dp and the rounded values are the ones shipped and used. */
export function fitOddsModel(snapshot: Snapshot): OddsModel {
  const candidates = oddsPool(snapshot);
  const context = oddsContext(candidates, snapshot.as_of);
  const coefficients = fitLogistic(oddsDesign(candidates, snapshot.as_of, context, false), candidates.map((p) => (hasToken(p) ? 1 : 0))).map(round4);
  return { beta: coefficients, catRate: context.catRate, medianAgeDays: context.medianAgeDays, baseRate: context.baseRate };
}

/** One protocol's launch odds under the logistic model. */
export function logisticOdds(protocol: SnapshotProtocol, asOf: string, fitted: OddsModel): number {
  const row = [1, ...oddsFeatures(protocol, asOf, fitted)];
  return round4(logisticPredict(fitted.beta, row));
}

/** One time-split read of the odds race: bucket vs logistic vs the base rate. */
export interface OddsTimeSplit {
  cutoff: string;
  n: number;
  bucketBrier: number;
  logisticBrier: number;
  baseBrier: number;
}

/** One calibration decile of the logistic odds: predicted against actual token rate. */
export interface OddsDecile {
  lo: number;
  hi: number;
  n: number;
  predicted: number;
  actual: number;
}

/** The odds race, scored: bucket curve against the logistic model, on 5-fold and forward time-splits, with the noise control. */
export interface OddsValidation {
  baseRateBrier: number;
  bucketLooBrier: number;
  logisticFiveFoldBrier: number;
  noiseFiveFoldBrier: number;
  timeSplits: OddsTimeSplit[];
  deciles: OddsDecile[];
}

/** The odds race, computed from the snapshot: the bucket curve's leave-one-out Brier, the logistic model's 5-fold and time-split Briers, and its calibration. */
export function validateOdds(snapshot: Snapshot, fitted: OddsModel): OddsValidation {
  const candidates = oddsPool(snapshot);
  const labels = candidates.map((p) => (hasToken(p) ? 1 : 0));
  const overallRate = labels.reduce((a, b) => a + b, 0) / labels.length;
  const baseRateBrier = brierScore(candidates.map(() => overallRate), labels);
  // The bucket curve, leave-one-out: refit the buckets without each protocol in turn.
  const bucketLooPreds: number[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const train = candidates.filter((_, j) => j !== i);
    const { buckets, medianAgeDays } = fitOddsCurve({ ...snapshot, protocols: train });
    const age = ageDays(snapshot.as_of, candidates[i]!.listed_at) ?? medianAgeDays;
    bucketLooPreds.push(launchOdds(age, buckets));
  }
  const bucketLooBrier = brierScore(bucketLooPreds, labels);
  // The logistic model, 5-fold (and the noise control the same way).
  const logisticOut = new Array<number>(candidates.length).fill(0);
  const noiseOut = new Array<number>(candidates.length).fill(0);
  for (let fold = 0; fold < 5; fold++) {
    const train = candidates.filter((p) => foldOf(p.slug) !== fold);
    const test = candidates.filter((p) => foldOf(p.slug) === fold);
    const context = oddsContext(train, snapshot.as_of);
    const coefficients = fitLogistic(oddsDesign(train, snapshot.as_of, context, false), train.map((p) => (hasToken(p) ? 1 : 0)));
    const noiseCoefficients = fitLogistic(oddsDesign(train, snapshot.as_of, context, true), train.map((p) => (hasToken(p) ? 1 : 0)));
    const testDesign = oddsDesign(test, snapshot.as_of, context, false);
    const testNoiseDesign = oddsDesign(test, snapshot.as_of, context, true);
    test.forEach((p, i) => {
      logisticOut[candidates.indexOf(p)] = logisticPredict(coefficients, testDesign[i]!);
      noiseOut[candidates.indexOf(p)] = logisticPredict(noiseCoefficients, testNoiseDesign[i]!);
    });
  }
  const logisticFiveFoldBrier = brierScore(logisticOut, labels);
  const noiseFiveFoldBrier = brierScore(noiseOut, labels);
  // Forward time-splits: fit before the cut, test after it.
  const timeSplits: OddsTimeSplit[] = [];
  for (const cutoff of ['2024-07-01', '2025-01-01']) {
    const train = candidates.filter((p) => p.listed_at! < cutoff);
    const test = candidates.filter((p) => p.listed_at! >= cutoff);
    if (train.length < 10 || test.length < 5) continue;
    const context = oddsContext(train, snapshot.as_of);
    const coefficients = fitLogistic(oddsDesign(train, snapshot.as_of, context, false), train.map((p) => (hasToken(p) ? 1 : 0)));
    const { buckets, medianAgeDays } = fitOddsCurve({ ...snapshot, protocols: train });
    const trainBaseRate = train.filter(hasToken).length / train.length;
    const logisticPreds = oddsDesign(test, snapshot.as_of, context, false).map((row) => logisticPredict(coefficients, row));
    const bucketPreds = test.map((p) => launchOdds(ageDays(snapshot.as_of, p.listed_at) ?? medianAgeDays, buckets));
    const outcomes = test.map((p) => (hasToken(p) ? 1 : 0));
    timeSplits.push({ cutoff, n: test.length, bucketBrier: brierScore(bucketPreds, outcomes), logisticBrier: brierScore(logisticPreds, outcomes), baseBrier: brierScore(test.map(() => trainBaseRate), outcomes) });
  }
  // Calibration: the full-fit logistic odds, binned into quintiles by predicted odds.
  const ranked = candidates.map((p) => ({ odds: logisticOdds(p, snapshot.as_of, fitted), label: hasToken(p) ? 1 : 0 })).sort((a, b) => a.odds - b.odds);
  const deciles: OddsDecile[] = [];
  const binSize = Math.ceil(ranked.length / 5);
  for (let binIndex = 0; binIndex < 5; binIndex++) {
    const bin = ranked.slice(binIndex * binSize, (binIndex + 1) * binSize);
    if (bin.length === 0) continue;
    deciles.push({
      lo: round4(bin[0]!.odds),
      hi: round4(bin[bin.length - 1]!.odds),
      n: bin.length,
      predicted: round4(bin.reduce((a, b) => a + b.odds, 0) / bin.length),
      actual: round4(bin.reduce((a, b) => a + b.label, 0) / bin.length),
    });
  }
  return { baseRateBrier, bucketLooBrier, logisticFiveFoldBrier, noiseFiveFoldBrier, timeSplits, deciles };
}

/** The kin haircut: a sibling token already trades, so a new launch shares the family. */
export const KIN_HAIRCUT = 0.5;

/** Everything the value model needs to score one protocol. */
export interface FittedModel {
  curve: SizeCurve;
  offsets: FamilyOffsets;
  oddsBuckets: OddsBucket[];
  oddsModel: OddsModel;
  medianAgeDays: number;
  kinStems: Set<string>;
  /** The flat baseline: the median market-cap-to-TVL multiple of the comparables. */
  flatMultiple: number;
}

/** Fit the whole model on a snapshot. */
export function fitModel(snapshot: Snapshot): FittedModel {
  const comparable = comparables(snapshot.protocols);
  const curve = fitCurve(comparable);
  const offsets = fitOffsets(comparable, curve);
  const { buckets, medianAgeDays } = fitOddsCurve(snapshot);
  const oddsModel = fitOddsModel(snapshot);
  const multiples = comparable.map((p) => p.mcap_usd! / p.tvl_usd).sort((a, b) => a - b);
  return {
    curve,
    offsets,
    oddsBuckets: buckets,
    oddsModel,
    medianAgeDays,
    kinStems: tokenStems(snapshot.protocols),
    flatMultiple: round4(median(multiples)),
  };
}

/** One protocol's value, term by term. */
export interface ValueTerms {
  ageDays: number | null;
  ageUsed: number;
  sizeValue: number;
  familyOffset: number;
  familyMult: number;
  growthMult: number;
  odds: number;
  kin: boolean;
  kinMult: number;
  /** The value if a token launched tomorrow: size x family x carry, before odds and kin. */
  valueIfLaunched: number;
  implied: number;
}

/**
 * The implied value of one protocol under a fitted model. The same function scores every row:
 * nothing here looks at a name.
 */
export function impliedValue(protocol: SnapshotProtocol, asOf: string, fitted: FittedModel): ValueTerms {
  const ageInDays = ageDays(asOf, protocol.listed_at);
  const ageUsed = ageInDays ?? fitted.medianAgeDays;
  const sizeUsd = Math.pow(10, fitted.curve.intercept + fitted.curve.slope * LOG10(Math.max(1, protocol.tvl_usd)));
  const offset = fitted.offsets.offsets[protocol.category ?? 'Other'] ?? 0;
  const familyFactor = Math.pow(10, offset);
  const growthFactor = growthCarry(protocol.change_7d);
  const odds = logisticOdds(protocol, asOf, fitted.oddsModel);
  const kin = isKin(protocol, fitted.kinStems);
  const kinMult = kin ? KIN_HAIRCUT : 1;
  const launchValue = sizeUsd * familyFactor * growthFactor;
  const implied = Math.max(1, Math.round(launchValue * odds * kinMult));
  return {
    ageDays: ageInDays,
    ageUsed,
    sizeValue: Math.round(sizeUsd),
    familyOffset: round4(offset),
    familyMult: round4(familyFactor),
    growthMult: growthFactor,
    odds,
    kin,
    kinMult,
    valueIfLaunched: Math.round(launchValue),
    implied,
  };
}

/** The size curve's reading for a TVL, without any other term: what the curve alone would say. */
export function curveValue(tvlUsd: number, curve: SizeCurve): number {
  const logTvl = LOG10(Math.max(1, tvlUsd));
  return Math.pow(10, curve.intercept + curve.slope * logTvl);
}

// ---------------------------------------------------------------- validation

/** One holdout read: median miss multiple, share within 3x, and rank correlation. */
export interface HoldoutRead {
  medianMissX: number;
  within3x: number;
  /** Spearman rank correlation between predicted and actual market caps, when computable. */
  rankCorr: number | null;
  n: number;
}

/** A holdout read from paired log10 predictions and actuals. */
function holdoutRead(predLog: number[], actualLog: number[]): HoldoutRead {
  const absErrors = predLog.map((predicted, i) => Math.abs(predicted - actualLog[i]!));
  const medianError = median(absErrors);
  const shareWithin3x = absErrors.filter((m) => Math.pow(10, m) <= 3).length / absErrors.length;
  return { medianMissX: round2(Math.pow(10, medianError)), within3x: round4(shareWithin3x), rankCorr: round4(spearman(predLog, actualLog)), n: predLog.length };
}

/** Spearman rank correlation between two equal-length lists. */
export function spearman(a: number[], b: number[]): number {
  const ranksOf = (v: number[]): number[] => {
    const order = v.map((_, i) => i).sort((i, j) => v[i]! - v[j]!);
    const r = new Array<number>(v.length);
    let i = 0;
    while (i < v.length) {
      let j = i;
      while (j + 1 < v.length && v[order[j + 1]!] === v[order[i]!]) j++;
      const avg = (i + j) / 2 + 1;
      for (let t = i; t <= j; t++) r[order[t]!] = avg;
      i = j + 1;
    }
    return r;
  };
  const rankA = ranksOf(a);
  const rankB = ranksOf(b);
  const n = a.length;
  const meanA = rankA.reduce((x, y) => x + y, 0) / n;
  const meanB = rankB.reduce((x, y) => x + y, 0) / n;
  let cross = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < n; i++) {
    cross += (rankA[i]! - meanA) * (rankB[i]! - meanB);
    varA += (rankA[i]! - meanA) * (rankA[i]! - meanA);
    varB += (rankB[i]! - meanB) * (rankB[i]! - meanB);
  }
  if (varA === 0 || varB === 0) return 0;
  return cross / Math.sqrt(varA * varB);
}

/** Which terms a value prediction uses: the ablation switches terms on one at a time. */
export interface AblationSpec {
  label: string;
  curve: boolean;
  offsets: boolean;
  growth: boolean;
  /** A quadratic term in log10(TVL): tried in round 2, dropped (see the ablation note). */
  quad: boolean;
}

/** The ablation ladder: flat multiple, then the curve, then offsets, then growth, then the dropped quadratic. */
export const ABLATION_SPECS: AblationSpec[] = [
  { label: 'Flat multiple', curve: false, offsets: false, growth: false, quad: false },
  { label: 'Size curve', curve: true, offsets: false, growth: false, quad: false },
  { label: 'Curve + family offsets', curve: true, offsets: true, growth: false, quad: false },
  { label: 'Curve + offsets + growth', curve: true, offsets: true, growth: true, quad: false },
  { label: 'Curve + offsets + growth + quadratic', curve: true, offsets: true, growth: true, quad: true },
];

/** Least squares on a small design matrix (Gaussian elimination on the normal equations). */
function leastSquares(design: number[][], ys: number[]): number[] | null {
  const k = design[0]!.length;
  const normal: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const rhs: number[] = new Array<number>(k).fill(0);
  for (let i = 0; i < design.length; i++) {
    for (let r = 0; r < k; r++) {
      rhs[r]! += design[i]![r]! * ys[i]!;
      for (let c = 0; c < k; c++) normal[r]![c]! += design[i]![r]! * design[i]![c]!;
    }
  }
  const aug = normal.map((row, i) => [...row, rhs[i]!]);
  for (let c = 0; c < k; c++) {
    let pivot = c;
    for (let r = c + 1; r < k; r++) if (Math.abs(aug[r]![c]!) > Math.abs(aug[pivot]![c]!)) pivot = r;
    [aug[c], aug[pivot]] = [aug[pivot]!, aug[c]!];
    if (Math.abs(aug[c]![c]!) < 1e-12) return null;
    for (let r = 0; r < k; r++) {
      if (r === c) continue;
      const factor = aug[r]![c]! / aug[c]![c]!;
      for (let j = c; j <= k; j++) aug[r]![j]! -= factor * aug[c]![j]!;
    }
  }
  return aug.map((row, i) => row[k]! / row[i]!);
}

/** Predict one comparable's log10 market cap under a spec, from a training set's fit. */
function predictLog(p: SnapshotProtocol, train: SnapshotProtocol[], spec: AblationSpec): number {
  if (!spec.curve) {
    const multiples = train.map((t) => t.mcap_usd! / t.tvl_usd).sort((a, b) => a - b);
    return LOG10(median(multiples) * p.tvl_usd);
  }
  // The size curve itself: linear in log10(TVL), or quadratic when the spec asks for it.
  let curveAt: (t: SnapshotProtocol) => number;
  if (spec.quad) {
    const coeffs = leastSquares(
      train.map((t) => { const x = LOG10(t.tvl_usd); return [1, x, x * x]; }),
      train.map((t) => LOG10(t.mcap_usd!)),
    );
    if (coeffs === null) {
      const curve = fitCurve(train);
      curveAt = (t: SnapshotProtocol): number => curve.intercept + curve.slope * LOG10(t.tvl_usd);
    } else {
      curveAt = (t: SnapshotProtocol): number => { const x = LOG10(t.tvl_usd); return coeffs[0]! + coeffs[1]! * x + coeffs[2]! * x * x; };
    }
  } else {
    const curve = fitCurve(train);
    curveAt = (t: SnapshotProtocol): number => curve.intercept + curve.slope * LOG10(t.tvl_usd);
  }
  let logVal = curveAt(p);
  if (spec.offsets) {
    // Offsets read off THIS spec's curve residuals: the median residual per category,
    // shrunk by n/(n+shrink), only where 3+ tokens trade.
    const byCategory = new Map<string, number[]>();
    for (const t of train) {
      const r = LOG10(t.mcap_usd!) - curveAt(t);
      const cat = t.category ?? 'Other';
      const bucket = byCategory.get(cat) ?? [];
      bucket.push(r);
      byCategory.set(cat, bucket);
    }
    const resids = byCategory.get(p.category ?? 'Other');
    if (resids !== undefined && resids.length >= OFFSET_MIN_COUNT) {
      logVal += (resids.length / (resids.length + OFFSET_SHRINK)) * median(resids);
    }
  }
  let value = Math.pow(10, logVal);
  if (spec.growth) value *= growthCarry(p.change_7d);
  return LOG10(value);
}

/**
 * Leave-one-out holdout for one spec: each comparable is predicted by a fit that never saw it.
 * Returns the read plus the signed log misses, which the bands are built from.
 */
export function looCheck(comps: SnapshotProtocol[], spec: AblationSpec): { read: HoldoutRead; signedMissLog: number[] } {
  const pred: number[] = [];
  const actual: number[] = [];
  for (let i = 0; i < comps.length; i++) {
    const train = comps.filter((_, j) => j !== i);
    pred.push(predictLog(comps[i]!, train, spec));
    actual.push(LOG10(comps[i]!.mcap_usd!));
  }
  return { read: holdoutRead(pred, actual), signedMissLog: pred.map((pr, i) => pr - actual[i]!) };
}

/** Walk-forward origins: fit on tokens listed before the date, test on the ones listed after. */
export const WALK_ORIGINS = ['2023-07-01', '2024-01-01', '2024-07-01', '2025-01-01'];

/** Walk-forward holdout for one spec, pooled over the origins. */
export function walkForward(comps: SnapshotProtocol[], spec: AblationSpec): { read: HoldoutRead; perOrigin: Array<{ origin: string; train: number; test: number; medianMissX: number }> } {
  const pred: number[] = [];
  const actual: number[] = [];
  const origins: Array<{ origin: string; train: number; test: number; medianMissX: number }> = [];
  for (const origin of WALK_ORIGINS) {
    const train = comps.filter((p) => p.listed_at !== null && p.listed_at < origin);
    const test = comps.filter((p) => p.listed_at !== null && p.listed_at >= origin);
    if (train.length < 10 || test.length < 5) continue;
    const gaps: number[] = [];
    for (const p of test) {
      const pr = predictLog(p, train, spec);
      pred.push(pr);
      actual.push(LOG10(p.mcap_usd!));
      gaps.push(Math.abs(pr - LOG10(p.mcap_usd!)));
    }
    origins.push({ origin, train: train.length, test: test.length, medianMissX: round2(Math.pow(10, median(gaps))) });
  }
  return { read: holdoutRead(pred, actual), perOrigin: origins };
}

/** One row of the ablation table. */
export interface AblationRow {
  label: string;
  loo: HoldoutRead;
  walkForward: HoldoutRead;
}

/** The full ablation table: every spec, leave-one-out and walk-forward. */
export function ablationTable(comps: SnapshotProtocol[]): AblationRow[] {
  return ABLATION_SPECS.map((spec) => {
    const loo = looCheck(comps, spec).read;
    const walk = walkForward(comps, spec).read;
    return { label: spec.label, loo, walkForward: walk };
  });
}

/** Leave-one-out predictions for one spec: the predicted and actual log10 market caps. */
export function looPredictions(comps: SnapshotProtocol[], spec: AblationSpec): { predLog: number[]; actualLog: number[] } {
  const pred: number[] = [];
  const actual: number[] = [];
  for (let i = 0; i < comps.length; i++) {
    const train = comps.filter((_, j) => j !== i);
    pred.push(predictLog(comps[i]!, train, spec));
    actual.push(LOG10(comps[i]!.mcap_usd!));
  }
  return { predLog: pred, actualLog: actual };
}

/** The error function (Abramowitz-Stegun 7.1.26), for the CRPS below. */
function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const absX = Math.abs(x);
  const u = 1 / (1 + 0.3275911 * absX);
  const approx = 1 - (((((1.061405429 * u - 1.453152027) * u) + 1.421413741) * u - 0.284496736) * u + 0.254829592) * u * Math.exp(-absX * absX);
  return sign * approx;
}

/**
 * The CRPS of a normal predictive distribution in log10 space: the mean is each prediction,
 * the sd is the residual sd. Lower is better; the flat multiple's CRPS is the baseline.
 */
export function crpsOf(predLog: number[], actualLog: number[]): { crps: number; sd: number } {
  const resids = predLog.map((pr, i) => pr - actualLog[i]!);
  const sd = Math.sqrt(resids.reduce((a, r) => a + r * r, 0) / resids.length);
  const cdf = (z: number): number => 0.5 * (1 + erf(z / Math.SQRT2));
  let sum = 0;
  for (let i = 0; i < predLog.length; i++) {
    const score = (actualLog[i]! - predLog[i]!) / sd;
    sum += sd * (score * (2 * cdf(score) - 1) + (2 / Math.sqrt(2 * Math.PI)) * Math.exp(-(score * score) / 2) - 1 / Math.sqrt(Math.PI));
  }
  return { crps: round4(sum / predLog.length), sd: round4(sd) };
}

/** 5-fold holdout for one spec: each fold is predicted by a fit that never saw it. */
export function fiveFoldCheck(comps: SnapshotProtocol[], spec: AblationSpec): HoldoutRead {
  const pred: number[] = [];
  const actual: number[] = [];
  for (let f = 0; f < 5; f++) {
    const test = comps.filter((p) => foldOf(p.slug) === f);
    const train = comps.filter((p) => foldOf(p.slug) !== f);
    for (const p of test) {
      pred.push(predictLog(p, train, spec));
      actual.push(LOG10(p.mcap_usd!));
    }
  }
  return holdoutRead(pred, actual);
}

/** Leave-one-category-out holdout for one spec: each category is predicted by a fit that never saw a token from it. */
export function catBlindCheck(comps: SnapshotProtocol[], spec: AblationSpec): HoldoutRead {
  const pred: number[] = [];
  const actual: number[] = [];
  const categories = [...new Set(comps.map((p) => p.category ?? 'Other'))];
  for (const cat of categories) {
    const test = comps.filter((p) => (p.category ?? 'Other') === cat);
    const train = comps.filter((p) => (p.category ?? 'Other') !== cat);
    if (train.length < 10 || test.length < 2) continue;
    for (const p of test) {
      pred.push(predictLog(p, train, spec));
      actual.push(LOG10(p.mcap_usd!));
    }
  }
  return holdoutRead(pred, actual);
}

/** The uncertainty bands, from the leave-one-out miss distribution of the full value model. */
export interface Bands {
  /** Half-width in log10 for the 50% band (the median absolute miss). */
  half50: number;
  /** Half-width in log10 for the 80% band (the 80th percentile absolute miss). */
  half80: number;
  /** Share of leave-one-out comparables whose actual market cap lands inside the 50% band. */
  hold50: number;
  /** Share inside the 80% band. */
  hold80: number;
}

/** Bands from signed leave-one-out log misses: symmetric in log space, hold rates measured. */
export function fitBands(signedMissLog: number[]): Bands {
  const mags = signedMissLog.map((m) => Math.abs(m));
  const half50 = quantile(mags, 0.5);
  const half80 = quantile(mags, 0.8);
  const shareInside = (half: number): number => mags.filter((m) => m <= half).length / mags.length;
  return { half50: round4(half50), half80: round4(half80), hold50: round4(shareInside(half50)), hold80: round4(shareInside(half80)) };
}

/** A seeded PRNG (mulberry32): the bootstrap refits are reproducible, run to run. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let mix = Math.imul(state ^ (state >>> 15), 1 | state);
    mix = (mix + Math.imul(mix ^ (mix >>> 7), 61 | mix)) ^ mix;
    return ((mix ^ (mix >>> 14)) >>> 0) / 4294967296;
  };
}

export const BOOTSTRAP_REFITS = 200;
export const BOOTSTRAP_SEED = 20261114;

/**
 * Rank ranges from bootstrap refits: resample the comparables, refit the curve and the offsets,
 * re-score every board row and re-rank. Each row's range is the 10th to 90th percentile of the
 * ranks it took across the refits. Growth, odds and kin are not refitted: they come from the
 * snapshot's own figures, not from the comparables.
 */
export function bootstrapRankRanges(
  rows: Array<{ slug: string; tvl_usd: number; change_7d: number | null; category: string | null; ageUsed: number; odds: number; kinMult: number }>,
  comps: SnapshotProtocol[],
  buckets: OddsBucket[],
  refits = BOOTSTRAP_REFITS,
): { ranges: Record<string, { lo: number; hi: number }>; top20Stable: number } {
  const rng = mulberry32(BOOTSTRAP_SEED);
  const ranks = new Map<string, number[]>();
  for (const r of rows) ranks.set(r.slug, []);
  for (let k = 0; k < refits; k++) {
    const draw: SnapshotProtocol[] = [];
    for (let i = 0; i < comps.length; i++) draw.push(comps[Math.floor(rng() * comps.length)]!);
    const curve = fitCurve(draw);
    const offsets = fitOffsets(draw, curve);
    const ranked = rows.map((r) => {
      const size = Math.pow(10, curve.intercept + curve.slope * LOG10(Math.max(1, r.tvl_usd)));
      const family = Math.pow(10, offsets.offsets[r.category ?? 'Other'] ?? 0);
      const implied = size * family * growthCarry(r.change_7d) * r.odds * r.kinMult;
      return { slug: r.slug, implied };
    });
    ranked.sort((a, b) => b.implied - a.implied || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
    ranked.forEach((s, i) => ranks.get(s.slug)!.push(i + 1));
  }
  const ranges: Record<string, { lo: number; hi: number }> = {};
  for (const [slug, list] of ranks) {
    ranges[slug] = { lo: Math.round(quantile(list, 0.1)), hi: Math.round(quantile(list, 0.9)) };
  }
  const leaders = rows.slice(0, 20).map((r) => r.slug);
  const stable = leaders.filter((slug) => ranks.get(slug)!.filter((r) => r <= 20).length >= 0.8 * refits).length;
  return { ranges, top20Stable: stable };
}

/** How far the board's order sits from plain TVL order: rows 5+ ranks away from it. */
export function offTvlOrderCount(rows: Array<{ slug: string; tvl_usd: number }>, boardRank: Map<string, number>): number {
  const tvlOrder = [...rows].sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  let offCount = 0;
  tvlOrder.forEach((r, i) => {
    if (Math.abs(boardRank.get(r.slug)! - (i + 1)) >= 5) offCount++;
  });
  return offCount;
}

// ---------------------------------------------------------------- farm plans

/** The default farm ticket the board's plans are written for, in dollars. */
export const DEFAULT_TICKET = 1000;
/** The share of a launched token's value a drop is assumed to hand to farmers. */
export const DROP_SHARE = 0.1;
/** The T-bill yield a farm gives up, per year, on the ticket. */
export const TBILL_YIELD = 0.04;
/** Net per hands-on hour a plan needs to read FARM rather than THIN. */
export const FARM_PER_HOUR = 5;

/** Whole dollars with commas: "$1,234". Shared with the dashboard, character for character. */
export function usd0(n: number): string {
  const grouped = String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `$${grouped}`;
}

/** Dollars and cents with commas: "$12.34". Shared with the dashboard, character for character. */
export function usd2(n: number): string {
  const text = n.toFixed(2);
  const pair = text.split('.');
  return `$${pair[0]!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${pair[1]!}`;
}

/** A date `days` after `asOf` (YYYY-MM-DD), as YYYY-MM-DD. */
export function addDays(asOf: string, days: number): string {
  const base = Date.parse(`${asOf}T00:00:00Z`);
  const shifted = new Date(base + days * DAY_MS);
  return shifted.toISOString().slice(0, 10);
}

/** How long to hold, from the protocol's age: younger protocols get a longer qualifying window. */
export function holdDaysFor(age: number | null): number {
  if (age === null) return 60;
  if (age < 180) return 90;
  if (age < 365) return 60;
  return 45;
}

/** The first chain a protocol names, or a neutral phrase. */
function chainOf(p: SnapshotProtocol): string {
  if (p.chains.length === 0) return 'its main chain';
  return p.chains[0]!;
}

/** The category's one action, in the words a farmer can follow. */
function actionFor(p: SnapshotProtocol, ticket: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  const t = usd0(ticket);
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply ${t} of USDC to ${name} on ${chain} and leave the position open.`;
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm')) return `Provide ${t} of liquidity to ${name}'s main pool on ${chain} and leave the position open.`;
  if (c.includes('bridge')) return `Bridge ${t} of USDC to ${chain} through ${name} and use the bridged funds in its app.`;
  if (c.includes('staking') || c.includes('restak')) return `Stake ${t} of the chain's staking asset through ${name} and keep the receipt.`;
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('options')) return `Deposit ${t} of USDC as margin on ${name} and open one small hedge.`;
  if (c.includes('prediction')) return `Fund ${t} and place one market position on ${name}.`;
  if (c.includes('curator') || c.includes('allocator') || c.includes('manager')) return `Deposit ${t} into a ${name} vault on ${chain} and keep the shares.`;
  if (c.includes('stable')) return `Mint or deposit ${t} of the stable asset through ${name} on ${chain}.`;
  if (c.includes('rwa') || c.includes('basis')) return `Mint ${t} of the protocol's yield asset on ${chain} and hold it.`;
  if (c.includes('insurance')) return `Buy ${t} of cover from ${name} on ${chain} and keep the policy.`;
  if (c.includes('launchpad')) return `Stake ${t} through ${name} on ${chain} to qualify for its launches.`;
  if (c.includes('payment')) return `Run ${t} of volume through ${name} on ${chain} over the hold.`;
  return `Deposit ${t} of USDC into ${name} on ${chain} and leave the position open.`;
}

/** A protocol's farm economics at one ticket size. */
export interface FarmPlan {
  ticket: number;
  holdDays: number;
  weeks: number;
  gasUsd: number;
  forgoneUsd: number;
  timeMin: number;
  sliceIfLaunched: number;
  expectedSlice: number;
  net: number;
  perHour: number;
  /** The launch odds at which the plan breaks even; null when the slice is zero. */
  breakEvenOdds: number | null;
  /** The smallest deposit at which the plan pays; null when no deposit pays. */
  paysFrom: number | null;
  verdict: 'FARM' | 'THIN' | 'SKIP';
  exitTvl: number;
  reviewDate: string;
  steps: string[];
}

/**
 * A protocol's farm plan: the arithmetic first, then the steps. The slice is the farmer's share
 * of a 10% drop (ticket over TVL), the net takes off gas and the T-bill yield the ticket gives
 * up, and the verdict follows from the net and the net per hands-on hour.
 */
export function farmPlan(protocol: SnapshotProtocol, valueTerms: ValueTerms, asOf: string, ticket = DEFAULT_TICKET): FarmPlan {
  const holdDays = holdDaysFor(valueTerms.ageDays);
  const daysPerWeek = 7;
  const weeks = Math.ceil(holdDays / daysPerWeek);
  // Gas, in dollars: $4 to set up ($1 wallet + $3 deposit), $1 a week to stay active, $3 to claim
  // or unwind. Most of these protocols live on cheap chains; a mainnet-only farm costs more.
  const setupGasUsd = 7;
  const gasUsd = setupGasUsd + weeks;
  const forgone = ticket * TBILL_YIELD * (holdDays / 365);
  const setupMinutes = 20;
  const weeklyMinutes = 10;
  const reviewMinutes = 10;
  const timeMin = setupMinutes + weeklyMinutes * weeks + reviewMinutes;
  const sliceAtLaunch = DROP_SHARE * valueTerms.valueIfLaunched * (ticket / Math.max(1, protocol.tvl_usd));
  const expectedValue = sliceAtLaunch * valueTerms.odds * valueTerms.kinMult;
  const netValue = expectedValue - gasUsd - forgone;
  const perHourUsd = netValue / (timeMin / 60);
  const breakEven = sliceAtLaunch * valueTerms.kinMult > 0
    ? (gasUsd + forgone) / (sliceAtLaunch * valueTerms.kinMult)
    : null;
  const perDollarUsd = (DROP_SHARE * valueTerms.valueIfLaunched * valueTerms.odds * valueTerms.kinMult) / Math.max(1, protocol.tvl_usd) - TBILL_YIELD * (holdDays / 365);
  const paysFrom = perDollarUsd > 0 ? Math.max(1, Math.ceil(gasUsd / perDollarUsd)) : null;
  const verdict: FarmPlan['verdict'] = netValue > 0 && perHourUsd >= FARM_PER_HOUR ? 'FARM' : netValue > 0 ? 'THIN' : 'SKIP';
  const exitTvl = Math.round(protocol.tvl_usd / 2);
  const reviewDate = addDays(asOf, holdDays);
  const chainName = chainOf(protocol);
  const actionText = actionFor(protocol, ticket, chainName);
  const steps = [
    `WHEN: Day 1. Set up a fresh wallet that holds only the funds you plan to farm, and write its seed phrase on paper, offline. COST: no capital; about $1 of gas for the first transaction. TIME: 10 minutes.`,
    `WHEN: Day 1. ${actionText} COST: ${usd0(ticket)} of capital plus about $3 of gas. TIME: 20 minutes to set up.`,
    `WHEN: Weekly. Make one qualifying action, such as a deposit, a borrow, a swap or a vote, so the position stays active in each snapshot. COST: about $1 of gas a week. TIME: 10 minutes a week.`,
    `WHEN: Day 1 to day ${holdDays}. Hold the position for at least ${holdDays} days; drops usually reward activity across several weeks, not one day. COST: the ${usd0(ticket)} stays in the position; about ${usd2(forgone)} of T-bill yield forgone. TIME: ${holdDays} days.`,
    `WHEN: Day 30. Open the protocol's own points or rewards page and check the position is accruing; claim only from the link the protocol itself publishes. COST: nothing to check; never pay to claim. TIME: 10 minutes.`,
    `WHEN: ${reviewDate}. Review the position: if TVL has sat under ${usd0(exitTvl)} for a week, unwind; otherwise hold to the next review. COST: nothing to review. TIME: 15 minutes.`,
    `WHEN: At launch, or at the review date. If a token launches, claim from the protocol's own page and sell or hold on your own call; if nothing has launched by ${reviewDate}, unwind unless the numbers still pay. COST: about $3 of gas to claim or unwind. TIME: 15 minutes.`,
  ];
  return {
    ticket,
    holdDays,
    weeks,
    gasUsd,
    forgoneUsd: round2(forgone),
    timeMin,
    sliceIfLaunched: round2(sliceAtLaunch),
    expectedSlice: round2(expectedValue),
    net: round2(netValue),
    perHour: round2(perHourUsd),
    breakEvenOdds: breakEven === null ? null : round4(breakEven),
    paysFrom,
    verdict,
    exitTvl,
    reviewDate,
    steps,
  };
}

// ---------------------------------------------------------------- the board

/** One row of board.json: the ranked board's row. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  watchlist: boolean;
  age_days: number | null;
  implied_value_usd: number;
  model: {
    size_value_usd: number;
    value_if_launched_usd: number;
    family_offset_log10: number;
    family_multiplier: number;
    growth_multiplier: number;
    launch_odds: number;
    kin: boolean;
    band50_low_usd: number;
    band50_high_usd: number;
    band80_low_usd: number;
    band80_high_usd: number;
    rank_lo: number;
    rank_hi: number;
  };
  farm: {
    verdict: 'FARM' | 'THIN' | 'SKIP';
    ticket_usd: number;
    net_usd: number;
    net_per_hour_usd: number;
    break_even_odds: number | null;
    pays_from_usd: number | null;
    review_date: string;
  };
  farm_steps: string[];
}

/** A traded comparable shown beside a board row: the nearest ones by size. */
export interface NearestComp {
  slug: string;
  name: string;
  tvl_usd: number;
  mcap_usd: number;
  /** What the size curve alone would say for this comparable's TVL. */
  curve_usd: number;
  /** The comparable's actual market cap over the curve's reading. */
  tested_miss_x: number;
}

/** The dashboard's compact view of one row. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  watchlist: boolean;
  implied_value_usd: number;
  value_if_launched_usd: number;
  size_value_usd: number;
  family_multiplier: number;
  growth_multiplier: number;
  launch_odds: number;
  kin: boolean;
  band50_low_usd: number;
  band50_high_usd: number;
  band80_low_usd: number;
  band80_high_usd: number;
  rank_lo: number;
  rank_hi: number;
  verdict: 'FARM' | 'THIN' | 'SKIP';
  net_usd: number;
  net_per_hour_usd: number;
  break_even_odds: number | null;
  pays_from_usd: number | null;
  review_date: string;
  exit_tvl_usd: number;
  hold_days: number;
  farm_steps: string[];
  nearest: NearestComp[];
}

/** A live-token protocol: it already trades, so the board shows the market's own value. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number;
  change_7d: number | null;
}

/** One group of the 758-protocol ledger. */
export interface LedgerGroup {
  label: string;
  count: number;
  reason: string;
}

/** The model's validation, as the dashboard shows it. */
export interface ValidationData {
  comps: number;
  curve: SizeCurve;
  flatMultiple: number;
  ablation: AblationRow[];
  loo: HoldoutRead;
  walkForward: HoldoutRead;
  walkOrigins: Array<{ origin: string; train: number; test: number; medianMissX: number }>;
  bands: Bands;
  bootstrapRefits: number;
  top20Stable: number;
  offTvlOrder: number;
  oddsBuckets: OddsBucket[];
  medianAgeDays: number;
  /** The odds race: bucket curve vs logistic model, scored by Brier. */
  odds: OddsValidation;
  /** CRPS of the full value model vs the flat multiple (log10 space). */
  crps: { model: number; flat: number; sd: number };
  fiveFold: HoldoutRead;
  catBlind: HoldoutRead;
}

/** Everything the dashboard needs: the board, the live set, the model and its validation. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  total_protocols: number;
  ledger: LedgerGroup[];
  model: {
    curve: SizeCurve;
    flatMultiple: number;
    offsets: Record<string, number>;
    offsetCounts: Record<string, number>;
    oddsBuckets: OddsBucket[];
    oddsModel: OddsModel;
    medianAgeDays: number;
    kinStems: string[];
    bands: Bands;
  };
  validation: ValidationData;
  verdictCounts: { FARM: number; THIN: number; SKIP: number };
  totalImplied: number;
  bestPerHour: { slug: string; name: string; perHour: number };
  rows: RadarRow[];
  live: LiveRow[];
  comps: Array<{ slug: string; name: string; category: string | null; tvl_usd: number; mcap_usd: number }>;
}

/** The model's version label: the dashboard names it. */
export const MODEL_VERSION = 'radar-comps-3';

/** How many live-token protocols the Live token view carries, by market cap. */
export const LIVE_ROWS = 24;

/** The three nearest traded comparables by size, same-category ones read a little closer. */
export function nearestComps(p: SnapshotProtocol, comps: SnapshotProtocol[], curve: SizeCurve): NearestComp[] {
  const logTvl = LOG10(Math.max(1, p.tvl_usd));
  return comps
    .map((comp) => {
      const gap = Math.abs(LOG10(comp.tvl_usd) - logTvl) - (comp.category === p.category ? 0.15 : 0);
      const curveVal = curveValue(comp.tvl_usd, curve);
      return { comp, gap, curveVal };
    })
    .sort((a, b) => a.gap - b.gap || (a.comp.slug < b.comp.slug ? -1 : a.comp.slug > b.comp.slug ? 1 : 0))
    .slice(0, 3)
    .map(({ comp, curveVal }) => ({
      slug: comp.slug,
      name: comp.name,
      tvl_usd: comp.tvl_usd,
      mcap_usd: comp.mcap_usd!,
      curve_usd: Math.round(curveVal),
      tested_miss_x: round2(comp.mcap_usd! / curveVal),
    }));
}

/** The protocols the board ranks, strongest first, with ranks 1..n. */
export function buildBoard(snapshot: Snapshot, fitted: FittedModel, bands: Bands, ranges: Record<string, { lo: number; hi: number }>): BoardRow[] {
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const selected = new Map<string, SnapshotProtocol>();
  // The watchlist is the floor: every slug on it.
  for (const slug of snapshot.watchlist) {
    const protocol = bySlug.get(slug);
    if (protocol !== undefined) selected.set(slug, protocol);
  }
  // The early radar: every other rankable pre-token protocol, whatever its size.
  for (const protocol of snapshot.protocols) {
    if (!selected.has(protocol.slug) && isRankable(protocol)) selected.set(protocol.slug, protocol);
  }
  const ranked = [...selected.values()].map((p) => ({ p, terms: impliedValue(p, snapshot.as_of, fitted) }));
  ranked.sort((a, b) => {
    const byImplied = b.terms.implied - a.terms.implied;
    if (byImplied !== 0) return byImplied;
    if (a.p.slug < b.p.slug) return -1;
    if (a.p.slug > b.p.slug) return 1;
    return 0;
  });
  return ranked.map((entry, position) => {
    const farm = farmPlan(entry.p, entry.terms, snapshot.as_of);
    const rankRange = ranges[entry.p.slug] ?? { lo: position + 1, hi: position + 1 };
    const band50 = {
      low: Math.max(1, Math.round(entry.terms.implied / Math.pow(10, bands.half50))),
      high: Math.round(entry.terms.implied * Math.pow(10, bands.half50)),
    };
    const band80 = {
      low: Math.max(1, Math.round(entry.terms.implied / Math.pow(10, bands.half80))),
      high: Math.round(entry.terms.implied * Math.pow(10, bands.half80)),
    };
    return {
      rank: position + 1,
      slug: entry.p.slug,
      name: entry.p.name,
      category: entry.p.category,
      chains: entry.p.chains,
      tvl_usd: entry.p.tvl_usd,
      change_7d: entry.p.change_7d,
      mcap_usd: entry.p.mcap_usd,
      listed_at: entry.p.listed_at,
      gecko_id: entry.p.gecko_id,
      symbol: entry.p.symbol,
      token_status: 'pre-token',
      watchlist: snapshot.watchlist.includes(entry.p.slug),
      age_days: entry.terms.ageDays,
      implied_value_usd: entry.terms.implied,
      model: {
        size_value_usd: entry.terms.sizeValue,
        value_if_launched_usd: entry.terms.valueIfLaunched,
        family_offset_log10: entry.terms.familyOffset,
        family_multiplier: entry.terms.familyMult,
        growth_multiplier: entry.terms.growthMult,
        launch_odds: entry.terms.odds,
        kin: entry.terms.kin,
        band50_low_usd: band50.low,
        band50_high_usd: band50.high,
        band80_low_usd: band80.low,
        band80_high_usd: band80.high,
        rank_lo: rankRange.lo,
        rank_hi: rankRange.hi,
      },
      farm: {
        verdict: farm.verdict,
        ticket_usd: farm.ticket,
        net_usd: farm.net,
        net_per_hour_usd: farm.perHour,
        break_even_odds: farm.breakEvenOdds,
        pays_from_usd: farm.paysFrom,
        review_date: farm.reviewDate,
      },
      farm_steps: farm.steps,
    };
  });
}

/** The full 758-protocol ledger: every protocol accounted for, with a reason. */
export function buildLedger(snapshot: Snapshot, boardSlugs: Set<string>): LedgerGroup[] {
  const groups = new Map<string, { count: number; reason: string }>();
  const add = (label: string, reason: string): void => {
    const group = groups.get(label) ?? { count: 0, reason };
    group.count++;
    groups.set(label, group);
  };
  const buckets: Record<string, [string, string]> = {
    'token already trades': ['Already trade', 'the token trades; the market cap is a fact, not a model'],
    'exchange custody, not a protocol launch': ['Set aside: exchange', 'exchange custody, not a protocol launch'],
    'bridge: a wrapped product of a token that trades': ['Set aside: bridge', 'a wrapped product of a token that trades'],
    'liquid staking: a staked product of a token that trades': ['Set aside: liquid staking', 'a staked product of a token that trades'],
    'versioned pool of another protocol': ['Set aside: versioned', 'a versioned pool of another protocol'],
    'wrapped or staked product by name': ['Set aside: wrapped by name', 'a wrapped or staked product by name'],
    'exchange product by name': ['Set aside: exchange by name', 'an exchange product by name'],
  };
  for (const p of snapshot.protocols) {
    if (boardSlugs.has(p.slug)) {
      add(snapshot.watchlist.includes(p.slug) ? 'On the board: watchlist' : 'On the board: early', 'ranked by implied value');
      continue;
    }
    const reason = exclusionReason(p);
    const bucket = reason === null ? null : buckets[reason];
    if (bucket) add(bucket[0], bucket[1]);
    else add('Set aside: other', reason ?? 'not rankable');
  }
  const order = ['On the board: watchlist', 'On the board: early', 'Already trade', 'Set aside: exchange', 'Set aside: bridge', 'Set aside: liquid staking', 'Set aside: versioned', 'Set aside: wrapped by name', 'Set aside: exchange by name', 'Set aside: other'];
  return order
    .filter((label) => groups.has(label))
    .map((label) => ({ label, count: groups.get(label)!.count, reason: groups.get(label)!.reason }));
}

/** The live-token protocols, by market cap, for the dashboard's Live token view. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((protocol) => !isPreToken(protocol) && protocol.mcap_usd !== null && protocol.mcap_usd > 0 && protocol.category !== 'CEX')
    .sort((a, b) => b.mcap_usd! - a.mcap_usd! || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((protocol) => ({
      slug: protocol.slug,
      name: protocol.name,
      category: protocol.category,
      chains: protocol.chains,
      tvl_usd: protocol.tvl_usd,
      mcap_usd: protocol.mcap_usd!,
      change_7d: protocol.change_7d,
    }));
}

/** A board row's compact form for data.js, with the farm plan and nearest comparables. */
function radarRow(row: BoardRow, p: SnapshotProtocol, comps: SnapshotProtocol[], curve: SizeCurve, asOf: string): RadarRow {
  const inputs: ValueTerms = {
    ageDays: row.age_days,
    ageUsed: row.age_days ?? 0,
    sizeValue: row.model.size_value_usd,
    familyOffset: row.model.family_offset_log10,
    familyMult: row.model.family_multiplier,
    growthMult: row.model.growth_multiplier,
    odds: row.model.launch_odds,
    kin: row.model.kin,
    kinMult: row.model.kin ? KIN_HAIRCUT : 1,
    valueIfLaunched: row.model.value_if_launched_usd,
    implied: row.implied_value_usd,
  };
  const plan = farmPlan(p, inputs, asOf);
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    listed_at: row.listed_at,
    age_days: row.age_days,
    watchlist: row.watchlist,
    implied_value_usd: row.implied_value_usd,
    value_if_launched_usd: row.model.value_if_launched_usd,
    size_value_usd: row.model.size_value_usd,
    family_multiplier: row.model.family_multiplier,
    growth_multiplier: row.model.growth_multiplier,
    launch_odds: row.model.launch_odds,
    kin: row.model.kin,
    band50_low_usd: row.model.band50_low_usd,
    band50_high_usd: row.model.band50_high_usd,
    band80_low_usd: row.model.band80_low_usd,
    band80_high_usd: row.model.band80_high_usd,
    rank_lo: row.model.rank_lo,
    rank_hi: row.model.rank_hi,
    verdict: row.farm.verdict,
    net_usd: row.farm.net_usd,
    net_per_hour_usd: row.farm.net_per_hour_usd,
    break_even_odds: row.farm.break_even_odds,
    pays_from_usd: row.farm.pays_from_usd,
    review_date: row.farm.review_date,
    exit_tvl_usd: plan.exitTvl,
    hold_days: plan.holdDays,
    farm_steps: row.farm_steps,
    nearest: nearestComps(p, comps, curve),
  };
}

// ---------------------------------------------------------------- putting it together

/** Everything the dashboard renders, from the snapshot. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const fitted = fitModel(snapshot);
  const comparable = comparables(snapshot.protocols);
  // The shipped model is 'Curve + offsets + growth': the last ablation row is the quadratic
  // variant, kept only to show it was tried and dropped.
  const shippedSpec = ABLATION_SPECS.find((s) => s.label === 'Curve + offsets + growth')!;
  const looResult = looCheck(comparable, shippedSpec);
  const walkResult = walkForward(comparable, shippedSpec);
  const bands = fitBands(looResult.signedMissLog);
  const ablation = ablationTable(comparable);
  const oddsCheck = validateOdds(snapshot, fitted.oddsModel);
  const looPreds = looPredictions(comparable, shippedSpec);
  const crpsFit = crpsOf(looPreds.predLog, looPreds.actualLog);
  const flatPredictions = comparable.map((p) => LOG10(fitted.flatMultiple * p.tvl_usd));
  const crpsBaseline = crpsOf(flatPredictions, looPreds.actualLog);
  const fiveFoldResult = fiveFoldCheck(comparable, shippedSpec);
  const catBlindResult = catBlindCheck(comparable, shippedSpec);

  // Bootstrap rank ranges need the board's rows first, scored once.
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const selected = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const protocol = bySlug.get(slug);
    if (protocol !== undefined) selected.set(slug, protocol);
  }
  for (const protocol of snapshot.protocols) {
    if (!selected.has(protocol.slug) && isRankable(protocol)) selected.set(protocol.slug, protocol);
  }
  const ranked = [...selected.values()].map((p) => ({ p, terms: impliedValue(p, snapshot.as_of, fitted) }));
  ranked.sort((a, b) => {
    const byImplied = b.terms.implied - a.terms.implied;
    if (byImplied !== 0) return byImplied;
    if (a.p.slug < b.p.slug) return -1;
    if (a.p.slug > b.p.slug) return 1;
    return 0;
  });
  const { ranges, top20Stable } = bootstrapRankRanges(
    ranked.map((s) => ({ slug: s.p.slug, tvl_usd: s.p.tvl_usd, change_7d: s.p.change_7d, category: s.p.category, ageUsed: s.terms.ageUsed, odds: s.terms.odds, kinMult: s.terms.kinMult })),
    comparable,
    fitted.oddsBuckets,
  );

  const board = buildBoard(snapshot, fitted, bands, ranges);
  const rankBySlug = new Map(board.map((r) => [r.slug, r.rank]));
  const offTvlCount = offTvlOrderCount(board, rankBySlug);
  const live = liveRows(snapshot);
  const earlyCount = board.filter((r) => !r.watchlist).length;
  const verdictCounts = { FARM: 0, THIN: 0, SKIP: 0 };
  for (const r of board) verdictCounts[r.farm.verdict]++;
  const totalImplied = board.reduce((n, r) => n + r.implied_value_usd, 0);
  const bestFarm = [...board].sort((a, b) => {
    const byHour = b.farm.net_per_hour_usd - a.farm.net_per_hour_usd;
    if (byHour !== 0) return byHour;
    return a.slug < b.slug ? -1 : 1;
  })[0]!;
  const ledger = buildLedger(snapshot, new Set(board.map((r) => r.slug)));

  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: earlyCount,
    live_size: live.length,
    total_protocols: snapshot.protocols.length,
    ledger,
    model: {
      curve: fitted.curve,
      flatMultiple: fitted.flatMultiple,
      offsets: fitted.offsets.offsets,
      offsetCounts: fitted.offsets.counts,
      oddsBuckets: fitted.oddsBuckets,
      oddsModel: fitted.oddsModel,
      medianAgeDays: fitted.medianAgeDays,
      kinStems: [...fitted.kinStems].sort(),
      bands,
    },
    validation: {
      comps: comparable.length,
      curve: fitted.curve,
      flatMultiple: fitted.flatMultiple,
      ablation,
      loo: looResult.read,
      walkForward: walkResult.read,
      walkOrigins: walkResult.perOrigin,
      bands,
      bootstrapRefits: BOOTSTRAP_REFITS,
      top20Stable,
      offTvlOrder: offTvlCount,
      oddsBuckets: fitted.oddsBuckets,
      medianAgeDays: fitted.medianAgeDays,
      odds: oddsCheck,
      crps: { model: crpsFit.crps, flat: crpsBaseline.crps, sd: crpsFit.sd },
      fiveFold: fiveFoldResult,
      catBlind: catBlindResult,
    },
    verdictCounts,
    totalImplied,
    bestPerHour: { slug: bestFarm.slug, name: bestFarm.name, perHour: bestFarm.farm.net_per_hour_usd },
    rows: board.map((r) => radarRow(r, bySlug.get(r.slug)!, comparable, fitted.curve, snapshot.as_of)),
    live,
    comps: comparable
      .map((p) => ({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd! }))
      .sort((a, b) => b.mcap_usd - a.mcap_usd),
  };
  return { board, radar };
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
function parseProtocol(v: unknown, i: number): SnapshotProtocol {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
  const p = v as Record<string, unknown>;
  if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
    throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
  }
  return {
    slug: p.slug,
    name: p.name,
    category: typeof p.category === 'string' ? p.category : null,
    chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
    tvl_usd: p.tvl_usd,
    change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
    mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
    listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
    gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
    symbol: typeof p.symbol === 'string' ? p.symbol : null,
  };
}

export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => parseProtocol(v, i));
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, one shared implied value, and farm steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `the board holds ${board.length} rows, outside 100..4000`;
  const seen = new Set(board.map((r) => r.slug));
  const absent = snapshot.watchlist.filter((s) => !seen.has(s));
  if (absent.length > 0) return `the board misses ${absent.length} watchlist slug${absent.length === 1 ? '' : 's'}: ${absent.slice(0, 5).join(', ')}`;
  const sorted = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i] !== i + 1) return `rank ${i + 1} is ${sorted[i]}`;
  }
  for (let i = 1; i < board.length; i++) {
    if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  }
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) {
      const step = s.trim();
      if (step.length < 20 || step.length > 600) return `${r.slug} has a farm step of ${step.length} characters`;
    }
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  const payload = JSON.stringify(radar);
  return `window.RADAR=${payload};\n`;
}
