// The field that particles follow. Without MULTI_GRID_FIELD, it is the regular
// grid of `u_velocity_values`; shaders for that common case then contain no
// curvilinear code, which takes long to compile.
//
// Requires `is_missing_velocity`, `sample_velocity`, and the uniforms
// `u_velocity_values` and `u_velocity_grid`.
#ifdef MULTI_GRID_FIELD
#include sample_curvilinear;
#include sample_field;

bool sample_streamline(vec2 p, out vec2 velocity) {
#ifdef COARSE_FIELD
    return sample_field_coarse(p, velocity);
#else
    return sample_field(p, velocity);
#endif
}

// As sample_streamline, for a position on the edge of the domain.
bool sample_streamline_on_edge(vec2 p, out vec2 velocity) {
#ifdef COARSE_FIELD
    return sample_field_coarse_on_edge(p, velocity);
#else
    return sample_field_on_edge(p, velocity);
#endif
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
