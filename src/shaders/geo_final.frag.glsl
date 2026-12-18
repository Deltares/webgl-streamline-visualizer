#version 300 es
precision highp float;
precision highp int;

#include is_missing_velocity;
#include sample_velocity;

uniform int u_style;
uniform float u_particle_opacity;
uniform vec3 u_particle_color;

uniform sampler2D u_particle_texture;
uniform sampler2D u_colormap_texture;
uniform highp sampler2D u_velocity_values;
uniform VelocityGrid u_velocity_grid;

uniform float u_colormap_start;
uniform float u_colormap_end;

in vec2 v_lonlat;

out vec4 color;

#include composite_style;

#include geo_boundary_overlay;

void main() {
    vec2 lonlat = geographic_position();
    if (geographic_boundary(lonlat, color)) return;
    vec4 particle_color;
    if (u_style == 2 || u_style == 4) {
        // The trail texture has the size of the drawing buffer.
        particle_color = texelFetch(u_particle_texture, ivec2(gl_FragCoord.xy), 0);
        if (particle_color.a == 0.0) {
            discard;
        }
        if (u_style == 4) {
            if (!has_velocity(u_velocity_values, u_velocity_grid, lonlat)) {
                discard;
            }
            color = composite_style(vec4(0.0), particle_color);
            return;
        }
    }

    vec2 velocity;
    if (!sample_velocity(u_velocity_values, u_velocity_grid, lonlat, velocity)) {
        discard;
    }
    float speed = length(velocity);

    vec2 colormap_coords = vec2(
        clamp((speed - u_colormap_start) / (u_colormap_end - u_colormap_start), 0.0, 1.0),
        0.0
    );
    vec4 magnitude_color = texture(u_colormap_texture, colormap_coords);

    if (u_style != 2) {
        // The trail texture has the size of the drawing buffer.
        particle_color = texelFetch(u_particle_texture, ivec2(gl_FragCoord.xy), 0);
    }

    color = composite_style(magnitude_color, particle_color);
}
