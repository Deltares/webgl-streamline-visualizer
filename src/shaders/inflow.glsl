#include boundary;
#include perimeter_sample;
uniform bool u_inflow_seeding;

// Sample an inflow edge bin from the GPU binary sum tree in O(log N) and place
// the exiting particle in the corresponding inward entry strip.
bool seed_inflow(inout uint state, inout vec2 position) {
    int side;
    int bin_in_side;
    if (!sample_perimeter_bin(state, 0, side, bin_in_side)) return false;
    vec2 normal = inward_normal(side);
    bool placed = false;
    vec2 endpoint;
    for (int attempt = 0; attempt < 2; ++attempt) {
        float t = (float(bin_in_side) + (attempt == 0 ? random_float(state) : 0.5)) /
            float(PERIMETER_BINS_PER_SIDE);
        float fraction = max(random_float(state), 1e-4);
        if (inflow_endpoint(side, edge_point(side, t), normal, fraction, endpoint)) {
            placed = true;
            break;
        }
    }
    if (!placed) return false;
    position = endpoint;
    if (!u_adaptive_density) return true;
    // Reject after selection: re-normalising over crowded candidates would
    // otherwise force every exit back into an already saturated inlet.
    float error = inflow_density_error(position);
    return random_float(state) < clamp(1.0 + error, 0.0, 1.0);
}
