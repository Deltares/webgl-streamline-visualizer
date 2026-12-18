// 1D GPU binary sum tree for O(log N) boundary importance sampling.
// Each internal node i in [1, PERIMETER_BINS - 1] stores the float32 bit
// patterns of its left and right subtree sums in RG32UI.
uniform highp usampler2D u_perimeter_tree;

const int PERIMETER_BINS = 512;
const int PERIMETER_BINS_PER_SIDE = 128;
const int PERIMETER_LEVELS = 9;

bool sample_perimeter_bin(inout uint state, int row, out int side, out int bin_in_side) {
    int node = 1;
    for (int level = 0; level < PERIMETER_LEVELS; ++level) {
        uvec2 lr = texelFetch(u_perimeter_tree, ivec2(node, row), 0).rg;
        float left = uintBitsToFloat(lr.x);
        float right = uintBitsToFloat(lr.y);
        float sum = left + right;
        if (level == 0 && !(sum > 0.0)) return false;
        // Never descend into a zero-weight branch even at extreme random values.
        bool go_left = (right <= 0.0) || (left > 0.0 && random_float(state) * sum < left);
        node = (node << 1) | (go_left ? 0 : 1);
    }
    int bin = node - PERIMETER_BINS;
    side = bin / PERIMETER_BINS_PER_SIDE;
    bin_in_side = bin - side * PERIMETER_BINS_PER_SIDE;
    return true;
}
