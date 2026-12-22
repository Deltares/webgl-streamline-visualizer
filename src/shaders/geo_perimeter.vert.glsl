// Evaluates perimeter bin weights for geographic inflow seeding (mode 0) and
// upstream viewport buffering (mode 1). Assembled with MapLibre's prelude.

precision highp float;
precision highp int;

#include is_missing_velocity;
#include sample_velocity;
#ifndef REGULAR_GRID_ONLY
#include sample_curvilinear;
#include sample_field;
#endif
#include sphere;
#include spawn_table;
#include density;
#include boundary;

uniform highp sampler2D u_velocity_values;
uniform VelocityGrid u_velocity_grid;
#include streamline_field;
#include grid_box;
uniform highp sampler2D u_spawn_table;
uniform ivec2 u_spawn_table_size;

uniform float u_speed_factor;
uniform float u_speed_exponent;
uniform float u_metres_per_clip_unit;
uniform float u_max_age;

uniform int u_world_copy_min;
uniform int u_world_copy_max;
// 0 = dataset box inflow seeding, 1 = viewport upstream buffer.
uniform int u_perimeter_mode;

const int PERIMETER_BINS = 512;
const int PERIMETER_BINS_PER_SIDE = 128;

flat out highp uint v_weight_bits;

vec2 apply_speed_curve(vec2 velocity) {
    float speed = length(velocity);
    if (speed == 0.0) return vec2(0.0);
    vec2 direction = velocity / speed;
    if (u_speed_exponent == 0.0) {
        return direction * u_speed_factor;
    }
    return direction * pow(speed, u_speed_exponent) * u_speed_factor;
}

vec2 scaled_velocity(vec2 position) {
    vec2 velocity;
    if (!sample_streamline(position, velocity)) {
        return vec2(0.0);
    }
    return apply_speed_curve(velocity);
}

