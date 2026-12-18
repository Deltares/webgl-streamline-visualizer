#include boundary_overlay;
#include grid_box;

bool geographic_boundary(out vec4 overlay) {
    if (!u_boundary_overlay) return false;
    vec2 uv = box_uv(u_velocity_grid, v_lonlat);
    int side = boundary_side(uv, u_velocity_grid.wraps);
    if (side < 0) return false;
    vec2 edge = edge_point(side, side < 2 ? uv.y : uv.x);
    if (abs(box_lonlat(u_velocity_grid, edge).y) > VELOCITY_MERCATOR_MAX_LATITUDE) return false;
    overlay = boundary_color(side, box_velocity(u_velocity_values, u_velocity_grid, edge));
    return true;
}
