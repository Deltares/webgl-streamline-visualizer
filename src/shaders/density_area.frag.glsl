#version 300 es
precision highp float;
precision highp int;
#include is_missing_velocity;
uniform highp sampler2D u_velocity_values;
#ifdef GEOGRAPHIC
#include sample_velocity;
#include sample_curvilinear;
#include sample_field;
#include spawn_table;
uniform VelocityGrid u_velocity_grid;
#include streamline_field;
uniform highp sampler2D u_spawn_table;
uniform ivec2 u_spawn_table_size;
#else
#include planar_velocity;
uniform vec4 u_decode;
#endif
uniform vec2 u_size;
uniform int u_samples;
out vec4 color;
void main() {
    vec2 area = vec2(0.0);
    for (int y=0; y<u_samples; ++y) for (int x=0; x<u_samples; ++x) {
        vec2 uv = (floor(gl_FragCoord.xy) + (vec2(x,y)+0.5)/float(u_samples)) / u_size;
        float weight = 1.0;
#ifdef GEOGRAPHIC
        vec2 p, v;
        if (!lookup_spawn_table(u_spawn_table,u_spawn_table_size,uv,p,weight)
            || abs(p.y)>VELOCITY_MERCATOR_MAX_LATITUDE
            || !sample_streamline(p,v)) continue;
#else
        vec4 raw = planar_velocity(u_velocity_values,uv);
        if (raw.a == 0.0) continue;
        vec2 v = raw.rg*u_decode.xy+u_decode.zw;
#endif
        // Count all displayed copies, but divide the budget over unique area.
        if (dot(v,v)>0.0) area += vec2(1.0,weight);
    }
    color = vec4(area/float(u_samples*u_samples),0.0,1.0);
}
