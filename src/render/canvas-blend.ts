export function blendCanvas(gl: WebGL2RenderingContext): void {
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
}

export function blendTransparentCanvas(gl: WebGL2RenderingContext): void {
  // The browser composites premultiplied RGB with source-over alpha.
  gl.blendEquation(gl.FUNC_ADD)
  gl.blendFuncSeparate(
    gl.SRC_ALPHA,
    gl.ONE_MINUS_SRC_ALPHA,
    gl.ONE,
    gl.ONE_MINUS_SRC_ALPHA
  )
}
