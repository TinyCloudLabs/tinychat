// L2-regularised logistic regression by Newton's method. Deterministic: the same examples always give the same weights,
// so two devices that hold the same history hold the same order.

export interface Example {
  x: readonly number[];
  y: 0 | 1;
  weight: number;
}

export interface LogisticFit {
  weights: number[];
  bias: number;
  means: number[];
  scales: number[];
}

/** Pull toward zero, in units of weighted examples. */
export const L2_PENALTY = 4;
const MAX_STEPS = 25;

export const sigmoid = (z: number) => (z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z)));

/** Solves `a · x = b` for a symmetric positive definite `a` (Cholesky). Overwrites neither input. */
function solve(a: readonly Float64Array[], b: Float64Array): Float64Array {
  const n = b.length;
  const l = a.map(() => new Float64Array(n));
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j <= i; j += 1) {
      let sum = a[i]![j]!;
      for (let k = 0; k < j; k += 1) sum -= l[i]![k]! * l[j]![k]!;
      l[i]![j] = i === j ? Math.sqrt(Math.max(sum, 1e-12)) : sum / l[j]![j]!;
    }
  }
  const x = Float64Array.from(b);
  for (let i = 0; i < n; i += 1) {
    for (let k = 0; k < i; k += 1) x[i]! -= l[i]![k]! * x[k]!;
    x[i]! /= l[i]![i]!;
  }
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let k = i + 1; k < n; k += 1) x[i]! -= l[k]![i]! * x[k]!;
    x[i]! /= l[i]![i]!;
  }
  return x;
}

/** Null when there is nothing to learn from: no examples, or every outcome the same. */
export function fitLogistic(examples: readonly Example[], l2 = L2_PENALTY): LogisticFit | null {
  const first = examples[0];
  if (!first || examples.every((example) => example.y === first.y)) return null;
  const width = first.x.length;
  let total = 0;
  const means = new Array<number>(width).fill(0);
  for (const { x, weight } of examples) {
    total += weight;
    for (let j = 0; j < width; j += 1) means[j]! += weight * x[j]!;
  }
  for (let j = 0; j < width; j += 1) means[j]! /= total;
  const scales = new Array<number>(width).fill(0);
  for (const { x, weight } of examples) for (let j = 0; j < width; j += 1) scales[j]! += weight * (x[j]! - means[j]!) ** 2;
  // A column that never varies says nothing; scale 0 switches it off in `logit` too.
  for (let j = 0; j < width; j += 1) scales[j] = scales[j]! / total > 1e-10 ? Math.sqrt(scales[j]! / total) : 0;

  const rows = examples.map(({ x }) => Float64Array.from(x, (value, j) => (scales[j] ? (value - means[j]!) / scales[j]! : 0)));
  const size = width + 1; // the last column is the bias
  const beta = new Float64Array(size);
  for (let step = 0; step < MAX_STEPS; step += 1) {
    const gradient = new Float64Array(size);
    const hessian = Array.from({ length: size }, () => new Float64Array(size));
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      const { y, weight } = examples[i]!;
      let z = beta[width]!;
      for (let j = 0; j < width; j += 1) z += beta[j]! * row[j]!;
      const p = sigmoid(z);
      const error = weight * (y - p);
      const curve = weight * Math.max(p * (1 - p), 1e-6);
      for (let j = 0; j < size; j += 1) {
        const xj = j === width ? 1 : row[j]!;
        if (xj === 0) continue;
        gradient[j]! += error * xj;
        for (let k = 0; k <= j; k += 1) hessian[j]![k]! += curve * xj * (k === width ? 1 : row[k]!);
      }
    }
    for (let j = 0; j < size; j += 1) {
      // The bias is not pulled toward zero; the tiny ridge only keeps the system solvable.
      const penalty = j === width ? 1e-6 : l2;
      gradient[j]! -= penalty * beta[j]!;
      hessian[j]![j]! += penalty;
      for (let k = 0; k < j; k += 1) hessian[k]![j] = hessian[j]![k]!;
    }
    const delta = solve(hessian, gradient);
    let largest = 0;
    for (let j = 0; j < size; j += 1) {
      const change = Math.max(-4, Math.min(4, delta[j]!));
      beta[j]! += change;
      largest = Math.max(largest, Math.abs(change));
    }
    if (largest < 1e-8) break;
  }
  return { weights: Array.from(beta.subarray(0, width)), bias: beta[width]!, means, scales };
}

/** Each input's push on the score: weight times how far the input is from the usual card. */
export function contributions(fit: LogisticFit, x: readonly number[]): number[] {
  return x.map((value, j) => (fit.scales[j] ? (fit.weights[j]! * (value - fit.means[j]!)) / fit.scales[j]! : 0));
}

export function predict(fit: LogisticFit, x: readonly number[]): number {
  return sigmoid(contributions(fit, x).reduce((sum, push) => sum + push, fit.bias));
}
