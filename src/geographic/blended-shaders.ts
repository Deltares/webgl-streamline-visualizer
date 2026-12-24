import multiGridFieldGlsl from '../shaders/multi_grid_field.frag.glsl'
import { withDefine, withMultiGridField } from '../utils/field-program'

const BLENDED_MULTI_GRID_GLSL =
  'uniform float u_velocity_blend;' +
  'uniform VelocityGrid u_field_to_reg_0;uniform VelocityGrid u_field_to_reg_1;' +
  'uniform highp sampler2D u_field_to_values_0;uniform highp sampler2D u_field_to_values_1;' +
  'void sf_pair(VelocityFieldSlot s,VelocityGrid reg_b,highp sampler2D val_a,highp sampler2D val_b,highp sampler2D lkp,highp sampler2D crn,vec2 p,bool need_a,bool need_b,inout bool ok_a,inout vec2 va,inout bool ok_b,inout vec2 vb){' +
  'if(s.kind==FIELD_KIND_REGULAR){if(need_a&&!ok_a)ok_a=sample_velocity(val_a,s.regular,p,va);if(need_b&&!ok_b)ok_b=sample_velocity(val_b,reg_b,p,vb);return;}' +
  'ivec2 q;vec2 f;vec2 loc=curvilinear_local_position(s.curvilinear,p);\n#ifdef COARSE_FIELD\n' +
  'bool hit=curvilinear_locate_coarse(lkp,s.curvilinear,loc,q,f);\n#else\n' +
  'bool hit=curvilinear_locate(lkp,crn,s.curvilinear,loc,q,f);\n#endif\n' +
  'if(!hit)return;if(need_a&&!ok_a)ok_a=curvilinear_interpolate(val_a,q,f,va);if(need_b&&!ok_b)ok_b=curvilinear_interpolate(val_b,q,f,vb);}' +
  'void sf_pair_edge(VelocityFieldSlot s,VelocityGrid reg_b,highp sampler2D val_a,highp sampler2D val_b,highp sampler2D lkp,highp sampler2D crn,vec2 p,bool need_a,bool need_b,inout bool ok_a,inout vec2 va,inout bool ok_b,inout vec2 vb){' +
  'if(s.kind==FIELD_KIND_REGULAR){if(need_a&&!ok_a)ok_a=sample_velocity_on_edge(val_a,s.regular,p,va);if(need_b&&!ok_b)ok_b=sample_velocity_on_edge(val_b,reg_b,p,vb);return;}' +
  'vec2 loc=curvilinear_local_position(s.curvilinear,p);ivec2 q;vec2 f;' +
  'if(!curvilinear_snap(s.curvilinear,degrees(FIELD_EDGE_TOLERANCE),loc)||!curvilinear_locate(lkp,crn,s.curvilinear,loc,q,f))return;' +
  'if(need_a&&!ok_a)ok_a=curvilinear_interpolate(val_a,q,f,va);if(need_b&&!ok_b)ok_b=curvilinear_interpolate(val_b,q,f,vb);}' +
  'bool finish_blend(float t,bool ok_a,vec2 va,bool ok_b,vec2 vb,out vec2 v){' +
  'if(!(t<0.5?ok_a:ok_b)){v=vec2(0.0);return false;}' +
  'v=(ok_a&&ok_b)?mix(va,vb,t):(t<0.5?va:vb);return true;}' +
  'bool sample_multi_sides(vec2 p,bool need_a,bool need_b,out vec2 v){bool ok_a=false,ok_b=false;vec2 va=vec2(0.0),vb=vec2(0.0);' +
  'sf_pair(u_field_0,u_field_to_reg_0,u_field_values_0,u_field_to_values_0,u_field_lookup_0,u_field_corners_0,p,need_a,need_b,ok_a,va,ok_b,vb);' +
  'if(u_field_count>=2&&((need_a&&!ok_a)||(need_b&&!ok_b)))sf_pair(u_field_1,u_field_to_reg_1,u_field_values_1,u_field_to_values_1,u_field_lookup_1,u_field_corners_1,p,need_a,need_b,ok_a,va,ok_b,vb);' +
  'return finish_blend(u_velocity_blend,ok_a,va,ok_b,vb,v);}' +
  'bool sample_streamline(vec2 p,out vec2 v){float t=u_velocity_blend;return sample_multi_sides(p,t<1.0,t>0.0,v);}' +
  'bool sample_streamline_on_edge(vec2 p,out vec2 v){float t=u_velocity_blend;bool need_a=t<1.0,need_b=t>0.0,ok_a=false,ok_b=false;vec2 va=vec2(0.0),vb=vec2(0.0);' +
  'sf_pair_edge(u_field_0,u_field_to_reg_0,u_field_values_0,u_field_to_values_0,u_field_lookup_0,u_field_corners_0,p,need_a,need_b,ok_a,va,ok_b,vb);' +
  'if(u_field_count>=2&&((need_a&&!ok_a)||(need_b&&!ok_b)))sf_pair_edge(u_field_1,u_field_to_reg_1,u_field_values_1,u_field_to_values_1,u_field_lookup_1,u_field_corners_1,p,need_a,need_b,ok_a,va,ok_b,vb);' +
  'return finish_blend(t,ok_a,va,ok_b,vb,v);}' +
  'bool has_streamline(vec2 p){vec2 v;float t=u_velocity_blend;return sample_multi_sides(p,t<0.5,t>=0.5,v);}'

