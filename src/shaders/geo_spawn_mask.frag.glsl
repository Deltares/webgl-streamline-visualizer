#version 300 es
precision highp float;
precision highp int;

#include is_missing_velocity;
#include sample_velocity;
#include sample_curvilinear;
#include sample_field;
#include spawn_table;

uniform highp sampler2D u_velocity_values;
uniform VelocityGrid u_velocity_grid;
#include streamline_field;
uniform highp sampler2D u_spawn_table;
uniform ivec2 u_spawn_table_size;
uniform int u_pyramid_size;

out uvec4 out_weight;

// Fixed-point scale for geometric acceptance weights (1 / n for n world
// copies). 120 is divisible by 1..6 and 256 * 256 * 120 = 7,864,320 < 2^24,
// so all intermediate and root sums stay exact in float32 as well as uint32.
const float SPAWN_WEIGHT_SCALE = 120.0;

void main() {
    ivec2 cell = ivec2(gl_FragCoord.xy);
    float inv_size = 1.0 / float(u_pyramid_size);
    float max_acceptance = 0.0;

    // 2x2 sub-sampling inside each pyramid cell detects channels down to
    // 1 / (2 * u_pyramid_size) of the viewport (e.g. 1/512 for 256x256).
    // Taking the maximum acceptance over wet sub-samples (rather than the wet
    // fraction) keeps screen-space spawn density uniform right up to
    // coastlines and inside narrow channels when paired with per-sample
    // rejection in geo_particle.vert.glsl.
    for (int sy = 0; sy < 2; sy++) {
        for (int sx = 0; sx < 2; sx++) {
            vec2 uv = (vec2(cell) + vec2(0.25 + 0.5 * float(sx), 0.25 + 0.5 * float(sy))) * inv_size;
            vec2 position;
            float acceptance;
            if (!lookup_spawn_table(u_spawn_table, u_spawn_table_size, uv, position, acceptance)) {
                continue;
            }
            if (abs(position.y) > VELOCITY_MERCATOR_MAX_LATITUDE) {
                continue;
            }
            vec2 velocity;
            if (sample_streamline(position, velocity) &&
                dot(velocity, velocity) > 0.0) {
                max_acceptance = max(max_acceptance, min(acceptance, 1.0));
                if (max_acceptance >= 1.0) break;
            }
        }
        if (max_acceptance >= 1.0) break;
    }

    uint weight = max_acceptance > 0.0
        ? max(uint(round(max_acceptance * SPAWN_WEIGHT_SCALE)), 1u)
        : 0u;
    out_weight = uvec4(weight, 0u, 0u, 0u);
}
