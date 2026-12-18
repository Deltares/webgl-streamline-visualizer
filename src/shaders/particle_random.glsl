uint hash(uint x) {
    x ^= x >> 16u;
    x *= 0x7feb352du;
    x ^= x >> 15u;
    x *= 0x846ca68bu;
    x ^= x >> 16u;
    return x;
}

float random_float(inout uint state) {
    state += 0x9e3779b9u;
    return float(hash(state) >> 8u) / 16777216.0;
}

