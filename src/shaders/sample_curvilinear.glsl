const float MISSING_FLOAT_THRESHOLD = -1.0e38;
// Samples a curvilinear velocity grid at a geographic position.
//
// Requires `sample_velocity` to be included first. Mirrors
// `CurvilinearVelocityField.sample` in
// src/geographic/curvilinear-velocity-field.ts; keep both in step.
//
// Three textures describe the grid:
// - values: RG32F (u, v) per cell, in the grid's native order;
// - corners: RG32F (longitude, latitude) per cell, in degrees relative to
//   `origin`, which keeps float32 precision for cells of tens of metres;
// - lookup: RG32F (column, row) on a regular lon/lat raster. A negative value
//   -1 - x means the texel lies just outside the mesh, and x is a nearby cell;
//   values below MISSING_FLOAT_THRESHOLD mean nothing is near.

const int CURVILINEAR_MAX_WALK_STEPS = 8;
const int CURVILINEAR_NEWTON_STEPS = 3;
// Square of a change in the fractions, 1e-4 of a cell.
const float CURVILINEAR_CONVERGED = 1.0e-8;
// The largest number of quads to jump in one walk step, along each axis.
const float CURVILINEAR_MAX_JUMP = 16.0;
// Float32 positions are a few µ° apart, about 1 % of the smallest cells.
const float CURVILINEAR_FRACTION_SLACK = 2.0e-3;
// Offsets of the lookup texels to walk from: the position's own, then others to
// retry from when that walk fails.
const int CURVILINEAR_NUM_SEEDS = 9;
const ivec2 CURVILINEAR_SEEDS[CURVILINEAR_NUM_SEEDS] = ivec2[CURVILINEAR_NUM_SEEDS](
    ivec2(0, 0),
    ivec2(2, 0), ivec2(-2, 0), ivec2(0, 2), ivec2(0, -2),
    ivec2(2, 2), ivec2(-2, 2), ivec2(2, -2), ivec2(-2, -2)
);

struct CurvilinearGrid {
    // Number of columns and rows.
    ivec2 size;
    // (west, south) of the cell centres, in degrees; the origin of `corners`.
    vec2 origin;
    // (east, north) relative to `origin`, in degrees.
    vec2 extent;
    // Position of the lookup texture's lower left corner relative to `origin`.
    vec2 lookup_origin;
    // Lookup texels per degree.
    vec2 lookup_scale;
    // Lookup texels per side.
    ivec2 lookup_size;
};

// Returns (longitude, latitude) in degrees relative to the grid's origin.
vec2 curvilinear_local_position(CurvilinearGrid grid, vec2 lonlat) {
    vec2 local = degrees(lonlat) - grid.origin;
    // Bring the longitude to the grid's side of the antimeridian. Measuring
    // from the centre and subtracting whole turns keeps the precision that a
    // modulo of values around 180 would lose.
    float centred = local.x - 0.5 * grid.extent.x;
    local.x = centred - 360.0 * round(centred / 360.0) + 0.5 * grid.extent.x;
    return local;
}

// Moves a position on the grid's bounds, or beyond them by a rounding error,
// onto the grid. Returns false if it is further away than `tolerance` (degrees).
bool curvilinear_snap(CurvilinearGrid grid, float tolerance, inout vec2 local) {
    vec2 snapped = clamp(local, vec2(0.0), grid.extent);
    bool is_near = all(lessThanEqual(abs(local - snapped), vec2(tolerance)));
    local = snapped;
    return is_near;
}

bool curvilinear_is_in_lookup(CurvilinearGrid grid, ivec2 texel) {
    return all(greaterThanEqual(texel, ivec2(0))) && all(lessThan(texel, grid.lookup_size));
}

