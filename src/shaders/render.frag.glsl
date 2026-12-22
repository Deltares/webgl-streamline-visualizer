#version 300 es
precision highp float;

uniform sampler2D u_particle_texture;

in vec2 v_segment_position;
flat in float v_segment_length;

out vec4 color;

void main() {
    // Sweep the particle along its segment: sample its texture at the offset
    // from the closest point on the segment.
    vec2 offset = v_segment_position;
    offset.y -= clamp(offset.y, 0.0, v_segment_length);
    color = texture(u_particle_texture, 0.5 + vec2(offset.x, -offset.y));
}
