#version 300 es
// The part of each density cell that has a velocity, in planar mode; see
// geo_density_area.frag.glsl for geographic mode.
precision highp float;
precision highp int;
#include is_missing_velocity;
uniform highp sampler2D u_velocity_values;
#include planar_velocity;
uniform vec4 u_decode;
uniform vec2 u_size;
uniform int u_samples;
out vec4 color;
void main() {
    vec2 area = vec2(0.0);
    for (int y=0; y<u_samples; ++y) for (int x=0; x<u_samples; ++x) {
        vec2 uv = (floor(gl_FragCoord.xy) + (vec2(x,y)+0.5)/float(u_samples)) / u_size;
        vec4 raw = planar_velocity(u_velocity_values,uv);
        if (raw.a == 0.0) continue;
        vec2 v = raw.rg*u_decode.xy+u_decode.zw;
        if (dot(v,v)>0.0) area += vec2(1.0);
    }
    color = vec4(area/float(u_samples*u_samples),0.0,1.0);
}
