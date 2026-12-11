import { expect, test } from 'vite-plus/test'
import { StreamlineStyle } from '@/render'
import { FragmentShader, VertexShader } from '@/utils/shader'
import { ShaderProgram } from '@/utils/shader-program'
import { createWebGl2Context } from './utils'
import compositeStyle from '../src/shaders/composite_style.glsl?raw'

test('MagnitudeColoredParticles outputs straight RGB and scales alpha by particleOverlayOpacity', async () => {
  const gl = createWebGl2Context()
  const vertex = new VertexShader(
    gl,
    `#version 300 es
    void main() {
      gl_Position = vec4(0.0, 0.0, 0.0, 1.0);
      gl_PointSize = 1.0;
    }`
  )
  const fragment = new FragmentShader(
    gl,
    `#version 300 es
    precision highp float;
    uniform int u_style;
    uniform float u_particle_opacity;
    uniform vec3 u_particle_color;
    uniform vec4 u_magnitude_color;
    uniform vec4 u_particle_color_sample;
    out vec4 color;
    ${compositeStyle}
    void main() {
      color = composite_style(u_magnitude_color, u_particle_color_sample);
    }`
  )
  const program = new ShaderProgram(gl, vertex, fragment)
  await program.link()
  program.use()

  gl.disable(gl.BLEND)
  gl.viewport(0, 0, 1, 1)
  gl.uniform1i(
    program.getUniformLocation('u_style'),
    StreamlineStyle.MagnitudeColoredParticles
  )
  gl.uniform3f(program.getUniformLocation('u_particle_color'), 0, 0, 0)

  const magnitudeColor: [number, number, number] = [200, 100, 50]
  gl.uniform4f(
    program.getUniformLocation('u_magnitude_color'),
    magnitudeColor[0] / 255,
    magnitudeColor[1] / 255,
    magnitudeColor[2] / 255,
    1.0
  )

  const cases: Array<[trailAlpha: number, opacity: number]> = [
    [1.0, 1.0],
    [0.5, 1.0],
    [0.25, 1.0],
    [0.75, 0.5],
    [0.5, 0.5],
    [0.5, 0.0],
    [0.0, 1.0]
  ]

  for (const [trailAlpha, opacity] of cases) {
    gl.uniform1f(program.getUniformLocation('u_particle_opacity'), opacity)
    gl.uniform4f(
      program.getUniformLocation('u_particle_color_sample'),
      1.0,
      1.0,
      1.0,
      trailAlpha
    )
    gl.drawArrays(gl.POINTS, 0, 1)

    const pixel = new Uint8Array(4)
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)

    expect(pixel[0]).toBe(magnitudeColor[0])
    expect(pixel[1]).toBe(magnitudeColor[1])
    expect(pixel[2]).toBe(magnitudeColor[2])
    expect(
      Math.abs(pixel[3]! - Math.round(trailAlpha * opacity * 255))
    ).toBeLessThanOrEqual(1)
  }

  expect(gl.getError()).toBe(gl.NO_ERROR)
  program.destruct()
  vertex.destruct()
  fragment.destruct()
})
