#include boundary;
uniform bool u_boundary_overlay;

// Measure distance in pixels so the line follows zoom and globe curvature.
int boundary_side(vec2 uv, bool wraps) {
    vec2 px = min(uv,1.0-uv) / max(fwidth(uv),vec2(1e-10));
    if (wraps) px.x = 1e10;
    float edge_px = min(px.x,px.y);
    if (edge_px < -1.0 || edge_px > 3.0) return -1;
    if (px.x < px.y) return uv.x < 0.5 ? 0 : 1;
    return uv.y < 0.5 ? 2 : 3;
}

vec4 boundary_color(int side, vec2 velocity) {
    float flux = dot(velocity,inward_normal(side));
    if (flux > 0.0) return vec4(0.0,0.88,0.35,1.0);
    if (flux < 0.0) return vec4(1.0,0.12,0.12,1.0);
    return vec4(0.55,0.55,0.55,1.0);
}
