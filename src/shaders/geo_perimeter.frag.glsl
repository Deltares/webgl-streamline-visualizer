#version 300 es
precision highp float;
precision highp int;

flat in highp uint v_weight_bits;
out uvec4 out_weight;

void main() {
    out_weight = uvec4(v_weight_bits, 0u, 0u, 0u);
}
