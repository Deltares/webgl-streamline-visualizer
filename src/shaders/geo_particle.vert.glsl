// Propagates particles in geographic mode, with transform feedback.
//
// This is the body of the shader: it is assembled with `#version 300 es`,
// MapLibre's vertex shader prelude and its define (see geographic/programs.ts).

precision highp float;
precision highp int;

#include is_missing_velocity;
#include sample_velocity;
#include sphere;
#include spawn_table;
#include density;

uniform highp sampler2D u_velocity_values;
uniform VelocityGrid u_velocity_grid;

// Maps the screen to the sphere: unit vector in xyz, geometric acceptance in w.
uniform highp sampler2D u_spawn_table;
uniform ivec2 u_spawn_table_size;
// GPU-built importance pyramid of wet, visible screen cells (uint weights).
uniform highp usampler2D u_spawn_pyramid;
uniform int u_spawn_pyramid_size;
uniform int u_spawn_pyramid_levels;
uniform uint u_seed;

uniform float u_speed_factor;
uniform float u_speed_exponent;
// Metres per clip space unit in y at the view centre.
uniform float u_metres_per_clip_unit;

uniform float u_dt;
uniform float u_max_age;

// Range of world copies to test for visibility (Mercator only).
uniform int u_world_copy_min;
uniform int u_world_copy_max;

// Position (longitude, latitude) in radians, and velocity (east, north) in clip
// units per second, after the speed curve. Zero velocity means dormant.
in vec4 a_particle_data;
in float a_particle_age;

out vec4 v_new_particle_data;
out float v_new_particle_age;

const int MAX_SPAWN_ATTEMPTS = 8;
const float SPAWN_WEIGHT_SCALE = 120.0;

#include particle_random;

// Picks a wet, visible screen position by descending the GPU importance
// pyramid, then maps it to the sphere through the geometric spawn table and
// verifies velocity validity directly against `u_velocity_values`.
bool spawn(inout uint state, out vec2 position) {
    position = vec2(0.0);
    int top_level = u_spawn_pyramid_levels - 1;
    uint total = texelFetch(u_spawn_pyramid, ivec2(0), top_level).r;
    if (total == 0u) return false;

    float inv_size = 1.0 / float(u_spawn_pyramid_size);
    for (int attempt = 0; attempt < MAX_SPAWN_ATTEMPTS; attempt++) {
        ivec2 cell = ivec2(0);
        bool valid_path = true;
        for (int level = top_level - 1; level >= 0; level--) {
            ivec2 child = cell * 2;
            uint w00 = texelFetch(u_spawn_pyramid, child, level).r;
            uint w10 = texelFetch(u_spawn_pyramid, child + ivec2(1, 0), level).r;
            uint w01 = texelFetch(u_spawn_pyramid, child + ivec2(0, 1), level).r;
            uint w11 = texelFetch(u_spawn_pyramid, child + ivec2(1, 1), level).r;
            uint sum = w00 + w10 + w01 + w11;
            if (sum == 0u) {
                valid_path = false;
                break;
            }
            uint r = min(uint(random_float(state) * float(sum)), sum - 1u);
            if (r < w00) {
                cell = child;
            } else if (r < w00 + w10) {
                cell = child + ivec2(1, 0);
            } else if (r < w00 + w10 + w01) {
                cell = child + ivec2(0, 1);
            } else {
                cell = child + ivec2(1, 1);
            }
        }
        if (!valid_path) continue;

        vec2 uv = (vec2(cell) + vec2(random_float(state), random_float(state))) * inv_size;
        float acceptance;
        if (!lookup_spawn_table(u_spawn_table, u_spawn_table_size, uv, position, acceptance)) {
            continue;
        }
        if (abs(position.y) > MAX_MERCATOR_LATITUDE) continue;

        float cell_weight = float(texelFetch(u_spawn_pyramid, cell, 0).r) / SPAWN_WEIGHT_SCALE;
        if (acceptance < cell_weight && random_float(state) * cell_weight >= acceptance) {
            continue;
        }

        vec2 velocity;
        if (sample_velocity(u_velocity_values, u_velocity_grid, position, velocity) &&
            dot(velocity, velocity) > 0.0) {
            if (!u_adaptive_density || attempt == MAX_SPAWN_ATTEMPTS-1 ||
                random_float(state) < density_probability(uv)) return true;
        }
    }
    return false;
}

