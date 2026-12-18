#version 300 es
precision highp float;
uniform highp sampler2D u_counts, u_area, u_total;
uniform float u_budget;
out vec4 color;
void main() {
    ivec2 cell = ivec2(gl_FragCoord.xy);
    float count = dot(texelFetch(u_counts,cell,0),vec4(255.0));
    float area = texelFetch(u_area,cell,0).r;
    float total = dot(texelFetch(u_total,ivec2(0),0).rgb,vec3(1,256,65536));
    float target = u_budget*area/max(total,0.001);
    float error = (target-count)/max(target,4.0);
    color = vec4(0.5+0.5*clamp(error,-1.0,1.0),area,0.0,1.0);
}
