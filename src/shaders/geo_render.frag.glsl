#version 300 es
precision highp float;

uniform sampler2D u_particle_texture;

uniform bool u_points;
flat in vec3 v_point;
in vec2 v_tex_coord;

out vec4 color;

void main() {
    vec2 uv = v_tex_coord;
    if (u_points) {
        uv = (gl_FragCoord.xy - v_point.xy) / v_point.z + 0.5;
        if (any(lessThan(uv, vec2(0.0))) || any(greaterThanEqual(uv, vec2(1.0)))) discard;
    }
    color = texture(u_particle_texture, uv);
}
