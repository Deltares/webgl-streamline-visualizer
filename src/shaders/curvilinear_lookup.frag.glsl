#version 300 es
// Stores the (column, row) of the mesh at a texel, as a seed to walk from.
precision highp float;
precision highp int;
precision highp sampler2D;

const float MISSING_THRESHOLD = -1.0e38;
// How far seeds are moved into their quad, in cells. Float32 keeps this for
// grids of up to 2^14 cells per side, also after the dilation's -1 - x.
const float INSET = 1.0 / 256.0;

uniform sampler2D u_corners;

in vec2 v_cell;

out vec4 color;

bool has_quad(ivec2 quad) {
    return min(
        min(texelFetch(u_corners, quad, 0).r, texelFetch(u_corners, quad + ivec2(1, 0), 0).r),
        min(texelFetch(u_corners, quad + ivec2(0, 1), 0).r, texelFetch(u_corners, quad + ivec2(1, 1), 0).r)
    ) >= MISSING_THRESHOLD;
}

// Lines and points lie on the edges of quads. On a last column or row, the
// integer part then names the next quad, which may not exist, and a walk from
// there fails. Move such a seed into the quad it does belong to.
vec2 seed_in_quad(vec2 cell) {
    ivec2 last = textureSize(u_corners, 0) - 2;
    ivec2 quad = clamp(ivec2(floor(cell)), ivec2(0), last);
    if (has_quad(quad)) return cell;
    ivec2 side = ivec2(greaterThanEqual(cell - vec2(quad), vec2(0.5))) * 2 - 1;
    ivec2 beside = clamp(quad + side, ivec2(0), last);
    ivec2 candidates[3] = ivec2[3](
        ivec2(beside.x, quad.y), ivec2(quad.x, beside.y), beside
    );
    for (int i = 0; i < 3; i++) {
        if (!has_quad(candidates[i])) continue;
        vec2 low = vec2(candidates[i]);
        return clamp(cell, low + INSET, low + 1.0 - INSET);
    }
    return cell;
}

void main() {
    color = vec4(seed_in_quad(v_cell), 0.0, 1.0);
}
