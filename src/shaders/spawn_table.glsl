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
