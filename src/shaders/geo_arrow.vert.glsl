// Draws static stream vector arrows on a world-anchored dyadic lattice in
// geographic mode, as instanced quads shaded by an SDF fragment shader.
//
// This is the body of the shader: it is assembled with `#version 300 es`,
// MapLibre's vertex shader prelude and its define (see geographic/programs.ts).

precision highp float;
precision highp int;

#include is_missing_velocity;
#include sample_velocity;
#include sphere;

// Static quad corner in [-1, 1]^2.
in vec2 a_corner;

uniform highp sampler2D u_velocity_values;
uniform VelocityGrid u_velocity_grid;
#ifdef BLENDED_FIELD
#define _BLENDED_ARROW_
#endif

uniform sampler2D u_colormap_texture;
uniform float u_colormap_start;
uniform float u_colormap_end;
uniform int u_use_uniform_color;
uniform vec4 u_uniform_color;
uniform float u_opacity;

// Dyadic lattice parameters for the current draw pass.
uniform ivec2 u_grid_origin;
uniform int u_grid_cols;
uniform float u_cell_size;
uniform float u_z_cont;
uniform int u_level_base;
uniform float u_globe_weight;
uniform float u_world_offset;

// Viewport and scale in drawing-buffer (device) pixels.
uniform vec2 u_viewport_size;
uniform float u_metres_per_pixel;
uniform float u_pixel_ratio;

// Arrow geometry (in device pixels) and speed mapping.
uniform float u_min_length;
uniform float u_max_length;
uniform float u_stroke_width;
uniform float u_head_scale;
uniform float u_halo_width;
uniform float u_min_speed;
uniform float u_max_speed;
uniform float u_speed_exponent;
uniform int u_calm_style;

out vec2 v_local_px;
flat out vec4 v_color;
flat out float v_fade_opacity;
flat out float v_length;
flat out float v_stroke_half_width;
flat out float v_head_length;
flat out float v_head_half_width;

// Distance ahead (in device pixels) used to project the flow heading onto the
// screen.
const float HEADING_DISTANCE_PIXELS = 4.0;

// Counts trailing zero bits in a 32-bit unsigned integer (GLSL ES 3.00).
int count_trailing_zeros(uint m) {
    if (m == 0u) return 31;
    int n = 0;
    if ((m & 0x0000FFFFu) == 0u) { n += 16; m >>= 16u; }
    if ((m & 0x000000FFu) == 0u) { n += 8;  m >>= 8u;  }
    if ((m & 0x0000000Fu) == 0u) { n += 4;  m >>= 4u;  }
    if ((m & 0x00000003u) == 0u) { n += 2;  m >>= 2u;  }
    if ((m & 0x00000001u) == 0u) { n += 1; }
    return n;
}

void emit_degenerate() {
    gl_Position = vec4(0.0, 0.0, 0.0, 1.0);
    v_local_px = vec2(0.0);
    v_color = vec4(0.0);
    v_fade_opacity = 0.0;
    v_length = 0.0;
    v_stroke_half_width = 0.0;
    v_head_length = 0.0;
    v_head_half_width = 0.0;
}

