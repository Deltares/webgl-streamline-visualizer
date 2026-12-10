#version 300 es
precision highp float;
precision highp int;

uniform highp usampler2D u_pyramid;
uniform int u_source_level;

out uvec4 out_weight;

void main() {
    ivec2 base = ivec2(gl_FragCoord.xy) * 2;
    uint sum =
        texelFetch(u_pyramid, base, u_source_level).r +
        texelFetch(u_pyramid, base + ivec2(1, 0), u_source_level).r +
        texelFetch(u_pyramid, base + ivec2(0, 1), u_source_level).r +
        texelFetch(u_pyramid, base + ivec2(1, 1), u_source_level).r;
    out_weight = uvec4(sum, 0u, 0u, 0u);
}
