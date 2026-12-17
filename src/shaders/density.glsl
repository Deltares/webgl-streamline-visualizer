uniform bool u_adaptive_density;
uniform highp sampler2D u_density;
// Rejection after validity checks preserves the original geometric weighting.
// A neutral cell accepts 2/3, a depleted one up to 1, a crowded one down to 1/3.
float density_probability(vec2 uv) {
    float error = textureLod(u_density,uv,0.0).r*2.0-1.0;
    return (1.0+0.5*error)/1.5;
}
