// Active box grid for dataset bounds, inflow seeding, and boundary overlay.
// Matches nearest-in-time validity when blending two distinct regular grids.
VelocityGrid active_box_grid() {
#if !defined(MULTI_GRID_FIELD) && defined(BLENDED_FIELD)
    if (u_velocity_blend < 0.5) return u_velocity_grid;
    return u_velocity_grid_to;
#else
    return u_velocity_grid;
#endif
}

// Convert between the grid's native coordinates and lon/lat radians.
vec2 box_lonlat(VelocityGrid grid, vec2 uv) {
    if (grid.spacing.y < 0.0) uv.y = 1.0-uv.y;
    vec2 xy = grid.origin + (uv*vec2(grid.size)-0.5)*grid.spacing;
    if (grid.crs == VELOCITY_CRS_LONLAT) return radians(xy);
    return vec2(xy.x/MERCATOR_RADIUS,atan(sinh(xy.y/MERCATOR_RADIUS)));
}

vec2 box_uv(VelocityGrid grid, vec2 p) {
    vec2 uv = (velocity_grid_position(grid,p)+0.5)/vec2(grid.size);
    if (!grid.wraps) {
        // Move the periodic branch cut to the antipode of the box centre so
        // float rounding along the western edge stays slightly negative
        // instead of wrapping past the eastern edge.
        float period = grid.crs == VELOCITY_CRS_MERCATOR
            ? 2.0 * SAMPLE_VELOCITY_PI * MERCATOR_RADIUS
            : 360.0;
        float period_uv = period / (abs(grid.spacing.x) * float(grid.size.x));
        float half_gap = max(0.0, 0.5 * (period_uv - 1.0));
        if (uv.x > 1.0 + half_gap) uv.x -= period_uv;
    }
    if (grid.spacing.y < 0.0) uv.y = 1.0-uv.y;
    return uv;
}

// Returns the velocity at a point on the edge of the box, or zero if missing.
#ifdef BLENDED_FIELD
#define _BLENDED_GEO_BOX_
#else
vec2 box_velocity(VelocityGrid grid, vec2 uv) {
#ifdef MULTI_GRID_FIELD
    vec2 velocity;
    if (!sample_streamline_on_edge(box_lonlat(grid, uv), velocity)) return vec2(0.0);
    return velocity;
#else
    if (grid.spacing.y < 0.0) uv.y = 1.0-uv.y;
    ivec2 cell = clamp(ivec2(uv*vec2(grid.size)),ivec2(0),grid.size-1);
    vec2 v;
    if (!fetch_velocity(u_velocity_values,grid,cell,v)) return vec2(0.0);
    return v;
#endif
}
#endif
