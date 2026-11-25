/**
 * Similarity-threshold calibration (section 10, step 5): instead of picking a number by feel, measure. For a small
 * labelled question set per client (questions the content answers, and questions it doesn't), take the best
 * retrieved similarity of each and choose the threshold that best separates the two groups (highest F1 for
 * "answerable"; ties go to the higher, safer threshold).
 */

export type CalibrationPoint = { similarity: number | null; answerable: boolean }
export type CalibrationResult = { threshold: number; precision: number; recall: number; f1: number; answerable: number; unanswerable: number }

export function bestThreshold(points: CalibrationPoint[]): CalibrationResult | null {
  const answerable = points.filter((p) => p.answerable).length
  const unanswerable = points.length - answerable
  if (answerable === 0 || unanswerable === 0) return null
  const candidates = [...new Set(points.map((p) => p.similarity).filter((s): s is number => s !== null))].sort((a, b) => a - b)
  let best: CalibrationResult | null = null
  for (const t of candidates) {
    let tp = 0
    let fp = 0
    let fn = 0
    for (const p of points) {
      const predicted = p.similarity !== null && p.similarity >= t
      if (predicted && p.answerable) tp++
      else if (predicted && !p.answerable) fp++
      else if (!predicted && p.answerable) fn++
    }
    const precision = tp + fp ? tp / (tp + fp) : 0
    const recall = tp + fn ? tp / (tp + fn) : 0
    const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0
    if (!best || f1 > best.f1 || (f1 === best.f1 && t > best.threshold)) best = { threshold: t, precision, recall, f1, answerable, unanswerable }
  }
  return best
}

/** Retrieval hit rate: share of answerable questions whose expected URL is among the selected sources. */
export function hitRate(rows: { expectedUrl?: string; urls: string[] }[]): number | null {
  const withExpectation = rows.filter((r) => r.expectedUrl)
  if (withExpectation.length === 0) return null
  return withExpectation.filter((r) => r.urls.includes(r.expectedUrl!)).length / withExpectation.length
}
