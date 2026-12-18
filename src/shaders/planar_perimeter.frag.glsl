#version 300 es
precision highp float;
precision highp int;

uniform sampler2D u_velocity_texture;
uniform float u_speed_factor;
uniform float u_speed_exponent;
uniform float u_aspect_ratio;
uniform vec2 u_scale_in;
uniform vec2 u_offset_in;

#include is_missing_velocity;
#include boundary;

const int PERIMETER_BINS_PER_SIDE = 128;

out uvec4 out_weight;

vec2 get_clip_space_velocity(vec2 pos) {
    vec2 pos_texture = vec2(0.5 + 0.5 * pos.x, 0.5 - 0.5 * pos.y);
    vec4 velocity_raw = texture(u_velocity_texture, pos_texture);
    if (is_missing_velocity(velocity_raw)) return vec2(0.0);
    vec2 velocity = velocity_raw.rg * u_scale_in + u_offset_in;
    float speed = length(velocity);
    if (speed == 0.0) return vec2(0.0);
    vec2 direction = velocity / speed;
    if (u_speed_exponent == 0.0) {
        velocity = direction * u_speed_factor;
    } else {
        velocity = direction * (pow(speed, u_speed_exponent) * u_speed_factor);
    }
    velocity.x *= u_aspect_ratio;
    return velocity;
}

void main() {
    int bin = int(gl_FragCoord.x);
    int side = bin / PERIMETER_BINS_PER_SIDE;
    int k = bin - side * PERIMETER_BINS_PER_SIDE;
    float t = (float(k) + 0.5) / float(PERIMETER_BINS_PER_SIDE);
    vec2 edge = 2.0 * edge_point(side, t) - 1.0;
    vec2 v = get_clip_space_velocity(edge);
    float flux = dot(v, inward_normal(side));
    float weight = 0.0;
    if (flux > 0.0 && !isnan(flux) && !isinf(flux)) {
        vec2 probe = edge + normalize(v) * 1e-4;
        if (!any(greaterThan(abs(probe), vec2(1.0))) &&
            !all(equal(get_clip_space_velocity(probe), vec2(0.0)))) {
            weight = flux;
        }
    }
    out_weight = uvec4(floatBitsToUint(weight), 0u, 0u, 0u);
}