// Walks from a seed in the lookup texture to the quad holding a position: Newton
// steps within a quad, then on to the quad the fractions point to. Returns false
// if the walk ends at the grid's edge or at a quad without coordinates.
//
// Far outside a quad of a narrow, curved strip, the fractions can point off the
// strip. If `follows_strip`, the walk then tries a step along each axis alone.
bool curvilinear_walk(
    sampler2D corners,
    CurvilinearGrid grid,
    vec2 local,
    vec2 seed,
    bool follows_strip,
    out ivec2 quad,
    out vec2 f
) {
    if (seed.x < 0.0) seed = -1.0 - seed;

    ivec2 last = grid.size - 2;
    quad = clamp(ivec2(floor(seed)), ivec2(0), last);
    f = clamp(seed - vec2(quad), 0.0, 1.0);

    ivec2 previous = quad;
    ivec2 other = quad;
    int turns = 0;
    for (int walk = 0; walk < CURVILINEAR_MAX_WALK_STEPS; walk++) {
        vec2 a = texelFetch(corners, quad, 0).rg;
        vec2 b = texelFetch(corners, quad + ivec2(1, 0), 0).rg;
        vec2 c = texelFetch(corners, quad + ivec2(0, 1), 0).rg;
        vec2 d = texelFetch(corners, quad + ivec2(1, 1), 0).rg;
        // Cells without coordinates have neither.
        if (min(min(a.x, b.x), min(c.x, d.x)) < MISSING_FLOAT_THRESHOLD) {
            if (!follows_strip || turns == 2) return false;
            if (turns == 1) {
                quad = other;
            } else {
                // A step along one axis has no other way to go.
                if (any(equal(quad, previous))) return false;
                other = ivec2(quad.x, previous.y);
                quad.x = previous.x;
            }
            turns++;
            continue;
        }
        turns = 0;
        vec2 q = local - a;
        b -= a;
        c -= a;
        d -= a;
        for (int step = 0; step < CURVILINEAR_NEWTON_STEPS; step++) {
            vec2 error = f.x * (1.0 - f.y) * b + (1.0 - f.x) * f.y * c + f.x * f.y * d - q;
            // Partial derivatives along f.x and f.y. Their determinant is in
            // square degrees, about 1e-10 for cells of 1 m, so there is no other
            // safe lower limit than zero.
            vec2 along_x = (1.0 - f.y) * b + f.y * (d - c);
            vec2 along_y = (1.0 - f.x) * c + f.x * (d - b);
            float determinant = along_x.x * along_y.y - along_x.y * along_y.x;
            if (determinant == 0.0) return false;
            vec2 change = vec2(
                error.x * along_y.y - error.y * along_y.x,
                along_x.x * error.y - along_x.y * error.x
            ) / determinant;
            f -= change;
            // Convergence is quadratic, so the next step would be far smaller.
            if (dot(change, change) < CURVILINEAR_CONVERGED) break;
        }
        if (all(greaterThanEqual(f, vec2(-CURVILINEAR_FRACTION_SLACK)))
            && all(lessThanEqual(f, vec2(1.0 + CURVILINEAR_FRACTION_SLACK)))) {
            f = clamp(f, 0.0, 1.0);
            return true;
        }
        // Fractions outside 0..1 say how many quads away the position is.
        ivec2 next = clamp(
            quad + ivec2(clamp(floor(f), -CURVILINEAR_MAX_JUMP, CURVILINEAR_MAX_JUMP)),
            ivec2(0),
            last
        );
        if (next == quad) return false;
        previous = quad;
        quad = next;
        f = vec2(0.5);
    }
    return false;
}

// Finds the quad holding a position. Near a coast, a walk can run into a quad
// without coordinates while the position lies just beyond it; the seeds of the
// surrounding texels then reach it from another side.
//
// Every texel that touches the mesh has a seed, so a position whose own texel
// has none is outside the mesh, and needs no retries.
bool curvilinear_locate(
    sampler2D lookup,
    sampler2D corners,
    CurvilinearGrid grid,
    vec2 local,
    out ivec2 quad,
    out vec2 f
) {
    quad = ivec2(0);
    f = vec2(0.0);
    ivec2 centre = ivec2(floor((local - grid.lookup_origin) * grid.lookup_scale));
    for (int i = 0; i < CURVILINEAR_NUM_SEEDS; i++) {
        ivec2 texel = centre + CURVILINEAR_SEEDS[i];
        bool has_seed = curvilinear_is_in_lookup(grid, texel);
        vec2 seed;
        if (has_seed) {
            seed = texelFetch(lookup, texel, 0).rg;
            has_seed = seed.x >= MISSING_FLOAT_THRESHOLD;
        }
        if (!has_seed) {
            if (i == 0) return false;
            continue;
        }
        // Following strips from every seed finds hardly more, at a higher cost.
        if (curvilinear_walk(corners, grid, local, seed, i == 0, quad, f)) return true;
    }
    return false;
}

bool curvilinear_read_value(sampler2D values, ivec2 cell, out vec2 value) {
    value = texelFetch(values, cell, 0).rg;
    return value.x >= MISSING_FLOAT_THRESHOLD && value.y >= MISSING_FLOAT_THRESHOLD;
}

