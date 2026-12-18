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

#include boundary_overlay;
#include grid_box;

void main() {
    if (u_boundary_overlay) {
        vec2 uv = box_uv(u_velocity_grid,v_lonlat);
        int side = boundary_side(uv,u_velocity_grid.wraps);
        if (side >= 0) {
            vec2 edge = edge_point(side,side < 2 ? uv.y : uv.x);
            if (abs(box_lonlat(u_velocity_grid,edge).y) <= VELOCITY_MERCATOR_MAX_LATITUDE) {
                color = boundary_color(side,box_velocity(u_velocity_values,u_velocity_grid,edge));
                return;
            }
        }
    }
    vec4 particle_color;
    if (u_style == 2 || u_style == 4) {
        // The trail texture has the size of the drawing buffer.
        particle_color = texelFetch(u_particle_texture, ivec2(gl_FragCoord.xy), 0);
        if (particle_color.a == 0.0) {
            discard;
        }
        if (u_style == 4) {
            if (!has_velocity(u_velocity_values, u_velocity_grid, v_lonlat)) {
                discard;
            }
            color = composite_style(vec4(0.0), particle_color);
            return;
        }
    }

    vec2 velocity;
    if (!sample_velocity(u_velocity_values, u_velocity_grid, v_lonlat, velocity)) {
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