void main() {
    int col = gl_InstanceID % u_grid_cols;
    int row = gl_InstanceID / u_grid_cols;
    int ix = u_grid_origin.x + col;
    int iy = u_grid_origin.y + row;

    vec2 mercator = vec2(float(ix), float(iy)) * u_cell_size;
    float lon = (mercator.x - 0.5) * 2.0 * PI;
    float lat = atan(sinh(PI * (1.0 - 2.0 * mercator.y)));
    vec2 lonlat = vec2(lon, lat);

    // Unified pan-invariant zoom refinement, isotropic globe polar thinning,
    // and Globe <-> Mercator morph fade.
    int r = count_trailing_zeros(uint(ix) | uint(iy));
    float cos_lat = max(cos(lat), 1e-4);
    float z_local = u_z_cont + u_globe_weight * log2(cos_lat);
    float fade = clamp(z_local - float(u_level_base - r), 0.0, 1.0);
    if (fade <= 0.001) {
        emit_degenerate();
        return;
    }

    vec2 offset = vec2(u_world_offset, 0.0);
    vec4 centre = projectTile(mercator + offset);
#ifdef GLOBE
    if (centre.w <= 0.0 || abs(centre.z) > centre.w) {
        emit_degenerate();
        return;
    }
#else
    if (centre.w <= 0.0) {
        emit_degenerate();
        return;
    }
#endif

    vec2 ndc = centre.xy / centre.w;
    float max_half_extent = 0.75 * max(u_max_length, u_stroke_width * 2.0) + u_halo_width + 4.0;
    vec2 ndc_margin = (max_half_extent * 2.0) / u_viewport_size;
    if (any(greaterThan(abs(ndc), vec2(1.0) + ndc_margin))) {
        emit_degenerate();
        return;
    }

    vec2 velocity;
#ifdef BLENDED_FIELD
    if (!sample_streamline(lonlat, velocity)) {
#else
    if (!sample_velocity(u_velocity_values, u_velocity_grid, lonlat, velocity)) {
#endif
        emit_degenerate();
        return;
    }

    float speed = length(velocity);
    bool is_calm = speed < u_min_speed;
    if (is_calm && u_calm_style == 0) {
        emit_degenerate();
        return;
    }

    vec4 arrow_color;
    if (u_use_uniform_color == 1) {
        arrow_color = u_uniform_color;
    } else {
        float cm_span = max(u_colormap_end - u_colormap_start, 1e-6);
        float cm_t = clamp((speed - u_colormap_start) / cm_span, 0.0, 1.0);
        arrow_color = vec4(texture(u_colormap_texture, vec2(cm_t, 0.5)).rgb, 1.0);
    }

    float fade_opacity = u_opacity * fade;
    arrow_color.a *= fade_opacity;
    if (arrow_color.a <= 0.001) {
        emit_degenerate();
        return;
    }

    float pad = u_halo_width + 2.0;
    float half_width;
    float half_height;
    vec2 direction = vec2(0.0, 1.0);

    if (is_calm) {
        // Calm dot: signalled to the fragment shader with v_length < 0.
        float dot_radius = max(0.75 * u_stroke_width, 1.5 * u_pixel_ratio) * mix(0.4, 1.0, fade);
        v_length = -1.0;
        v_stroke_half_width = dot_radius;
        v_head_length = 0.0;
        v_head_half_width = 0.0;
        half_width = dot_radius + pad;
        half_height = dot_radius + pad;
    } else {
        // Compute screen-space heading by projecting a small step along the
        // geographic flow direction, with a backward fallback near the globe limb.
        vec2 unit_vel = velocity / speed;
        float step_metres = HEADING_DISTANCE_PIXELS * u_metres_per_pixel;
        vec2 mercator_step = mercator_rate(lonlat, unit_vel) * step_metres;
        vec4 ahead = projectTile(mercator + mercator_step + offset);
        bool ahead_valid = ahead.w > 0.0;
#ifdef GLOBE
        ahead_valid = ahead_valid && abs(ahead.z) <= ahead.w;
#endif
        vec2 delta = vec2(0.0);
        if (ahead_valid) {
            delta = (ahead.xy / ahead.w - ndc) * u_viewport_size;
        } else {
            vec4 behind = projectTile(mercator - mercator_step + offset);
            bool behind_valid = behind.w > 0.0;
#ifdef GLOBE
            behind_valid = behind_valid && abs(behind.z) <= behind.w;
#endif
            if (behind_valid) {
                delta = (ndc - behind.xy / behind.w) * u_viewport_size;
            }
        }
        float delta_len = length(delta);
        if (delta_len > 1e-4) {
            direction = delta / delta_len;
        } else {
            emit_degenerate();
            return;
        }

        float speed_span = max(u_max_speed - u_min_speed, 1e-6);
        float speed_t = clamp((speed - u_min_speed) / speed_span, 0.0, 1.0);
        float curved_t = (speed_t <= 0.0 || u_speed_exponent == 1.0)
            ? speed_t
            : pow(speed_t, u_speed_exponent);

        float length_scale = mix(0.4, 1.0, fade);
        float arrow_length = mix(u_min_length, u_max_length, curved_t) * length_scale;
        if (arrow_length <= 0.001) {
            emit_degenerate();
            return;
        }
        float stroke_half = 0.5 * u_stroke_width;
        float head_length = 0.0;
        float head_half_width = 0.0;
        if (u_head_scale > 0.0) {
            // Avoid clamp(x, minVal, maxVal) where minVal could exceed maxVal
            // on short fading-in arrows (undefined in GLSL ES 3.00).
            head_length = min(
                max(arrow_length * u_head_scale, u_stroke_width * 1.5),
                arrow_length * 0.65
            );
            head_half_width = max(head_length * 0.55, u_stroke_width * 1.15);
        }

        v_length = arrow_length;
        v_stroke_half_width = stroke_half;
        v_head_length = head_length;
        v_head_half_width = head_half_width;

        half_width = max(head_half_width, stroke_half) + pad;
        half_height = 0.5 * arrow_length + pad;
    }

    vec2 local_px = a_corner * vec2(half_width, half_height);
    v_local_px = local_px;
    v_color = arrow_color;
    v_fade_opacity = fade_opacity;

    mat2 rotation = mat2(vec2(-direction.y, direction.x), direction);
    vec2 screen_px = rotation * local_px;
    gl_Position = centre + vec4(screen_px * 2.0 / u_viewport_size * centre.w, 0.0, 0.0);
}
