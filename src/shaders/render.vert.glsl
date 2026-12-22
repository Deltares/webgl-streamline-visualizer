#version 300 es
precision highp float;

#include particle_quad;

layout(location = 0) in vec2 a_position;
layout(location = 1) in vec4 particle_data;
layout(location = 2) in float particle_age;
// Start and end of the last step, equal if the particle was respawned.
layout(location = 3) in vec4 particle_segment;

uniform float u_aspect_ratio;

uniform bool u_do_rotate_particles;
// Draw the segment of the last step instead of a stamp at the position.
uniform bool u_draw_segments;

uniform vec2 u_bbox_scale;
uniform vec2 u_bbox_offset;

void main() {
    vec2 start = u_draw_segments ? particle_segment.xy : particle_data.xy;
    vec2 end = u_draw_segments ? particle_segment.zw : particle_data.xy;
    vec2 velocity = particle_data.zw;
    float size = compute_particle_size(particle_age);

    if (size <= 0.0 || (velocity == vec2(0.0) && start == end)) {
        // If the velocity is exactly zero, we are in a position where no
        // velocity has been defined. Return the same position for all vertices,
        // resulting in degenerate triangles that will not be rendered. Still
        // draw the segment of a particle that just moved there.
        gl_Position = vec4(0.0, 0.0, 0.0, 1.0);
        return;
    }

    // Measure in units of the clip space x-axis, in which the particle size is
    // defined, along both axes.
    vec2 to_clip = vec2(1.0, u_aspect_ratio);
    vec2 delta = (end - start) / to_clip;
    float segment_length = length(delta);
    vec2 direction = vec2(0.0, 1.0);
    if (segment_length > 0.1 * u_particle_size) {
        direction = delta / segment_length;
    } else if (u_do_rotate_particles && velocity != vec2(0.0)) {
        // Too short to give an accurate direction.
        direction = normalize(velocity / to_clip);
    } else if (segment_length > 0.0) {
        direction = delta / segment_length;
    }

    vec2 corner = stretch_quad(a_position, size, direction, segment_length);
    gl_Position = vec4(end + corner * to_clip, 0.0, 1.0);

    // Scale bounding box.
    gl_Position.xy = gl_Position.xy * u_bbox_scale + u_bbox_offset;
}