const BLENDED_REGULAR_GLSL =
  'uniform highp sampler2D u_velocity_values_to;uniform VelocityGrid u_velocity_grid_to;uniform float u_velocity_blend;' +
  'bool sample_streamline(vec2 p,out vec2 v){float t=u_velocity_blend;vec2 va=vec2(0.0),vb=vec2(0.0);' +
  'bool okA=t<1.0&&sample_velocity(u_velocity_values,u_velocity_grid,p,va);' +
  'if(t<0.5&&!okA){v=vec2(0.0);return false;}' +
  'bool okB=t>0.0&&sample_velocity(u_velocity_values_to,u_velocity_grid_to,p,vb);' +
  'if(!(t<0.5?okA:okB)){v=vec2(0.0);return false;}' +
  'v=(okA&&okB)?mix(va,vb,t):(t<0.5?va:vb);return true;}' +
  'bool has_streamline(vec2 p){return u_velocity_blend<0.5?has_velocity(u_velocity_values,u_velocity_grid,p):has_velocity(u_velocity_values_to,u_velocity_grid_to,p);}'

const BLENDED_BOX_GLSL =
  'bool fetch_box_edge(highp sampler2D values,VelocityGrid grid,vec2 p,out vec2 v){' +
  'vec2 uv=box_uv(grid,p);if(any(lessThan(uv,vec2(-1e-4)))||any(greaterThan(uv,vec2(1.0+1e-4)))){v=vec2(0.0);return false;}' +
  'uv=clamp(uv,vec2(0.0),vec2(1.0));if(grid.spacing.y<0.0)uv.y=1.0-uv.y;' +
  'ivec2 cell=clamp(ivec2(uv*vec2(grid.size)),ivec2(0),grid.size-1);return fetch_velocity(values,grid,cell,v);}' +
  'vec2 box_velocity(VelocityGrid grid,vec2 uv){vec2 p=box_lonlat(grid,uv);float t=u_velocity_blend;vec2 va=vec2(0.0),vb=vec2(0.0);' +
  'bool okA=t<1.0&&fetch_box_edge(u_velocity_values,u_velocity_grid,p,va);' +
  'if(t<0.5&&!okA)return vec2(0.0);' +
  'bool okB=t>0.0&&fetch_box_edge(u_velocity_values_to,u_velocity_grid_to,p,vb);' +
  'if(!(t<0.5?okA:okB))return vec2(0.0);' +
  'return(okA&&okB)?mix(va,vb,t):(t<0.5?va:vb);}'

/**
 * Applies multi-grid and GPU time-interpolation variants to a geographic shader
 * without duplicating the blended GLSL into every compiled shader module.
 */
export function withGeographicFieldDefines(
  source: string,
  isMultiGrid: boolean,
  isBlended: boolean
): string {
  let result = source
  if (isMultiGrid) {
    result = withMultiGridField(
      result.replace('#define _MULTI_GRID_FIELD_', multiGridFieldGlsl)
    )
  }
  if (!isBlended) return result
  result = result
    .replace(
      '#define _BLENDED_GEO_FIELD_',
      isMultiGrid ? BLENDED_MULTI_GRID_GLSL : BLENDED_REGULAR_GLSL
    )
    .replace(
      '#define _BLENDED_GEO_BOX_',
      isMultiGrid
        ? 'vec2 box_velocity(VelocityGrid grid,vec2 uv){vec2 v;return sample_streamline_on_edge(box_lonlat(grid,uv),v)?v:vec2(0.0);}'
        : BLENDED_BOX_GLSL
    )
  return withDefine(result, 'BLENDED_FIELD')
}

/** Enables GPU time interpolation in the geographic arrow vertex shader. */
export function withBlendedArrow(source: string, isBlended: boolean): string {
  if (!isBlended) return source
  return withDefine(
    source.replace('#define _BLENDED_ARROW_', BLENDED_REGULAR_GLSL),
    'BLENDED_FIELD'
  )
}
