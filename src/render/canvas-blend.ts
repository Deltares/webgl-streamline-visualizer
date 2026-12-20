export function blendCanvas(gl: WebGL2RenderingContext, transparent: boolean): void {
  if (transparent) {
    // The browser composites premultiplied RGB with source-over alpha.
    gl.blendEquation(gl.FUNC_ADD)
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
  } else {
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
  }
}
