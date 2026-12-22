// Samples the velocity field: up to two fields in priority order, each regular
// or curvilinear, with fallback where the first one is missing.
//
// Requires `is_missing_velocity`, `sample_velocity` and `sample_curvilinear` to
// be included first. Samplers cannot be indexed dynamically, so the slots are
// spelled out; see `MAX_NESTED_FIELDS` in src/geographic/velocity-field.ts.

const int FIELD_KIND_REGULAR = 0;
const int FIELD_KIND_CURVILINEAR = 1;

struct VelocityFieldSlot {
    // FIELD_KIND_REGULAR or FIELD_KIND_CURVILINEAR.
    int kind;
    VelocityGrid regular;
    CurvilinearGrid curvilinear;
};

uniform int u_field_count;
uniform VelocityFieldSlot u_field_0;
uniform VelocityFieldSlot u_field_1;
uniform highp sampler2D u_field_values_0;
uniform highp sampler2D u_field_values_1;
uniform highp sampler2D u_field_lookup_0;
uniform highp sampler2D u_field_lookup_1;
uniform highp sampler2D u_field_corners_0;
uniform highp sampler2D u_field_corners_1;

// Samples the field at (longitude, latitude) in radians.
bool sample_field(vec2 lonlat, out vec2 velocity) {
    bool isValid = u_field_0.kind == FIELD_KIND_REGULAR
        ? sample_velocity(u_field_values_0, u_field_0.regular, lonlat, velocity)
        : sample_curvilinear(u_field_values_0, u_field_lookup_0, u_field_corners_0, u_field_0.curvilinear, curvilinear_local_position(u_field_0.curvilinear, lonlat), velocity);
    if (isValid || u_field_count < 2) return isValid;
    return u_field_1.kind == FIELD_KIND_REGULAR
        ? sample_velocity(u_field_values_1, u_field_1.regular, lonlat, velocity)
        : sample_curvilinear(u_field_values_1, u_field_lookup_1, u_field_corners_1, u_field_1.curvilinear, curvilinear_local_position(u_field_1.curvilinear, lonlat), velocity);
}

// As sample_field, but cheap enough for every fragment of the composite.
bool sample_field_coarse(vec2 lonlat, out vec2 velocity) {
    bool isValid = u_field_0.kind == FIELD_KIND_REGULAR
        ? sample_velocity(u_field_values_0, u_field_0.regular, lonlat, velocity)
        : sample_curvilinear_coarse(u_field_values_0, u_field_lookup_0, u_field_0.curvilinear, curvilinear_local_position(u_field_0.curvilinear, lonlat), velocity);
    if (isValid || u_field_count < 2) return isValid;
    return u_field_1.kind == FIELD_KIND_REGULAR
        ? sample_velocity(u_field_values_1, u_field_1.regular, lonlat, velocity)
        : sample_curvilinear_coarse(u_field_values_1, u_field_lookup_1, u_field_1.curvilinear, curvilinear_local_position(u_field_1.curvilinear, lonlat), velocity);
}

// Sampling on the edge of the domain, for inflow seeding and the boundary
// overlay. Regular grids are half-open and float32 positions round either way,
// so an edge position can lie just outside the grid it belongs to. These take
// the grid's outermost cell there. They never look further inwards, so an edge
// cell without a value stays missing.

// How far outside a grid a position may round to, in radians: about 60 m.
const float FIELD_EDGE_TOLERANCE = 1.0e-5;

bool sample_velocity_on_edge(highp sampler2D values, VelocityGrid grid, vec2 lonlat, out vec2 velocity) {
    velocity = vec2(0.0);
    vec2 size = vec2(grid.size);
    // In cells from the grid's edge.
    vec2 cell = velocity_grid_position(grid, lonlat) + 0.5;
    vec2 tolerance = vec2(FIELD_EDGE_TOLERANCE);
    float period = 360.0;
    if (grid.crs == VELOCITY_CRS_MERCATOR) {
        // Mercator stretches latitudes.
        tolerance *= MERCATOR_RADIUS / vec2(1.0, max(cos(lonlat.y), 0.05));
        period = 2.0 * SAMPLE_VELOCITY_PI * MERCATOR_RADIUS;
    } else {
        tolerance = degrees(tolerance);
    }
    tolerance /= abs(grid.spacing);
    if (!grid.wraps) {
        // Just west of the grid is a whole turn to its east.
        float turn = period / grid.spacing.x;
        if (cell.x > 0.5 * (size.x + turn)) cell.x -= turn;
    }
    vec2 snapped = clamp(cell, vec2(0.0), size);
    if (any(greaterThan(abs(cell - snapped), tolerance))) return false;
    ivec2 nearest = min(ivec2(floor(snapped)), grid.size - 1);
    return interpolate_velocity(values, grid, snapped - 0.5, nearest, velocity);
}

bool sample_curvilinear_on_edge(
    sampler2D values,
    sampler2D lookup,
    sampler2D corners,
    CurvilinearGrid grid,
    vec2 lonlat,
    out vec2 velocity
) {
    velocity = vec2(0.0);
    vec2 local = curvilinear_local_position(grid, lonlat);
    if (!curvilinear_snap(grid, degrees(FIELD_EDGE_TOLERANCE), local)) return false;
    return sample_curvilinear(values, lookup, corners, grid, local, velocity);
}

bool sample_curvilinear_coarse_on_edge(
    sampler2D values,
    sampler2D lookup,
    CurvilinearGrid grid,
    vec2 lonlat,
    out vec2 velocity
) {
    velocity = vec2(0.0);
    vec2 local = curvilinear_local_position(grid, lonlat);
    if (!curvilinear_snap(grid, degrees(FIELD_EDGE_TOLERANCE), local)) return false;
    // The bounds lie between two texels; take the centre of the inner one.
    vec2 half_texel = 0.5 / grid.lookup_scale;
    local = clamp(local, half_texel, grid.extent - half_texel);
    return sample_curvilinear_coarse(values, lookup, grid, local, velocity);
}

bool sample_field_on_edge(vec2 lonlat, out vec2 velocity) {
    bool isValid = u_field_0.kind == FIELD_KIND_REGULAR
        ? sample_velocity_on_edge(u_field_values_0, u_field_0.regular, lonlat, velocity)
        : sample_curvilinear_on_edge(u_field_values_0, u_field_lookup_0, u_field_corners_0, u_field_0.curvilinear, lonlat, velocity);
    if (isValid || u_field_count < 2) return isValid;
    return u_field_1.kind == FIELD_KIND_REGULAR
        ? sample_velocity_on_edge(u_field_values_1, u_field_1.regular, lonlat, velocity)
        : sample_curvilinear_on_edge(u_field_values_1, u_field_lookup_1, u_field_corners_1, u_field_1.curvilinear, lonlat, velocity);
}

bool sample_field_coarse_on_edge(vec2 lonlat, out vec2 velocity) {
    bool isValid = u_field_0.kind == FIELD_KIND_REGULAR
        ? sample_velocity_on_edge(u_field_values_0, u_field_0.regular, lonlat, velocity)
        : sample_curvilinear_coarse_on_edge(u_field_values_0, u_field_lookup_0, u_field_0.curvilinear, lonlat, velocity);
    if (isValid || u_field_count < 2) return isValid;
    return u_field_1.kind == FIELD_KIND_REGULAR
        ? sample_velocity_on_edge(u_field_values_1, u_field_1.regular, lonlat, velocity)
        : sample_curvilinear_coarse_on_edge(u_field_values_1, u_field_lookup_1, u_field_1.curvilinear, lonlat, velocity);
}
