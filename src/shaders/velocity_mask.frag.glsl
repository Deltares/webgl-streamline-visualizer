#version 300 es
precision highp float;

uniform highp sampler2D u_raw;

#include is_missing_velocity;

out vec4 color;

// Canonical planar velocities: unit alpha if valid, transparent black if not.
void main() {
    vec4 raw = texelFetch(u_raw, ivec2(gl_FragCoord.xy), 0);
    color = is_missing_velocity(raw) ? vec4(0.0) : vec4(raw.rgb, 1.0);
}
