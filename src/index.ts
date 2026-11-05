export { WMSStreamlineLayer, type WMSStreamlineLayerOptions } from './layer'
export { StreamlineStyle } from './render'
export {
  StreamlineVisualiser,
  TrailParticleShape,
  type TrailParticleOptions,
  type StreamlineVisualiserOptions
} from './visualiser'
export {
  fetchWMSAvailableTimesAndElevations,
  fetchWMSColormap,
  fetchWMSVelocityField,
  type WMSVelocityFieldOptions
} from './utils/wms'
export { type BoundingBoxScaling } from './render/final'
export { Color, Colormap } from './utils/colormap'
export { VelocityImage, type PlanarVelocityEncoding } from './utils/velocity-image'
export {
  RegularVelocityChunk,
  MISSING_FLOAT_SENTINEL,
  type FloatVelocityEncoding,
  type GeographicVelocityField,
  type RG8VelocityEncoding,
  type RegularGrid,
  type RegularGridCrs,
  type VelocityTextureEncoding,
  type VelocityTextureField
} from './geographic/regular-velocity-chunk'
export {
  CurvilinearGrid,
  CurvilinearVelocityField,
  type CurvilinearGridOptions,
  type CurvilinearLocation
} from './geographic/curvilinear-velocity-field'
export {
  NestedVelocityField,
  MAX_NESTED_FIELDS,
  type SingleVelocityField,
  type StreamlineVelocityField,
  type VelocityField
} from './geographic/velocity-field'
export {
  GeographicStreamlineLayer,
  type GeographicStreamlineLayerOptions
} from './geographic/layer'
export {
  GeographicStreamlineVisualiser,
  type GeographicView,
  type SpawnTable
} from './geographic/visualiser'
export {
  GeographicArrowLayer,
  type GeographicArrowLayerOptions
} from './geographic/arrow-layer'
export {
  GeographicArrowVisualiser,
  type ArrowCalmStyle,
  type GeographicArrowOptions,
  type GeographicArrowView
} from './geographic/arrow-visualiser'
export {
  type ProjectionShaderData,
  type ProjectionUniformData
} from './geographic/programs'
