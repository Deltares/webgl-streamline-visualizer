#version 300 es
// The part of each density cell that has a velocity, in geographic mode.
precision highp float;
precision highp int;
#include is_missing_velocity;
#ifndef MULTI_GRID_FIELD
uniform highp sampler2D u_velocity_values;
#endif
#include sample_velocity;
#include spawn_table;
uniform VelocityGrid u_velocity_grid;
#include streamline_field;
uniform highp sampler2D u_spawn_table;
uniform ivec2 u_spawn_table_size;
uniform vec2 u_size;
uniform int u_samples;
out vec4 color;
void main() {
    vec2 area = vec2(0.0);
    for (int y=0; y<u_samples; ++y) for (int x=0; x<u_samples; ++x) {
        vec2 uv = (floor(gl_FragCoord.xy) + (vec2(x,y)+0.5)/float(u_samples)) / u_size;
        float weight;
        vec2 p, v;
        if (!lookup_spawn_table(u_spawn_table,u_spawn_table_size,uv,p,weight)
            || abs(p.y)>VELOCITY_MERCATOR_MAX_LATITUDE
            || !sample_streamline(p,v)) continue;
        // Count all displayed copies, but divide the budget over unique area.
        if (dot(v,v)>0.0) area += vec2(1.0,weight);
    }
    color = vec4(area/float(u_samples*u_samples),0.0,1.0);
}
