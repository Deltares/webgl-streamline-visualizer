#version 300 es
precision highp float;
precision highp int;

uniform highp usampler2D u_weights;
uniform highp usampler2D u_block_sums;
const int PERIMETER_BINS = 512;
const int NUM_BLOCKS = 16;

out uvec4 out_node;

void main() {
    int node = int(gl_FragCoord.x);
    int row = int(gl_FragCoord.y);
    if (node <= 0 || node >= PERIMETER_BINS) {
        out_node = uvec4(0u);
        return;
    }

    // Exact integer floor(log2(node)) for 1 <= node <= 511.
    int level = 0;
    int rem = node;
    if (rem >= 256) { level += 8; rem >>= 8; }
    if (rem >= 16) { level += 4; rem >>= 4; }
    if (rem >= 4) { level += 2; rem >>= 2; }
    if (rem >= 2) { level += 1; }

    float left = 0.0;
    float right = 0.0;
    if (node < NUM_BLOCKS) {
        int span = NUM_BLOCKS >> level;
        int half_span = span >> 1;
        int start = (node - (1 << level)) * span;
        for (int i = 0; i < half_span; ++i) {
            left += uintBitsToFloat(texelFetch(u_block_sums, ivec2(start + i, row), 0).r);
            right += uintBitsToFloat(texelFetch(u_block_sums, ivec2(start + half_span + i, row), 0).r);
        }
    } else {
        int span = PERIMETER_BINS >> level;
        int half_span = span >> 1;
        int start = (node - (1 << level)) * span;
        for (int i = 0; i < half_span; ++i) {
            left += uintBitsToFloat(texelFetch(u_weights, ivec2(start + i, row), 0).r);
            right += uintBitsToFloat(texelFetch(u_weights, ivec2(start + half_span + i, row), 0).r);
        }
    }

    out_node = uvec4(floatBitsToUint(left), floatBitsToUint(right), 0u, 0u);
}
