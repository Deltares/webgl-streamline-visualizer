// Screen edges are visibility limits, not necessarily velocity-field edges.
// This pass works in clip coordinates (+Y north on an unrotated map).
uniform bool u_viewport_buffer;

#include viewport_helpers;

// Sample an upstream viewport edge bin from row 1 of the GPU binary sum tree
// in O(log N), then backtrack one upstream point outside the viewport.
bool spawn_upstream(inout uint state, inout vec2 position) {
    int side;
    int bin_in_side;
    if (!sample_perimeter_bin(state, 1, side, bin_in_side)) return false;
    vec2 normal = inward_normal(side);
    for (int attempt = 0; attempt < 2; ++attempt) {
        float t = (float(bin_in_side) + (attempt == 0 ? random_float(state) : 0.5)) /
            float(PERIMETER_BINS_PER_SIDE);
        vec2 edge = 2.0 * edge_point(side, t) - 1.0;
        vec2 uv = 0.5 + edge * vec2(0.5, -0.5);
        vec2 p;
        float acceptance;
        if (!lookup_spawn_table(u_spawn_table, u_spawn_table_size, uv, p, acceptance) ||
            abs(p.y) > MAX_MERCATOR_LATITUDE) continue;
        vec2 v = scaled_velocity(p);
        if (v == vec2(0.0)) continue;
        vec2 merc = to_mercator(p);
        vec2 screen;
        float offset;
        if (!viewport_projection_merc(merc, edge, screen, offset)) continue;
        vec2 rate = viewport_rate(p, merc, v, screen, offset);
        float flux = dot(rate, normal);
        if (flux <= 0.0) continue;

        // Backtrack by a fraction of a lifetime. Correct for the coarse
        // Mercator lookup's small offset from the requested screen edge.
        float max_delay = min(0.08 * u_max_age, VIEWPORT_MARGIN / length(rate));
        float corr = dot(screen - edge, normal) / flux;
        float lo = max(0.0, corr);
        float hi = min(0.15 * u_max_age, max_delay + corr);
        if (hi <= lo) continue;
        float frac = attempt == 0
            ? (0.001 + 0.999 * random_float(state))
            : (0.001 + 0.499 * random_float(state));
        float delay = mix(lo, hi, frac);
        vec2 seed = wrap_longitude(p - lonlat_rate(p, v * u_metres_per_clip_unit) * delay);
        if (abs(seed.y) > MAX_MERCATOR_LATITUDE || is_visible(seed)) continue;
        vec2 upstream = scaled_velocity(seed);
        if (upstream == vec2(0.0) || !approaching_viewport(seed, upstream)) continue;
        position = seed;
        return true;
    }
    return false;
}