bool is_on_screen(vec4 clip) {
#ifdef GLOBE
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

bool outside_box(vec2 p) {
    vec2 cell = velocity_grid_position(u_velocity_grid, p) + 0.5;
    return (!u_velocity_grid.wraps && cell.x >= float(u_velocity_grid.size.x)) ||
        cell.y < 0.0 || cell.y >= float(u_velocity_grid.size.y);
}

// Local screen area per unit sphere area without transposing u_spawn_matrix.
float projected_area_scale(vec2 p) {
    if (!u_spawn_globe) {
        float c = cos(p.y);
        return 1.0 / (c * c);
    }
    vec3 n = vec3(sin(p.x) * cos(p.y), sin(p.y), cos(p.x) * cos(p.y));
    vec4 clip = u_spawn_matrix * vec4(n, 1.0);
    if (clip.w <= 0.0) return 0.0;
    vec3 row0 = vec3(u_spawn_matrix[0][0], u_spawn_matrix[1][0], u_spawn_matrix[2][0]);
    vec3 row1 = vec3(u_spawn_matrix[0][1], u_spawn_matrix[1][1], u_spawn_matrix[2][1]);
    vec3 row3 = vec3(u_spawn_matrix[0][3], u_spawn_matrix[1][3], u_spawn_matrix[2][3]);
    vec3 dx = (row0 - (clip.x / clip.w) * row3) / clip.w;
    vec3 dy = (row1 - (clip.y / clip.w) * row3) / clip.w;
    return abs(dot(cross(dx, dy), n));
}

#include viewport_helpers;

float compute_inflow_weight(int side, float t) {
    if (side < 2 && u_velocity_grid.wraps) return 0.0;
    vec2 uv = edge_point(side, t);
    vec2 p = box_lonlat(u_velocity_grid, uv);
    if (abs(p.y) > MAX_MERCATOR_LATITUDE) return 0.0;
    vec2 v = apply_speed_curve(box_velocity(u_velocity_values, u_velocity_grid, uv));
    if (v == vec2(0.0)) return 0.0;
    float flux = dot(v, inward_normal(side));
    if (flux <= 0.0) return 0.0;

    vec2 rate = lonlat_rate(p, v * u_metres_per_clip_unit);
    vec2 cell_rad = u_velocity_grid.crs == VELOCITY_CRS_MERCATOR
        ? abs(u_velocity_grid.spacing) / MERCATOR_RADIUS
        : radians(abs(u_velocity_grid.spacing));
    float lat_rad = u_velocity_grid.crs == VELOCITY_CRS_MERCATOR
        ? cell_rad.y * cos(p.y)
        : cell_rad.y;
    float cell_limit = 0.25 * min(
        cell_rad.x / max(abs(rate.x), 1e-12),
        lat_rad / max(abs(rate.y), 1e-12)
    );
    float speed_rad = length(rate);
    float probe_dt = min(max(0.01, 1e-5 / max(speed_rad, 1e-12)), cell_limit);
    vec2 probe = wrap_longitude(p + rate * probe_dt);
    if (abs(probe.y) > MAX_MERCATOR_LATITUDE || outside_box(probe) ||
        !is_visible(probe) || !has_streamline(probe)) {
        return 0.0;
    }

    vec2 span = abs(u_velocity_grid.spacing) * vec2(u_velocity_grid.size);
    if (u_velocity_grid.crs == VELOCITY_CRS_MERCATOR) span *= cos(p.y) / MERCATOR_RADIUS;
    else span = radians(span) * vec2(cos(p.y), 1.0);
    float w = flux * (side < 2 ? span.y : span.x) * projected_area_scale(probe);
    return (w > 0.0 && !isnan(w) && !isinf(w)) ? w : 0.0;
}

float compute_viewport_weight(int side, float t) {
    vec2 edge = 2.0 * edge_point(side, t) - 1.0;
    vec2 uv = 0.5 + edge * vec2(0.5, -0.5);
    vec2 p;
    float acceptance;
    if (!lookup_spawn_table(u_spawn_table, u_spawn_table_size, uv, p, acceptance) ||
        abs(p.y) > MAX_MERCATOR_LATITUDE) {
        return 0.0;
    }
    vec2 v = scaled_velocity(p);
    if (v == vec2(0.0)) return 0.0;
    vec2 merc = to_mercator(p);
    vec2 screen;
    float offset;
    if (!viewport_projection_merc(merc, edge, screen, offset)) return 0.0;
    vec2 rate = viewport_rate(p, merc, v, screen, offset);
    vec2 normal = inward_normal(side);
    float flux = dot(rate, normal);
    if (flux <= 0.0) return 0.0;

    float max_delay = min(0.08 * u_max_age, VIEWPORT_MARGIN / length(rate));
    float corr = dot(screen - edge, normal) / flux;
    float lo = max(0.0, corr);
    float hi = min(0.15 * u_max_age, max_delay + corr);
    if (hi <= lo) return 0.0;

    // Verify velocity data actually extends upstream outside the viewport.
    vec2 step_rate = lonlat_rate(p, v * u_metres_per_clip_unit);
    bool has_upstream = false;
    float probes[3] = float[3](0.5, 0.2, 0.8);
    for (int i = 0; i < 3; ++i) {
        float delay = mix(lo, hi, probes[i]);
        vec2 seed = wrap_longitude(p - step_rate * delay);
        if (abs(seed.y) <= MAX_MERCATOR_LATITUDE && !is_visible(seed)) {
            vec2 upstream = scaled_velocity(seed);
            if (upstream != vec2(0.0) && approaching_viewport(seed, upstream)) {
                has_upstream = true;
                break;
            }
        }
    }
    if (!has_upstream) return 0.0;

    float weight = flux * acceptance;
    if (u_adaptive_density) {
        weight *= clamp(1.0 + density_error(u_density, uv), 0.0, 2.0);
    }
    return (weight > 0.0 && !isnan(weight) && !isinf(weight)) ? weight : 0.0;
}

void main() {
    int bin = gl_VertexID;
    int side = bin / PERIMETER_BINS_PER_SIDE;
    int k = bin - side * PERIMETER_BINS_PER_SIDE;
    float t = (float(k) + 0.5) / float(PERIMETER_BINS_PER_SIDE);
    float weight = u_perimeter_mode == 0
        ? compute_inflow_weight(side, t)
        : compute_viewport_weight(side, t);
    v_weight_bits = floatBitsToUint(weight);
    gl_PointSize = 1.0;
    gl_Position = vec4((float(bin) + 0.5) / float(PERIMETER_BINS) * 2.0 - 1.0, 0.0, 0.0, 1.0);
}
