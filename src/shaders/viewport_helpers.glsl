// Shared viewport projection helpers for viewportBuffer sampling and table builds.
const float VIEWPORT_MARGIN = 0.1; // 5% of the viewport per side

// Return the projection closest to the requested point, including world copies.
bool viewport_projection_merc(vec2 merc, vec2 target, out vec2 screen, out float offset) {
    float best = 1e20;
    for (int copy = u_world_copy_min; copy <= u_world_copy_max; ++copy) {
        vec4 clip = projectTile(merc + vec2(float(copy), 0.0));
#ifdef GLOBE
        if (clip.w <= 0.0 || abs(clip.z) > clip.w) continue;
#else
        if (clip.w <= 0.0) continue;
#endif
        vec2 xy = clip.xy / clip.w;
        vec2 diff = xy - target;
        float dist2 = dot(diff, diff);
        if (dist2 < best) {
            best = dist2;
            screen = xy;
            offset = float(copy);
        }
    }
    return best < 1e20;
}

// Project a short tangent step without wrapping across the antimeridian.
vec2 viewport_rate(vec2 p, vec2 merc, vec2 velocity, vec2 screen, float offset) {
    vec2 delta = mercator_rate(p, velocity * u_metres_per_clip_unit);
    vec4 next = projectTile(merc + vec2(offset, 0.0) + 0.01 * delta);
    return next.w > 0.0 ? (next.xy / next.w - screen) * 100.0 : vec2(0.0);
}

bool approaching_viewport(vec2 p, vec2 v) {
    vec2 merc = to_mercator(p);
    vec2 screen;
    float offset;
    if (!viewport_projection_merc(merc, vec2(0.0), screen, offset) ||
        any(greaterThan(abs(screen), vec2(1.0 + VIEWPORT_MARGIN)))) return false;
    vec2 rate = viewport_rate(p, merc, v, screen, offset);
    // At a corner the particle must approach both crossed edges.
    return (abs(screen.x) <= 1.0 || screen.x * rate.x < 0.0) &&
           (abs(screen.y) <= 1.0 || screen.y * rate.y < 0.0);
}
