#version 300 es
precision highp float;
precision highp int;

uniform sampler2D u_velocity_texture;

uniform float u_speed_factor;
uniform float u_speed_exponent;

uniform float u_aspect_ratio;
uniform vec2 u_scale_in;
uniform vec2 u_offset_in;

uniform float u_dt;

uniform float u_max_age;

in vec4 a_particle_data;
in float a_particle_age;

out vec4 v_new_particle_data;
out float v_new_particle_age;

#include is_missing_velocity;
#include density;
#include particle_random;

vec2 get_clip_space_velocity(vec2 pos) {
    // Position is in clip space, but should be transformed to texture
    // coordinates. Because the velocity texture was loaded from an image, it is
    // vertically flipped, so the v texture coordinate is inverted.
    vec2 pos_texture = vec2(
        0.5 + 0.5 * pos.x,
        0.5 - 0.5 * pos.y
    );
    vec4 velocity_raw = texture(u_velocity_texture, pos_texture);

    // Set missing velocities to zero.
    if (is_missing_velocity(velocity_raw)) {
        return vec2(0.0, 0.0);
    }

    // Compute velocity in physical coordinates.
    vec2 velocity = velocity_raw.rg * u_scale_in + u_offset_in;

    float speed = length(velocity);
    if (speed == 0.0) return vec2(0.0);
    vec2 direction = velocity / speed;
    if (u_speed_exponent == 0.0) {
        // For a speed exponent of exactly 0, only use the velocity direction
        // and ignore its magnitude.
        velocity = direction * u_speed_factor;
    } else {
        // Apply speed exponent to "compress" the speed---for exponents smaller
        // than 1, higher speeds will be closer together.
        float speed_compressed = pow(speed, u_speed_exponent);

        // Scale the speed by the speed factor so it is appropriately scaled for
        // particles moving in clip space.
        speed_compressed *= u_speed_factor;
        // Finally, compute the velocity based on the compressed speed.
        velocity = direction * speed_compressed;
    }

    // Correct the x-velocity for the aspect ratio of the canvas.
    velocity.x *= u_aspect_ratio;

    return velocity;
}

vec2 random_position(inout uint state) {
    vec2 candidate = 2.0 * vec2(random_float(state), random_float(state)) - 1.0;
    if (!u_adaptive_density) return candidate;
    for (int i = 0; i < 8; i++) {
        if (i > 0) {
            candidate = 2.0 * vec2(random_float(state), random_float(state)) - 1.0;
        }
        if (all(equal(get_clip_space_velocity(candidate), vec2(0.0)))) continue;
        vec2 uv = 0.5 + candidate * vec2(0.5, -0.5);
        if (i == 7 || random_float(state) < density_probability(uv)) return candidate;
    }
    return candidate;
}

float inflow_candidate(int side, vec2 uv, vec2 normal, float fraction, out vec2 endpoint) {
    vec2 edge = 2.0*uv-1.0;
    vec2 v = get_clip_space_velocity(edge);
    float flux = dot(v,normal);
    if (flux <= 0.0) return 0.0;
    endpoint = edge + v*(fraction*u_dt);
    if (any(greaterThan(abs(endpoint),vec2(1.0))) ||
        all(equal(get_clip_space_velocity(endpoint),vec2(0.0)))) return 0.0;
    return flux;
}

float inflow_density_error(vec2 p) {
    return density_error(u_density,0.5 + p*vec2(0.5,-0.5));
}

#include inflow;

void main() {
    vec2 pos = a_particle_data.xy;
    vec2 velocity = a_particle_data.zw;
    uint state = hash(
        uint(gl_VertexID) ^
        hash(floatBitsToUint(pos.x)) ^
        hash(floatBitsToUint(pos.y)) ^
        hash(floatBitsToUint(a_particle_age))
    );

    vec2 new_position;
    float new_age;
    if (a_particle_age > u_max_age) {
        // Particles that are too old will be reset to a random position, and be
        // reset to an age of 0.
        new_position = random_position(state);
        new_age = 0.0;
    } else if (velocity.x == 0.0 && velocity.y == 0.0) {
        // Particles in regions without velocity will be reset to a random
        // position. They are given a random age, because when suddenly zooming
        // in strongly, many particles may be regenerated at once. If we give
        // all these particle the same age, they will also all die at the same
        // time.
        new_position = random_position(state);
        new_age = random_float(state) * u_max_age;
    } else if (pos.x < -1.0 || pos.x > 1.0 || pos.y < -1.0 || pos.y > 1.0) {
        // Also generate new positions and reset age to 0 if our particle leaves
        // clip space.
        new_position = random_position(state);
        new_age = 0.0;
    } else {
        new_position = pos + velocity * u_dt;
        new_age = a_particle_age + u_dt;
        if (u_inflow_seeding && any(greaterThan(abs(new_position),vec2(1.0)))) {
            if (!seed_inflow(state,new_position)) {
                new_position = random_position(state);
                new_age = 0.0;
            }
        }
    }

    vec2 new_velocity = get_clip_space_velocity(new_position);

    v_new_particle_data = vec4(new_position, new_velocity);
    v_new_particle_age = new_age;
}
