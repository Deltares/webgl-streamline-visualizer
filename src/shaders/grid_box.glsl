// Convert between the grid's native coordinates and lon/lat radians.
vec2 box_lonlat(VelocityGrid grid, vec2 uv) {
    if (grid.spacing.y < 0.0) uv.y = 1.0-uv.y;
    vec2 xy = grid.origin + (uv*vec2(grid.size)-0.5)*grid.spacing;
    if (grid.crs == VELOCITY_CRS_LONLAT) return radians(xy);
    return vec2(xy.x/MERCATOR_RADIUS,atan(sinh(xy.y/MERCATOR_RADIUS)));
}

vec2 box_uv(VelocityGrid grid, vec2 p) {
    vec2 uv = (velocity_grid_position(grid,p)+0.5)/vec2(grid.size);
    if (grid.spacing.y < 0.0) uv.y = 1.0-uv.y;
    return uv;
}

vec2 box_velocity(highp sampler2D values, VelocityGrid grid, vec2 uv) {
    if (grid.spacing.y < 0.0) uv.y = 1.0-uv.y;
    ivec2 cell = clamp(ivec2(uv*vec2(grid.size)),ivec2(0),grid.size-1);
    vec2 v;
    if (!fetch_velocity(values,grid,cell,v)) return vec2(0.0);
    return v;
}
