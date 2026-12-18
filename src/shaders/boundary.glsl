// Unit box with Y increasing northward. Sides are west, east, south, north.
vec2 inward_normal(int side) {
    if (side == 0) return vec2(1,0);
    if (side == 1) return vec2(-1,0);
    if (side == 2) return vec2(0,1);
    return vec2(0,-1);
}

vec2 edge_point(int side, float t) {
    return side < 2 ? vec2(float(side),t) : vec2(t,float(side-2));
}
