// Valid texels have unit alpha and missing texels are transparent black.
// Divide by interpolated coverage before applying the physical offset.
bool decode_planar_velocity(highp sampler2D values, vec2 uv, vec2 scale, vec2 offset, out vec2 velocity) {
    vec4 raw = textureLod(values, uv, 0.0);
    if (raw.a < 0.5) {
        velocity = vec2(0.0);
        return false;
    }
    velocity = (raw.rg / raw.a) * scale + offset;
    return true;
}

#ifdef BLENDED_FIELD
#define _BLENDED_PLANAR_
#else
bool sample_planar_velocity(highp sampler2D a, vec2 uv, vec2 sa, vec2 oa, out vec2 v) {
    return decode_planar_velocity(a, uv, sa, oa, v);
}
#endif
