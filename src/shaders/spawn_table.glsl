uniform bool u_spawn_globe;
uniform mat4 u_spawn_matrix;
uniform vec4 u_spawn_plane;

// The two equations clip.xy = ndc * clip.w define a line in MapLibre's
// unit-sphere coordinates. Intersect it with the sphere instead of rejecting
// a whole interpolation patch whenever one of its corners lies in the sky.
bool globe_position(vec2 uv, out vec2 position) {
    vec2 ndc = vec2(2.0, -2.0) * uv + vec2(-1.0, 1.0);
    vec4 row0 = vec4(u_spawn_matrix[0][0], u_spawn_matrix[1][0], u_spawn_matrix[2][0], u_spawn_matrix[3][0]);
    vec4 row1 = vec4(u_spawn_matrix[0][1], u_spawn_matrix[1][1], u_spawn_matrix[2][1], u_spawn_matrix[3][1]);
    vec4 row3 = vec4(u_spawn_matrix[0][3], u_spawn_matrix[1][3], u_spawn_matrix[2][3], u_spawn_matrix[3][3]);
    vec4 a = row0 - ndc.x * row3;
    vec4 b = row1 - ndc.y * row3;
    vec3 direction = cross(a.xyz, b.xyz);
    float norm2 = dot(direction, direction);
    if (norm2 <= 0.0) return false;
    vec3 closest = cross(b.w * a.xyz - a.w * b.xyz, direction) / norm2;
    float remaining = 1.0 - dot(closest, closest);
    if (remaining < 0.0) return false;

    // The visible intersection maximises distance along the clipping normal.
    if (dot(direction, u_spawn_plane.xyz) < 0.0) direction = -direction;
    vec3 hit = closest + direction * sqrt(remaining / norm2);
    if (dot(u_spawn_plane, vec4(hit, 1.0)) < 0.0 ||
        dot(row3, vec4(hit, 1.0)) <= 0.0) return false;
    // MapLibre uses +Y north and +Z at Greenwich.
    position = vec2(atan(hit.x, hit.z), atan(hit.y, length(hit.xz)));
    return true;
}

// Maps a screen UV in [0, 1]^2 to a geographic position (longitude, latitude)
// in radians and a geometric acceptance weight (0 off-globe, 1 / n where a
// location shows on screen in n world copies), interpolating unit vectors from
// the coarse spawn table.
bool lookup_spawn_table(
    highp sampler2D spawn_table,
    ivec2 table_size,
    vec2 uv,
    out vec2 position,
    out float acceptance
) {
    if (u_spawn_globe) {
        acceptance = 1.0;
        return globe_position(uv, position);
    }
    ivec2 last = table_size - 1;
    // Cell centres are at integer table positions; the screen edges are half a
    // cell outside the outer centres. Extrapolate there rather than clamping,
    // which would put all particles of the outer half-cells on the outer
    // centres.
    vec2 table = uv * vec2(table_size) - 0.5;
    ivec2 base = clamp(ivec2(floor(table)), ivec2(0), max(last - 1, ivec2(0)));
    ivec2 next = min(base + 1, last);
    vec2 f = table - vec2(base);

    vec4 c00 = texelFetch(spawn_table, base, 0);
    vec4 c10 = texelFetch(spawn_table, ivec2(next.x, base.y), 0);
    vec4 c01 = texelFetch(spawn_table, ivec2(base.x, next.y), 0);
    vec4 c11 = texelFetch(spawn_table, next, 0);
    acceptance = min(min(c00.w, c10.w), min(c01.w, c11.w));
    if (acceptance <= 0.0) {
        position = vec2(0.0);
        return false;
    }

    vec3 x = mix(mix(c00.xyz, c10.xyz, f.x), mix(c01.xyz, c11.xyz, f.x), f.y);
    if (length(x) < 1e-6) {
        position = vec2(0.0);
        acceptance = 0.0;
        return false;
    }
    vec3 unit = normalize(x);
    // atan2 for the latitude stays accurate near the poles, unlike asin.
    position = vec2(atan(unit.y, unit.x), atan(unit.z, length(unit.xy)));
    return true;
}
