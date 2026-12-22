/**
 * Speed curve of the form factor * speed ^ exponent.
 */
export class SpeedCurve {
  private readonly _exponent: number
  private readonly _factor: number
  private readonly _baseFactor: number

  constructor(exponent: number, factor: number, baseFactor: number) {
    this._exponent = exponent
    this._factor = factor
    this._baseFactor = baseFactor
  }

  /** Exponent of the curve. */
  get exponent(): number {
    return this._exponent
  }

  /** Factor applied after exponentiation. */
  get factor(): number {
    return this._factor
  }

  /** Base speed factor
   *
   *  This is the multiplication factor that would be applied if the exponent
   *  would be 1.
   */
  get baseFactor(): number {
    return this._baseFactor
  }

  /**
   * Time in seconds in which the fastest particle moves the maximum distance.
   *
   * The propagation shaders give a velocity in clip units, of half the drawing
   * buffer's height each, so the distance is the same in every direction.
   *
   * @param maxSpeed highest speed in the velocity field.
   * @param height height of the drawing buffer in pixels.
   * @param maxDisplacement maximum distance in CSS pixels.
   */
  minimumTimeStep(maxSpeed: number, height: number, maxDisplacement: number): number {
    const clipSpeed =
      this._exponent === 0
        ? this._baseFactor
        : this._factor * Math.pow(maxSpeed, this._exponent)
    const pixelsPerSecond = clipSpeed * 0.5 * height
    if (Number.isNaN(pixelsPerSecond) || pixelsPerSecond <= 0) return Infinity
    return (maxDisplacement * (globalThis.devicePixelRatio ?? 1)) / pixelsPerSecond
  }

  /**
   * Returns a speed curve from an exponent and a speed.
   *
   * The specified speed is used to compute the factor of the curve. At this
   * speed, the transformed speed is equal to the original speed.
   *
   * @param exponent  exponent applied to the speed.
   * @param factor factor applied to the transformed speed.
   * @param speed  speed where the transformation does not change the speed
   */
  static fromExponentFactorAndSpeed(
    exponent: number,
    factor: number,
    speed: number
  ): SpeedCurve {
    const transformedSpeed = Math.pow(speed, exponent)
    const finalFactor = (factor * speed) / transformedSpeed
    return new SpeedCurve(exponent, finalFactor, factor)
  }
}