vec2 apply_speed_curve(vec2 velocity) {
    float speed = length(velocity);
    if (speed == 0.0) return vec2(0.0);
    vec2 direction = velocity / speed;
    if (u_speed_exponent == 0.0) {
        // Only use the direction and ignore the magnitude.
        return direction * u_speed_factor;
    }
    // Compress the speed: for exponents below 1, high speeds move closer
    // together.
    return direction * pow(speed, u_speed_exponent) * u_speed_factor;
}

// Returns the velocity in clip units per second after the speed curve, or zero
// where the field is missing.
vec2 scaled_velocity(vec2 position) {
    vec2 velocity;
    if (!sample_velocity(u_velocity_values, u_velocity_grid, position, velocity)) {
        return vec2(0.0);
    }
    return apply_speed_curve(velocity);
}

// Advances a position by one time step with the explicit midpoint method, so
// particles follow curved streamlines closely.
vec2 step_midpoint(vec2 position, vec2 velocity) {
    vec2 midpoint = position + lonlat_rate(position, velocity * u_metres_per_clip_unit) * (0.5 * u_dt);
    vec2 velocity_mid = scaled_velocity(midpoint);
    // Where the midpoint has no data, fall back to the start velocity.
    if (velocity_mid == vec2(0.0)) velocity_mid = velocity;
    return wrap_longitude(position + lonlat_rate(midpoint, velocity_mid * u_metres_per_clip_unit) * u_dt);
}

bool is_on_screen(vec4 clip) {
#ifdef GLOBE
    // Behind the horizon, MapLibre puts z beyond the far plane.
    return clip.w > 0.0 && all(lessThanEqual(abs(clip.xyz), vec3(clip.w)));
#else
    return clip.w > 0.0 && all(lessThanEqual(abs(clip.xy), vec2(clip.w)));
#endif
}

bool is_visible(vec2 position) {
    vec2 mercator = to_mercator(position);
    for (int copy = u_world_copy_min; copy <= u_world_copy_max; copy++) {
        if (is_on_screen(projectTile(mercator + vec2(float(copy), 0.0)))) return true;
    }
    return false;
}

#include grid_box;

bool outside_box(vec2 p) {
    // Row zero may be either north or south. Test the original half-open
    // cell range, matching the nearest-cell rule in sample_velocity.
    vec2 cell = velocity_grid_position(u_velocity_grid,p)+0.5;
    return (!u_velocity_grid.wraps && cell.x >= float(u_velocity_grid.size.x)) ||
        cell.y < 0.0 || cell.y >= float(u_velocity_grid.size.y);
}

// Local screen area per unit sphere area. The globe projection compresses
// both the edge and the entering strip near the horizon. Differentiate the
// perspective divide, then project its area vector onto the sphere normal.
float projected_area_scale(vec2 p) {
    if (!u_spawn_globe) {
        float c = cos(p.y);
        return 1.0/(c*c);
    }
    vec3 n = vec3(sin(p.x)*cos(p.y), sin(p.y), cos(p.x)*cos(p.y));
    vec4 clip = u_spawn_matrix*vec4(n,1.0);
    if (clip.w <= 0.0) return 0.0;
    mat4 rows = transpose(u_spawn_matrix);
    vec3 dx = (rows[0].xyz - (clip.x/clip.w)*rows[3].xyz)/clip.w;
    vec3 dy = (rows[1].xyz - (clip.y/clip.w)*rows[3].xyz)/clip.w;
    return abs(dot(cross(dx,dy),n));
}

