import type { VisualiserInternals } from './visualiser'

export type Particle = [
  x: number,
  y: number,
  velocityX: number,
  velocityY: number
]

export interface ParticleState {
  data: Float32Array
  ages: Float32Array
}

export function createParticleData(
  count: number,
  createParticle: (index: number) => Particle
): Float32Array {
  const data = new Float32Array(count * 4)

  for (let i = 0; i < count; i++) {
    data.set(createParticle(i), i * 4)
  }

  return data
}

export function initialiseParticles(
  internals: VisualiserInternals,
  data: Float32Array,
  age: number | Float32Array
): void {
  if (data.length % 4 !== 0) {
    throw new Error('Particle data length must be divisible by 4')
  }

  const count = data.length / 4

  const ages =
    typeof age === 'number'
      ? new Float32Array(count).fill(age)
      : age

  if (ages.length !== count) {
    throw new Error(
      `Expected ${count} particle ages, received ${ages.length}`
    )
  }

  internals.particlePropagator.buffers.initialise(data, ages)
}

export function readBuffer(
  gl: WebGL2RenderingContext,
  buffer: WebGLBuffer,
  length: number
): Float32Array {
  const data = new Float32Array(length)

  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.getBufferSubData(gl.ARRAY_BUFFER, 0, data)

  return data
}

export function readParticles(
  gl: WebGL2RenderingContext,
  internals: VisualiserInternals,
  count: number
): ParticleState {
  const { buffers } = internals.particlePropagator

  return {
    data: readBuffer(gl, buffers.data, count * 4),
    ages: readBuffer(gl, buffers.age, count)
  }
}