uniform bool u_adaptive_density;
uniform highp sampler2D u_density;

#include density_lookup;

float density_probability(vec2 uv) {
    return (1.0+0.5*density_error(u_density,uv))/1.5;
}
