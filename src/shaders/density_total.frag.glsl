#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D u_area;
out vec4 color;
void main() {
    ivec2 size = textureSize(u_area,0);
    uint sum = 0u;
    for (int y=0;y<size.y;y++) for (int x=0;x<size.x;x++)
        sum += uint(round(texelFetch(u_area,ivec2(x,y),0).g*255.0));
    color = vec4(sum & 255u,(sum>>8u)&255u,sum>>16u,255u)/255.0;
}
