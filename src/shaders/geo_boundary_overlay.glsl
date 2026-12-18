#include boundary_overlay;
#include grid_box;

uniform bool u_flat_mercator;

vec2 geographic_position() {
    if (!u_flat_mercator) return v_lonlat;
    return vec2(v_lonlat.x, atan(sinh(SAMPLE_VELOCITY_PI * (1.0 - 2.0 * v_lonlat.y))));
}

bool geographic_boundary(vec2 lonlat, out vec4 overlay) {
    if (!u_boundary_overlay) return false;
    vec2 uv = box_uv(u_velocity_grid, lonlat);
    int side = boundary_side(uv, u_velocity_grid.wraps);
    if (side < 0) return false;
    vec2 edge = edge_point(side, side < 2 ? uv.y : uv.x);
    if (abs(box_lonlat(u_velocity_grid, edge).y) > VELOCITY_MERCATOR_MAX_LATITUDE) return false;
    overlay = boundary_color(side, box_velocity(u_velocity_values, u_velocity_grid, edge));
    return true;
}
