#version 300 es
precision highp float;
#include density_lookup;
uniform highp sampler2D u_feedback;
uniform vec2 u_viewport;
uniform vec4 u_bounds;
out vec4 color;
void main() {
    vec2 clip = gl_FragCoord.xy/u_viewport*2.0-1.0;
    vec2 uv = 0.5+0.5*(clip-u_bounds.zw)/u_bounds.xy;
    if (any(lessThan(uv,vec2(0.0))) || any(greaterThan(uv,vec2(1.0)))) discard;
    vec2 data = texture(u_feedback,vec2(uv.x,1.0-uv.y)).rg;
    float error = density_error(u_feedback,vec2(uv.x,1.0-uv.y));
    vec3 hue = error>0.0 ? vec3(0.05,0.52,1.0) : vec3(1.0,0.28,0.04);
    color = vec4(hue,step(0.001,data.g)*0.8*smoothstep(0.04,0.85,abs(error)));
}
