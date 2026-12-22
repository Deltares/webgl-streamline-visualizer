#version 300 es
// Draws the cell-centre mesh into the lookup texture.
precision highp float;

const float MISSING_THRESHOLD = -1.0e38;

// Cell centre in degrees relative to the grid's origin; vertices are the grid's
// cells, row by row.
in vec2 a_local;

uniform vec2 u_lookup_origin;
uniform vec2 u_lookup_scale;
uniform vec2 u_lookup_size;
uniform int u_num_columns;

out vec2 v_cell;

void main() {
    gl_PointSize = 1.0;
    v_cell = vec2(gl_VertexID % u_num_columns, gl_VertexID / u_num_columns);
    if (a_local.x < MISSING_THRESHOLD) {
        // No coordinates: outside the clip volume.
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
    }
    vec2 raster = (a_local - u_lookup_origin) * u_lookup_scale;
    gl_Position = vec4(2.0 * raster / u_lookup_size - 1.0, 0.0, 1.0);
}
