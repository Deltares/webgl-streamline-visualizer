#include boundary;
uniform bool u_inflow_seeding;

// Stratify perimeter samples across all four sides. Weighted reservoir sampling
// selects one valid endpoint without a CPU readback or a list of particles.
bool seed_inflow(inout uint state, inout vec2 position) {
    float total = 0.0;
    // More strata reduce the bias from normalising a small random sample
    // when the velocity varies sharply along an edge.
    const int strata = 12;
    for (int i=0; i<4*strata; ++i) {
        int side = i%4;
        float t = (float(i/4) + random_float(state))/float(strata);
        vec2 endpoint;
        float weight = inflow_candidate(side,edge_point(side,t),inward_normal(side),
                                        random_float(state),endpoint);
        if (weight <= 0.0) continue;
        total += weight;
        if (random_float(state)*total < weight) position = endpoint;
    }
    if (total <= 0.0) return false;
    if (!u_adaptive_density) return true;
    // Reject after selection: re-normalising over crowded candidates would
    // otherwise force every exit back into an already saturated inlet.
    float error = inflow_density_error(position);
    return random_float(state) < clamp(1.0 + error, 0.0, 1.0);
}
