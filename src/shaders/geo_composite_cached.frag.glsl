#version 300 es
precision highp float;

uniform int u_style;
uniform float u_particle_opacity;
uniform vec3 u_particle_color;

uniform sampler2D u_magnitude_texture;
uniform sampler2D u_particle_texture;
uniform vec2 u_output_size;

out vec4 color;

#include composite_style;

void main() {
    ivec2 pixel = ivec2(gl_FragCoord.xy);
    vec4 magnitude_color = texelFetch(u_magnitude_texture, pixel, 0);
    if (magnitude_color.a == 0.0) {
        discard;
    }
    // Intermediate alpha identifies an opaque boundary in the magnitude cache.
    if (magnitude_color.a < 1.0) {
        color = vec4(magnitude_color.rgb, 1.0);
        return;
    }
    vec4 particle_color = texture(u_particle_texture, gl_FragCoord.xy / u_output_size);
    color = composite_style(magnitude_color, particle_color);
}