// Interpolates a quad's values. Missing if the nearest corner is; otherwise
// missing corners are left out and the weights renormalised.
bool curvilinear_interpolate(sampler2D values, ivec2 quad, vec2 f, out vec2 velocity) {
    velocity = vec2(0.0);
    // The nearest corner starts the sum; only the other three are left to read.
    bvec2 is_high = greaterThanEqual(f, vec2(0.5));
    ivec2 near = quad + ivec2(is_high);
    ivec2 far = quad + ivec2(not(is_high));
    vec2 v;
    if (!curvilinear_read_value(values, near, v)) return false;
    vec2 w_near = mix(1.0 - f, f, is_high);
    vec2 w_far = 1.0 - w_near;

    float w = w_near.x * w_near.y;
    vec2 sum = w * v;
    float weight_sum = w;
    w = w_far.x * w_near.y;
    if (curvilinear_read_value(values, ivec2(far.x, near.y), v)) { sum += w * v; weight_sum += w; }
    w = w_near.x * w_far.y;
    if (curvilinear_read_value(values, ivec2(near.x, far.y), v)) { sum += w * v; weight_sum += w; }
    w = w_far.x * w_far.y;
    if (curvilinear_read_value(values, far, v)) { sum += w * v; weight_sum += w; }

    velocity = sum / weight_sum;
    return true;
}

// Samples the velocity at a position from curvilinear_local_position, inverting
// the bilinear map exactly. For particles: a few lookups each.
bool sample_curvilinear(
    sampler2D values,
    sampler2D lookup,
    sampler2D corners,
    CurvilinearGrid grid,
    vec2 local,
    out vec2 velocity
) {
    velocity = vec2(0.0);
    ivec2 quad;
    vec2 f;
    if (!curvilinear_locate(lookup, corners, grid, local, quad, f)) return false;
    return curvilinear_interpolate(values, quad, f, velocity);
}

// Finds the quad and fractions from the lookup texture alone, without Newton
// inversion. Shared between single-field and blended coarse sampling.
bool curvilinear_locate_coarse(
    sampler2D lookup,
    CurvilinearGrid grid,
    vec2 local,
    out ivec2 quad,
    out vec2 f
) {
    quad = ivec2(0);
    f = vec2(0.0);
    vec2 raster = (local - grid.lookup_origin) * grid.lookup_scale;
    ivec2 texel = ivec2(floor(raster));
    if (!curvilinear_is_in_lookup(grid, texel)) return false;
    vec2 seed = texelFetch(lookup, texel, 0).rg;
    // Texels outside the mesh are missing: this is what cuts off the domain.
    if (seed.x < 0.0) return false;

    // Interpolate between texel centres where all four lie inside the mesh. The
    // texel read above is one of them.
    vec2 centred = raster - 0.5;
    ivec2 base = clamp(ivec2(floor(centred)), ivec2(0), grid.lookup_size - 2);
    vec2 t = centred - vec2(base);
    ivec2 far = 2 * base + 1 - texel;
    vec2 seed_x = texelFetch(lookup, ivec2(far.x, texel.y), 0).rg;
    vec2 seed_y = texelFetch(lookup, ivec2(texel.x, far.y), 0).rg;
    vec2 seed_xy = texelFetch(lookup, far, 0).rg;
    if (min(seed_x.x, min(seed_y.x, seed_xy.x)) >= 0.0) {
        vec2 w = mix(t, 1.0 - t, equal(texel, base + 1));
        seed = mix(mix(seed, seed_x, w.x), mix(seed_y, seed_xy, w.x), w.y);
    }

    quad = clamp(ivec2(floor(seed)), ivec2(0), grid.size - 2);
    f = clamp(seed - vec2(quad), 0.0, 1.0);
    return true;
}

// As sample_curvilinear, from the lookup texture alone, without the inversion.
// For fragments: this runs millions of times, and only colours the background.
// (column, row) then interpolates linearly over each quad's two triangles, as
// Tempo's field shader does.
bool sample_curvilinear_coarse(
    sampler2D values,
    sampler2D lookup,
    CurvilinearGrid grid,
    vec2 local,
    out vec2 velocity
) {
    velocity = vec2(0.0);
    ivec2 quad;
    vec2 f;
    if (!curvilinear_locate_coarse(lookup, grid, local, quad, f)) return false;
    return curvilinear_interpolate(values, quad, f, velocity);
}
