// The quad of a particle, stretched along the segment that it moved.
uniform float u_particle_size;
uniform float u_max_age;
uniform float u_growth_rate;

// Position in the frame of the segment, in particle sizes: y runs along the
// segment from its start at 0 to its end at v_segment_length.
out vec2 v_segment_position;
flat out float v_segment_length;

float compute_particle_size(float age) {
    const float shrink_time = 0.1;
    // Grow up to the particle size, until the last 100 ms, in which we shrink
    // down to 0 again to make vanishing particles seem more natural.
    float shrink_start_age = u_max_age - shrink_time;
    if (age > shrink_start_age) {
        float start_size = min(shrink_start_age * u_growth_rate * u_particle_size, u_particle_size);
        float shrink_factor = 1.0 - (age - shrink_start_age) / shrink_time;
        return start_size * shrink_factor;
    }
    return min(age * u_growth_rate * u_particle_size, u_particle_size);
}

// Returns the offset of a quad corner from the end of the segment. The
// direction has unit length; all lengths have the same unit on both axes.
vec2 stretch_quad(vec2 corner, float size, vec2 direction, float segment_length) {
    v_segment_length = segment_length / size;
    v_segment_position = corner + vec2(0.0, corner.y > 0.0 ? v_segment_length : 0.0);
    // Take the direction as the local y-axis, and the vector perpendicular to
    // it as the local x-axis.
    mat2 transformation = mat2(vec2(-direction.y, direction.x), direction);
    return transformation * (size * (v_segment_position - vec2(0.0, v_segment_length)));
}
