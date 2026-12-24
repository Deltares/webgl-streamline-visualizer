import { bindTexture, type ShaderProgram } from '../utils/shader-program'
import type { PlanarVelocityEncoding } from '../utils/velocity-image'

const BLENDED_PLANAR_GLSL =
  'uniform highp sampler2D u_velocity_texture_to;uniform vec2 u_scale_to,u_offset_to;uniform float u_velocity_blend;' +
  'bool sample_planar_velocity(highp sampler2D a,vec2 uv,vec2 sa,vec2 oa,out vec2 v){float t=u_velocity_blend;' +
  'if(t<=0.0)return decode_planar_velocity(a,uv,sa,oa,v);' +
  'if(t>=1.0)return decode_planar_velocity(u_velocity_texture_to,uv,u_scale_to,u_offset_to,v);' +
  'vec2 va,vb;bool okA=decode_planar_velocity(a,uv,sa,oa,va),okB=decode_planar_velocity(u_velocity_texture_to,uv,u_scale_to,u_offset_to,vb);' +
  'if(!(t<0.5?okA:okB)){v=vec2(0.0);return false;}v=okA&&okB?mix(va,vb,t):(t<0.5?va:vb);return true;}'

/** Enables GPU time interpolation in a planar shader without duplicating GLSL across shader files. */
export function withBlendedPlanar(source: string, isBlended: boolean): string {
  if (!isBlended) return source
  return source
    .replace('#define _BLENDED_PLANAR_', BLENDED_PLANAR_GLSL)
    .replace('\n', '\n#define BLENDED_FIELD\n')
}

/** Validates a finite blend factor and clamps it to `[0, 1]`. */
export function clampVelocityBlend(blend: number): number {
  if (!Number.isFinite(blend)) {
    throw new RangeError('Velocity blend must be a finite number.')
  }
  return Math.min(Math.max(blend, 0), 1)
}

/**
 * Whether changing `blend` can alter wet / non-zero coverage: crossing `0.5`
 * switches nearest-in-time missing validity, and leaving or reaching `0` or `1`
 * can turn calm `(0, 0)` cells active or inactive.
 */
export function blendCoverageChanged(prev: number, next: number): boolean {
  return (
    (prev < 0.5) !== (next < 0.5) ||
    (prev === 0) !== (next === 0) ||
    (prev === 1) !== (next === 1)
  )
}

/** Synchronously links a lazy blended shader program, cleaning up on failure. */
export function linkBlendedSync(
  cached: ShaderProgram | null,
  create: () => ShaderProgram
): ShaderProgram {
  if (cached) return cached
  const program = create()
  try {
    program.linkSync()
  } catch (error) {
    program.destruct()
    throw error
  }
  return program
}

/** Binds the second planar velocity texture, encoding, and blend uniforms. */
export function bindPlanarBlendUniforms(
  program: ShaderProgram,
  unit: number,
  texture: WebGLTexture,
  encoding: PlanarVelocityEncoding,
  blend: number
): void {
  const gl = program.gl
  bindTexture(program, 'u_velocity_texture_to', unit, texture)
  gl.uniform2f(program.getUniformLocation('u_scale_to'), encoding.uScale, encoding.vScale)
  gl.uniform2f(program.getUniformLocation('u_offset_to'), encoding.uOffset, encoding.vOffset)
  gl.uniform1f(program.getUniformLocation('u_velocity_blend'), blend)
}
