#ifdef REGULAR_GRID_ONLY
bool sample_streamline(vec2 p, out vec2 velocity) {
    return sample_velocity(u_velocity_values, u_velocity_grid, p, velocity);
}

bool has_streamline(vec2 p) {
    return has_velocity(u_velocity_values, u_velocity_grid, p);
}
#else
// A zero slot count selects the regular CPU chunk or external texture.
bool sample_streamline(vec2 p, out vec2 velocity) {
    if (u_field_count == 0) return sample_velocity(u_velocity_values, u_velocity_grid, p, velocity);
#ifdef COARSE_FIELD
    return sample_field_coarse(p, velocity);
#else
    return sample_field(p, velocity);
#endif
}

bool has_streamline(vec2 p) {
    if (u_field_count == 0) return has_velocity(u_velocity_values, u_velocity_grid, p);
    vec2 velocity;
    return sample_streamline(p, velocity);
}
#endif
