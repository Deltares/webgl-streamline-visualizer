#version 300 es
precision highp float;
flat in highp int channel;
out vec4 color;
void main() {
    vec4 increment = vec4(0.0);
    increment[channel] = 1.0 / 255.0;
    color = increment;
}
