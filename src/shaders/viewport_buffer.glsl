// Screen edges are visibility limits, not necessarily velocity-field edges.
// This pass works in clip coordinates (+Y north on an unrotated map).
uniform bool u_viewport_buffer;
const float VIEWPORT_MARGIN = 0.1; // 5% of the viewport per side

// Return the projection closest to the requested point, including world copies.
bool viewport_projection(vec2 p, vec2 target, out vec2 screen, out float offset) {
    vec2 merc = to_mercator(p);
    float best = 1e20;
    for (int copy=u_world_copy_min; copy<=u_world_copy_max; ++copy) {
        vec4 clip = projectTile(merc+vec2(float(copy),0.0));
#ifdef GLOBE
        if (clip.w<=0.0 || abs(clip.z)>clip.w) continue;
#else
        if (clip.w<=0.0) continue;
#endif
        vec2 xy = clip.xy/clip.w;
        float dist = length(xy-target);
        if (dist<best) {
            best = dist;
            screen = xy;
            offset = float(copy);
        }
    }
    return best<1e20;
}

// Project a short tangent step without wrapping across the antimeridian.
vec2 viewport_rate(vec2 p, vec2 velocity, vec2 screen, float offset) {
    vec2 delta = mercator_rate(p,velocity*u_metres_per_clip_unit);
    vec4 next = projectTile(to_mercator(p)+vec2(offset,0.0)+0.01*delta);
    return next.w>0.0 ? (next.xy/next.w-screen)*100.0 : vec2(0.0);
}

bool approaching_viewport(vec2 p, vec2 v) {
    vec2 screen;
    float offset;
    if (!viewport_projection(p,vec2(0.0),screen,offset) ||
        any(greaterThan(abs(screen),vec2(1.0+VIEWPORT_MARGIN)))) return false;
    vec2 rate = viewport_rate(p,v,screen,offset);
    // At a corner the particle must approach both crossed edges.
    return (abs(screen.x)<=1.0 || screen.x*rate.x<0.0) &&
           (abs(screen.y)<=1.0 || screen.y*rate.y<0.0);
}

// Sample projected inward flux. Equal length sides in clip space already
// account for viewport aspect ratio through the projected velocity.
bool spawn_upstream(inout uint state, inout vec2 position) {
    float total = 0.0;
    const int strata = 6;
    for (int i=0; i<4*strata; ++i) {
        int side = i%4;
        float t = (float(i/4)+random_float(state))/float(strata);
        vec2 edge = 2.0*edge_point(side,t)-1.0;
        vec2 uv = 0.5+edge*vec2(0.5,-0.5);
        vec2 p;
        float acceptance;
        if (!lookup_spawn_table(u_spawn_table,u_spawn_table_size,uv,p,acceptance) ||
            abs(p.y)>MAX_MERCATOR_LATITUDE) continue;
        vec2 v = scaled_velocity(p);
        if (v==vec2(0.0)) continue;
        vec2 screen;
        float offset;
        if (!viewport_projection(p,edge,screen,offset)) continue;
        vec2 rate = viewport_rate(p,v,screen,offset);
        vec2 normal = inward_normal(side);
        float flux = dot(rate,normal);
        if (flux<=0.0) continue;

        // Backtrack by a fraction of a lifetime. Correct for the coarse
        // Mercator lookup's small offset from the requested screen edge.
        float delay = random_float(state)*min(0.08*u_max_age,VIEWPORT_MARGIN/length(rate));
        delay += dot(screen-edge,normal)/flux;
        if (delay<=0.0 || delay>0.15*u_max_age) continue;
        vec2 seed = wrap_longitude(p-lonlat_rate(p,v*u_metres_per_clip_unit)*delay);
        if (abs(seed.y)>MAX_MERCATOR_LATITUDE || is_visible(seed)) continue;
        vec2 upstream = scaled_velocity(seed);
        if (upstream==vec2(0.0) || !approaching_viewport(seed,upstream)) continue;
        float weight = flux*acceptance;
        if (u_adaptive_density) weight *= clamp(1.0+density_error(u_density,uv),0.0,2.0);
        total += weight;
        if (random_float(state)*total<weight) position = seed;
    }
    return total>0.0;
}
