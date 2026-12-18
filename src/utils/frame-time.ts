const DEFAULT_MAX_DT = 0.1

/** Clamp simulation time while preserving the original frame time for age resets. */
export function clampFrameDt(dt: number, maxDt = DEFAULT_MAX_DT): number {
  if (!Number.isFinite(dt) || dt <= 0) return 0
  if (Number.isNaN(maxDt)) return Math.min(dt, DEFAULT_MAX_DT)
  if (maxDt <= 0) return 0
  return Math.min(dt, maxDt)
}
