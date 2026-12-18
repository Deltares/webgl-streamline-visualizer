#version 300 es
precision highp float;
precision highp int;

uniform highp usampler2D u_weights;
const int BLOCK_SIZE = 32;

out uvec4 out_sum;

void main() {
    int block = int(gl_FragCoord.x);
    int row = int(gl_FragCoord.y);
    int start = block * BLOCK_SIZE;
    float sum = 0.0;
    for (int i = 0; i < BLOCK_SIZE; ++i) {
        sum += uintBitsToFloat(texelFetch(u_weights, ivec2(start + i, row), 0).r);
    }
    out_sum = uvec4(floatBitsToUint(sum), 0u, 0u, 0u);
}