float inflow_candidate(int side, vec2 uv, vec2 normal, float fraction, out vec2 endpoint) {
    if (side < 2 && u_velocity_grid.wraps) return 0.0;
    vec2 p = box_lonlat(u_velocity_grid,uv);
    if (abs(p.y) > MAX_MERCATOR_LATITUDE) return 0.0;
    vec2 v = apply_speed_curve(box_velocity(u_velocity_values,u_velocity_grid,uv));
    if (v == vec2(0.0)) return 0.0;
    float flux = dot(v,normal);
    if (flux <= 0.0) return 0.0;
    endpoint = wrap_longitude(p + lonlat_rate(p,v*u_metres_per_clip_unit)*(fraction*u_dt));
    if (abs(endpoint.y)>MAX_MERCATOR_LATITUDE || outside_box(endpoint) ||
        !is_visible(endpoint) || !has_velocity(u_velocity_values,u_velocity_grid,endpoint)) return 0.0;
    // Arc length per unit edge parameter in radians on the unit sphere.
    vec2 span = abs(u_velocity_grid.spacing)*vec2(u_velocity_grid.size);
    if (u_velocity_grid.crs == VELOCITY_CRS_MERCATOR) span *= cos(p.y)/MERCATOR_RADIUS;
    else span = radians(span)*vec2(cos(p.y),1.0);
    return flux*(side < 2 ? span.y : span.x)*projected_area_scale(endpoint);
}

float inflow_density_error(vec2 p) {
    vec2 mercator = to_mercator(p);
    float error = 0.0;
    float copies = 0.0;
    for (int copy=u_world_copy_min; copy<=u_world_copy_max; ++copy) {
        vec4 clip = projectTile(mercator+vec2(float(copy),0.0));
        if (!is_on_screen(clip)) continue;
        error += density_error(u_density,0.5 + clip.xy/clip.w*vec2(0.5,-0.5));
        copies += 1.0;
    }
    return error/max(copies,1.0);
}

#include inflow;
#include horizon;
#include viewport_buffer;

void main() {
    uint state = hash(uint(gl_VertexID) ^ hash(u_seed));

    vec2 position = a_particle_data.xy;
    vec2 velocity = a_particle_data.zw;

    bool buffer_active = u_spawn_globe && u_horizon_buffer;
    float distance_before = buffer_active ? horizon_distance(position) : 0.0;
    bool behind = buffer_active && distance_before < 0.0;
    bool visible = !behind && is_visible(position);
    bool do_spawn;
    float new_age;
    if (a_particle_age > u_max_age) {
        // Too old: start again at age 0.
        do_spawn = true;
        new_age = 0.0;
    } else if (velocity.x == 0.0 && velocity.y == 0.0) {
        // Dormant, or no velocity here. Use a random age, so that particles
        // respawned together do not all die together.
        do_spawn = true;
        new_age = random_float(state) * u_max_age;
    } else if (behind ? distance_before < hidden_limit() :
               (!visible && !(u_viewport_buffer && approaching_viewport(position,velocity)))) {
        // Off screen or behind the horizon.
        do_spawn = true;
        new_age = 0.0;
    } else {
        do_spawn = false;
        position = step_midpoint(position, velocity);
        new_age = a_particle_age + u_dt;
        if (buffer_active && distance_before > 0.0 && distance_before < 0.75*(1.0+u_spawn_plane.w)) {
            // The projected area of a surface patch shrinks to zero at the
            // limb. Thin outgoing trajectories in proportion to this loss.
            float after = horizon_distance(position);
            if (after < distance_before && random_float(state)*distance_before > max(after,0.0)) {
                do_spawn = true;
                new_age = 0.0;
            }
        }
        if (!do_spawn && u_inflow_seeding && outside_box(position)) {
            do_spawn = !seed_inflow(state,position);
            if (do_spawn) new_age = 0.0;
        } else if (!do_spawn && u_viewport_buffer && visible && !is_visible(position) &&
                   (!u_spawn_globe || horizon_distance(position)>=0.0) &&
                   has_velocity(u_velocity_values,u_velocity_grid,position)) {
            do_spawn = !spawn_upstream(state,position);
            if (do_spawn) new_age = 0.0;
        }
    }

    if (do_spawn && buffer_active && velocity != vec2(0.0) && spawn_behind_horizon(state,position)) {
        do_spawn = false;
        new_age = 0.0;
    }
    bool is_placed = do_spawn ? spawn(state, position) : true;

    // Particles that could not be placed, or left Web Mercator's latitude
    // range, stay dormant with zero velocity and are respawned next frame.
    vec2 new_velocity = vec2(0.0);
    if (is_placed && abs(position.y) <= MAX_MERCATOR_LATITUDE) {
        new_velocity = scaled_velocity(position);
    }

    v_new_particle_data = vec4(position, new_velocity);
    v_new_particle_age = new_age;
}
