// Draws particles and sprites in geographic mode, as instanced quads.
//
// This is the body of the shader: it is assembled with `#version 300 es`,
// MapLibre's vertex shader prelude and its define (see geographic/programs.ts).

precision highp float;
precision highp int;

#include sphere;
#include particle_quad;

layout(location = 0) in vec2 a_position;
layout(location = 1) in vec4 particle_data;
layout(location = 2) in float particle_age;
// Start and end of the last step, equal if the particle was respawned. The
// start may lie beyond the antimeridian, to stay close to the end.
layout(location = 3) in vec4 particle_segment;

// Size of the viewport, in device pixels, like the particle size.
uniform vec2 u_viewport_size;
uniform float u_metres_per_pixel;

uniform bool u_do_rotate_particles;
// Draw the segment of the last step instead of a stamp at the position.
uniform bool u_draw_segments;
uniform float u_world_offset;

// Distance ahead used to find the direction of a particle on screen.
const float HEADING_DISTANCE_PIXELS = 4.0;
// Shorter segments do not give an accurate direction.
const float MIN_HEADING_LENGTH_PIXELS = 1.0;

void main() {
    vec2 start = u_draw_segments ? particle_segment.xy : particle_data.xy;
    vec2 end = u_draw_segments ? particle_segment.zw : particle_data.xy;
    vec2 particle_velocity = particle_data.zw;
    float size = compute_particle_size(particle_age);

    if (size <= 0.0 || (particle_velocity == vec2(0.0) && start == end)) {
        // Dormant particle: give all vertices the same position, so the
        // triangles are degenerate and nothing is drawn. Still draw the segment
        // of a particle that just moved to where there is no velocity.
        gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
        return;
    }

    vec2 offset = vec2(u_world_offset, 0.0);
    vec2 mercator = to_mercator(end);
    vec4 centre = projectTile(mercator + offset);

    vec2 direction = vec2(0.0, 1.0);
    float segment_length = 0.0;
    if (start != end) {
        vec4 tail = projectTile(to_mercator(start) + offset);
        // The start may be behind a pitched camera.
        if (tail.w > 0.0 && centre.w > 0.0) {
            vec2 delta = (centre.xy / centre.w - tail.xy / tail.w) * 0.5 * u_viewport_size;
            segment_length = length(delta);
            if (segment_length > 0.0) direction = delta / segment_length;
        }
    }
    if (u_do_rotate_particles && segment_length < MIN_HEADING_LENGTH_PIXELS &&
        particle_velocity != vec2(0.0)) {
        // Direction on screen: project a point a few pixels ahead along the
        // velocity. Mercator's derivative is exact, so this does not depend on
        // the accuracy of sin and cos at the point ahead.
        vec2 ahead_mercator = mercator + mercator_rate(end, normalize(particle_velocity))
            * (HEADING_DISTANCE_PIXELS * u_metres_per_pixel);
        vec4 ahead = projectTile(ahead_mercator + offset);
        vec2 delta = (ahead.xy / ahead.w - centre.xy / centre.w) * u_viewport_size;
        direction = length(delta) > 0.0 ? normalize(delta) : vec2(0.0, 1.0);
    }

    // Extrude the quad in pixels, so particles have the same size everywhere
    // on screen.
    vec2 corner = stretch_quad(a_position, size, direction, segment_length);
    gl_Position = centre + vec4(corner * 2.0 / u_viewport_size * centre.w, 0.0, 0.0);
}
