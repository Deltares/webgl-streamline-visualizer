#version 300 es
precision highp float;

uniform vec4 u_halo_color;
uniform float u_halo_width;

in vec2 v_local_px;
flat in vec4 v_color;
flat in float v_fade_opacity;
flat in float v_length;
flat in float v_stroke_half_width;
flat in float v_head_length;
flat in float v_head_half_width;

out vec4 color;

// Exact signed distance to a line segment from a to b.
float sd_segment(vec2 p, vec2 a, vec2 b) {
    vec2 pa = p - a;
    vec2 ba = b - a;
    float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
    return length(pa - ba * h);
}

// Exact signed distance to an isosceles triangle with apex at (0, 0) and base
// spanning (-q.x, q.y) .. (+q.x, q.y), where q.x > 0 and q.y > 0.
float sd_triangle_isosceles(vec2 p, vec2 q) {
    p.x = abs(p.x);
    vec2 a = p - q * clamp(dot(p, q) / dot(q, q), 0.0, 1.0);
    vec2 b = p - q * vec2(clamp(p.x / q.x, 0.0, 1.0), 1.0);
    float s = -sign(q.y);
    vec2 d = min(
        vec2(dot(a, a), s * (p.x * q.y - p.y * q.x)),
        vec2(dot(b, b), s * (p.y - q.y))
    );
    return -sqrt(d.x) * sign(d.y);
}

void main() {
    float d;
    if (v_length < 0.0) {
        // Calm dot.
        d = length(v_local_px) - v_stroke_half_width;
    } else {
        float half_len = 0.5 * v_length;
        float y_tip = half_len;
        float y_tail = -half_len;
        float y_base = y_tip - v_head_length;

        // Rounded shaft extending from tail into the base of the arrowhead so
        // there is no seam where they meet.
        float r = v_stroke_half_width;
        bool has_head = v_head_length > 1e-4 && v_head_half_width > 1e-4;
        float shaft_start = min(y_tail + r, has_head ? y_base : 0.0);
        float shaft_end = has_head
            ? min(y_base + 0.5 * r, y_tip - r)
            : max(y_tip - r, shaft_start);
        float d_shaft = sd_segment(v_local_px, vec2(0.0, shaft_start), vec2(0.0, shaft_end)) - r;

        if (has_head) {
            vec2 p_tri = vec2(v_local_px.x, y_tip - v_local_px.y);
            float d_head = sd_triangle_isosceles(p_tri, vec2(v_head_half_width, v_head_length));
            d = min(d_shaft, d_head);
        } else {
            d = d_shaft;
        }
    }

    // Smooth 1.5-device-pixel anti-aliasing edge.
    const float aa = 0.75;
    float fill_cov = 1.0 - smoothstep(-aa, aa, d);

    if (u_halo_width <= 0.0) {
        float out_a = v_color.a * fill_cov;
        if (out_a <= 0.001) discard;
        color = vec4(v_color.rgb, out_a);
        return;
    }

    float halo_cov = 1.0 - smoothstep(u_halo_width - aa, u_halo_width + aa, d);
    float fill_a = v_color.a * fill_cov;
    float halo_a = u_halo_color.a * v_fade_opacity * halo_cov;
    float out_a = fill_a + halo_a * (1.0 - fill_a);
    if (out_a <= 0.001) discard;

    vec3 out_rgb = (v_color.rgb * fill_a + u_halo_color.rgb * halo_a * (1.0 - fill_a)) / out_a;
    color = vec4(out_rgb, out_a);
}
