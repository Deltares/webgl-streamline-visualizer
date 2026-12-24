import fullscreenVertexShaderSource from '../shaders/geo_fullscreen.vert.glsl'
import areaFragmentShaderSource from '../shaders/geo_density_area.frag.glsl'
import { DensityGrid } from '../render/density'
import { FieldProgram } from '../utils/field-program'
import { withGeographicFieldDefines } from './blended-shaders'
import { FragmentShader, VertexShader } from '../utils/shader'
import { ShaderProgram } from '../utils/shader-program'

/**
 * Creates a density grid for geographic mode. Its area shader lives here and
 * not in {@link DensityGrid}, to keep it out of planar-only bundles.
 */
export function createGeographicDensityGrid(
  gl: WebGL2RenderingContext
): DensityGrid {
  const create = (source: string) =>
    new ShaderProgram(
      gl,
      new VertexShader(gl, fullscreenVertexShaderSource),
      new FragmentShader(gl, source)
    )
  return new DensityGrid(
    gl,
    new FieldProgram((isMultiGrid, isBlended) =>
      create(
        withGeographicFieldDefines(
          areaFragmentShaderSource,
          isMultiGrid,
          isBlended
        )
      )
    )
  )
}
