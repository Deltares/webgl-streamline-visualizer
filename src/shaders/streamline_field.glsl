// The field that particles follow. Without MULTI_GRID_FIELD, it is the regular
// grid of `u_velocity_values`; shaders for that common case then contain no
// curvilinear code, which takes long to compile. Without BLENDED_FIELD, it
// samples a single velocity field with zero time-interpolation overhead.
//
// Requires `is_missing_velocity`, `sample_velocity`, and `u_velocity_grid`
// (plus `u_velocity_values` when MULTI_GRID_FIELD is not defined).
#ifdef MULTI_GRID_FIELD
#define _MULTI_GRID_FIELD_
#endif
#ifdef BLENDED_FIELD
#define _BLENDED_GEO_FIELD_
#elif defined(MULTI_GRID_FIELD)
bool sample_streamline(vec2 p, out vec2 velocity) {
#ifdef COARSE_FIELD
    return sample_field_coarse(p, velocity);
#else
    return sample_field(p, velocity);
#endif
}

bool sample_streamline_on_edge(vec2 p, out vec2 velocity) {
    return sample_field_on_edge(p, velocity);
}

bool has_streamline(vec2 p) {
    vec2 velocity;
    return sample_streamline(p, velocity);
}
#else
bool sample_streamline(vec2 p, out vec2 velocity) {
    return sample_velocity(u_velocity_values, u_velocity_grid, p, velocity);
}

bool has_streamline(vec2 p) {
    return has_velocity(u_velocity_values, u_velocity_grid, p);
}
#endif
