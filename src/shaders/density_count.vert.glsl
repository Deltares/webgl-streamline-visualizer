precision highp float;
precision highp int;
#ifdef GEOGRAPHIC
#include sphere;
uniform float u_world_offset;
#endif
layout(location=0) in vec4 a_particle_data;
flat out int channel;
void main() {
    gl_PointSize = 1.0;
    channel = gl_VertexID % 4;
    vec2 p = a_particle_data.xy;
#ifdef GEOGRAPHIC
    gl_Position = projectTile(to_mercator(p) + vec2(u_world_offset, 0.0));
#else
    gl_Position = vec4(p, 0.0, 1.0);
#endif
    // Store rows top down, matching the spawn table and velocity image.
    gl_Position.y *= -1.0;
    if (all(equal(a_particle_data.zw, vec2(0.0)))) gl_Position = vec4(2.0,2.0,0.0,1.0);
}
