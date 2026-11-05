#version 300 es
precision highp float;
precision highp int;

#include is_missing_velocity;
#include sample_velocity;
#include sample_curvilinear;
#include sample_field;

uniform sampler2D u_colormap_texture;
uniform highp sampler2D u_velocity_values;
#define COARSE_FIELD
uniform VelocityGrid u_velocity_grid;
#include streamline_field;

uniform float u_colormap_start;
uniform float u_colormap_end;

in vec2 v_lonlat;

out vec4 color;

#include geo_boundary_overlay;

void main() {
    vec2 lonlat = geographic_position();
    if (geographic_boundary(lonlat, color)) {
        // RGB colormap samples are opaque and cleared pixels transparent.
        // Mark boundaries with intermediate alpha to keep them above trails.
        color.a = 0.5;
        return;
    }
    vec2 velocity;
    if (!sample_streamline(lonlat, velocity)) {
        discard;
    }
    float speed = length(velocity);

    vec2 colormap_coords = vec2(
        clamp((speed - u_colormap_start) / (u_colormap_end - u_colormap_start), 0.0, 1.0),
        0.0
    );
    color = texture(u_colormap_texture, colormap_coords);
}
