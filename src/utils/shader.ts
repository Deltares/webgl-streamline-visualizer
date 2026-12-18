type ShaderType =
  | WebGL2RenderingContext['VERTEX_SHADER']
  | WebGL2RenderingContext['FRAGMENT_SHADER']

/**
 * Wrapper around a compiled `WebGLShader`.
 *
 * Shaders are reference-counted across attached {@link ShaderProgram} instances
 * and automatically deleted once the last attached program detaches them.
 * When sharing a shader across multiple programs, construct all programs before
 * linking any of them so the shader remains attached until every program links.
 */
class Shader {
  readonly gl: WebGL2RenderingContext
  readonly shader: WebGLShader

  private hasCompileAttempt: boolean
  private attachmentCount = 0
  private isDeleted = false

  constructor(gl: WebGL2RenderingContext, type: ShaderType, source: string) {
    const shader = gl.createShader(type)
    if (!shader) {
      throw new Error('Failed to create WebGL shader.')
    }
    gl.shaderSource(shader, source)

    this.gl = gl
    this.shader = shader
    this.hasCompileAttempt = false
  }

  /** @internal */
  attach(program: WebGLProgram): void {
    if (this.isDeleted) {
      throw new Error('Cannot attach a destroyed WebGL shader.')
    }
    this.gl.attachShader(program, this.shader)
    this.attachmentCount++
  }

  /** @internal */
  detach(program: WebGLProgram): void {
    this.gl.detachShader(program, this.shader)
    this.attachmentCount = Math.max(0, this.attachmentCount - 1)
    if (this.attachmentCount === 0) {
      this.destruct()
    }
  }

  destruct(): void {
    if (this.isDeleted) return
    this.isDeleted = true
    this.gl.deleteShader(this.shader)
  }

  compile(): void {
    // Do not try to compile more than once.
    if (this.hasCompileAttempt) return

    this.gl.compileShader(this.shader)
    this.hasCompileAttempt = true
    // Do not check errors here, as checking the compile status blocks the main
    // thread until compilation is complete. Instead, the compile status (and
    // any possible errors) will be checked when this shader is linked into a
    // shader program.
  }
}

export class VertexShader extends Shader {
  constructor(gl: WebGL2RenderingContext, source: string) {
    super(gl, gl.VERTEX_SHADER, source)
  }
}

export class FragmentShader extends Shader {
  constructor(gl: WebGL2RenderingContext, source: string) {
    super(gl, gl.FRAGMENT_SHADER, source)
  }
}
