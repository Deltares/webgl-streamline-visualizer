// Interpolate signed errors in screen space, weighting neighbours by the
// fraction that actually contains moving water. Sky and dry cells have no vote.
float density_error(highp sampler2D grid_texture, vec2 uv) {
    ivec2 size = textureSize(grid_texture,0);
    vec2 grid = clamp(uv*vec2(size)-0.5,vec2(0.0),vec2(size-1));
    ivec2 lo = ivec2(grid);
    ivec2 hi = min(lo+1,size-1);
    vec2 f = fract(grid);
    vec2 sum = vec2(0.0);
    for (int i=0;i<4;i++) {
        ivec2 cell = ivec2(i%2==0 ? lo.x : hi.x, i<2 ? lo.y : hi.y);
        vec2 data = texelFetch(grid_texture,cell,0).rg;
        float weight = (i%2==0 ? 1.0-f.x : f.x)*(i<2 ? 1.0-f.y : f.y)*data.g;
        sum += weight*vec2(2.0*data.r-1.0,1.0);
    }
    return sum.y>0.0 ? sum.x/sum.y : 0.0;
}
