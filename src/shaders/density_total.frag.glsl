#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D u_area;
uniform int u_pass;
out vec4 color;
void main() {
    ivec2 size = textureSize(u_area, 0);
    uint sum = 0u;
    if (u_pass == 0) {
        int y = int(gl_FragCoord.y);
        for (int x = 0; x < size.x; x++)
            sum += uint(round(texelFetch(u_area, ivec2(x, y), 0).g * 255.0));
    } else {
        for (int y = 0; y < size.y; y++) {
            uvec3 bytes = uvec3(round(texelFetch(u_area, ivec2(0, y), 0).rgb * 255.0));
            sum += bytes.r + (bytes.g << 8u) + (bytes.b << 16u);
        }
    }
    color = vec4(sum & 255u, (sum >> 8u) & 255u, (sum >> 16u) & 255u, 255u) / 255.0;
}
