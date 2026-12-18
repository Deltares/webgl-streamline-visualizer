// The clipping plane cuts the sphere at the visible rim. Its normal points
// toward the camera. Only propagation sees the hidden band, never rendering.
uniform bool u_horizon_buffer;
const float HORIZON_WIDTH = 0.08726646; // five degrees

vec3 globe_unit(vec2 p) {
    return vec3(sin(p.x)*cos(p.y), sin(p.y), cos(p.x)*cos(p.y));
}

float horizon_distance(vec2 p) {
    return dot(u_spawn_plane.xyz, globe_unit(p)) + u_spawn_plane.w;
}

// cos(horizon angle + buffer width) minus cos(horizon angle).
float hidden_limit() {
    float h = clamp(-u_spawn_plane.w,0.0,1.0);
    return h*(cos(HORIZON_WIDTH)-1.0) - sqrt(1.0-h*h)*sin(HORIZON_WIDTH);
}

vec2 globe_angles(vec3 n) {
    return vec2(atan(n.x,n.z),atan(n.y,length(n.xz)));
}

// Sample the horizon circle, favouring flow towards the visible hemisphere.
// Start close enough to enter within a fraction of a lifetime even in slow flow.
bool spawn_behind_horizon(inout uint state, inout vec2 position) {
    vec3 axis = normalize(u_spawn_plane.xyz);
    float h = clamp(-u_spawn_plane.w/length(u_spawn_plane.xyz),0.0,1.0);
    float radius = sqrt(max(0.0,1.0-h*h));
    vec3 ref = abs(axis.y)<0.9 ? vec3(0,1,0) : vec3(1,0,0);
    vec3 x = normalize(cross(axis,ref));
    float angle = 2.0*PI*random_float(state);
    vec3 radial = x*cos(angle)+cross(axis,x)*sin(angle);
    vec3 rim = h*axis+radius*radial;
    vec3 inward = radius*axis-h*radial;
    vec4 clip = u_spawn_matrix*vec4(rim,1.0);
    if (clip.w<=0.0 || any(greaterThan(abs(clip.xy),vec2(clip.w)))) return false;
    vec2 p = globe_angles(rim);
    if (abs(p.y)>MAX_MERCATOR_LATITUDE) return false;
    vec2 v = scaled_velocity(p);
    vec3 east = vec3(cos(p.x),0.0,-sin(p.x));
    vec3 north = cross(rim,east);
    float rate = dot(v,vec2(dot(east,inward),dot(north,inward)))*u_metres_per_clip_unit/EARTH_RADIUS;
    if (rate<=0.0) return false;
    float travel = rate*u_max_age;
    float demand = u_adaptive_density ?
        clamp(1.0+density_error(u_density,0.5+clip.xy/clip.w*vec2(0.5,-0.5)),0.0,2.0) : 1.0;
    // A quarter of a radian of lifetime travel gives a 1/16 chance
    // of replacing an ordinary respawn, before density correction.
    if (random_float(state)>=0.25*travel*demand) return false;
    float depth = random_float(state)*min(HORIZON_WIDTH,0.15*travel);
    vec2 seed = globe_angles(rim*cos(depth)-inward*sin(depth));
    if (abs(seed.y)>MAX_MERCATOR_LATITUDE || scaled_velocity(seed)==vec2(0.0)) return false;
    position = seed;
    return true;
}
