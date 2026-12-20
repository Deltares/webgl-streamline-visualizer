// Valid texels have unit alpha and missing texels are transparent black.
// Divide by interpolated coverage before applying the physical offset.
vec4 planar_velocity(highp sampler2D values, vec2 uv) {
    vec4 raw = textureLod(values, uv, 0.0);
    if (raw.a < 0.5) return vec4(0.0);
    return vec4(raw.rg / raw.a, 0.0, 1.0);
}
