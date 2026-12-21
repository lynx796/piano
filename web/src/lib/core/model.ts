/**
 * Personal perceived-difficulty model: ridge regression on the residual (manual − auto),
 * from the stored difficulty features. Tiny, interpretable, retrained on every new rating.
 */

export const MODEL_FEATURES = [
  'onsetsPerSecond', 'notesPerSecond', 'maxChord', 'meanChord', 'handsUsed', 'bothHandsRatio', 'leapRate',
  'handRange', 'accidentalRate', 'keyFifthsAbs', 'rhythmComplexity', 'offbeatRate', 'measures',
] as const

export const MIN_RATINGS = 5
export const MODEL_VERSION_PREFIX = 'ridge-v1'

export interface TrainingRow {
  features: Record<string, number>
  auto: number
  manual: number
  ratedAt: number // seconds since epoch
  /** Optional practice signal for the piece: share of clean steps (0..1). */
  cleanRatio?: number | null
}

export interface DifficultyModel {
  version: string
  keys: string[]
  mean: number[]
  std: number[]
  weights: number[] // per standardized feature
  bias: number
  n: number
  trainedAt: number
}

function vec(f: Record<string, number>, keys: readonly string[], cleanRatio?: number | null): number[] {
  const v = keys.map((k) => (k === '__clean' ? (cleanRatio ?? 0.5) : Number(f[k] ?? 0)))
  return v.map((x) => (Number.isFinite(x) ? x : 0))
}

/** Solve (A) x = b with Gaussian elimination (A is small and positive definite). */
function solve(A: number[][], b: number[]): number[] {
  const n = b.length
  const M = A.map((row, i) => [...row, b[i]])
  for (let c = 0; c < n; c++) {
    let p = c
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r
    ;[M[c], M[p]] = [M[p], M[c]]
    const d = M[c][c] || 1e-12
    for (let r = 0; r < n; r++) {
      if (r === c) continue
      const f = M[r][c] / d
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]
    }
  }
  return M.map((row, i) => row[n] / (row[i] || 1e-12))
}

export function train(
  rows: TrainingRow[],
  opts: { lambda?: number; halfLifeDays?: number; now?: number; usePractice?: boolean } = {},
): DifficultyModel | null {
  if (rows.length < MIN_RATINGS) return null
  const lambda = opts.lambda ?? 2
  const half = opts.halfLifeDays ?? 120
  const now = opts.now ?? Date.now() / 1000
  const keys: string[] = [...MODEL_FEATURES]
  if (opts.usePractice && rows.filter((r) => r.cleanRatio != null).length >= MIN_RATINGS) keys.push('__clean')

  const X = rows.map((r) => vec(r.features, keys, r.cleanRatio))
  const y = rows.map((r) => r.manual - r.auto)
  const w = rows.map((r) => Math.pow(0.5, Math.max(0, now - r.ratedAt) / 86400 / half))
  const wsum = w.reduce((a, b) => a + b, 0)
  const mean = keys.map((_, j) => X.reduce((a, x, i) => a + w[i] * x[j], 0) / wsum)
  const std = keys.map((_, j) => {
    const v = X.reduce((a, x, i) => a + w[i] * (x[j] - mean[j]) ** 2, 0) / wsum
    return Math.sqrt(v) || 1
  })
  const Z = X.map((x) => x.map((v, j) => (v - mean[j]) / std[j]))
  const yMean = y.reduce((a, v, i) => a + w[i] * v, 0) / wsum
  const k = keys.length
  const A = Array.from({ length: k }, (_, a) =>
    Array.from({ length: k }, (_, b) => Z.reduce((s, z, i) => s + w[i] * z[a] * z[b], 0) + (a === b ? lambda : 0)),
  )
  const rhs = Array.from({ length: k }, (_, a) => Z.reduce((s, z, i) => s + w[i] * z[a] * (y[i] - yMean), 0))
  const weights = solve(A, rhs)
  return {
    version: `${MODEL_VERSION_PREFIX}-${rows.length}`,
    keys, mean, std, weights, bias: yMean, n: rows.length, trainedAt: now,
  }
}

export function predict(m: DifficultyModel, features: Record<string, number>, auto: number,
                        cleanRatio?: number | null): number {
  const x = vec(features, m.keys, cleanRatio)
  let r = m.bias
  for (let j = 0; j < m.keys.length; j++) r += m.weights[j] * ((x[j] - m.mean[j]) / m.std[j])
  return Math.round(Math.min(5, Math.max(1, auto + r)) * 100) / 100
}

/** The features that push your perceived difficulty up or down the most (for an explanation in the UI). */
export function topInfluences(m: DifficultyModel, n = 3): { key: string; weight: number }[] {
  return m.keys
    .map((key, j) => ({ key, weight: m.weights[j] }))
    .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight))
    .slice(0, n)
}
