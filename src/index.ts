// The core entry point. Nothing reachable from here may import `maplibre-gl` or
// `geotiff`, not even as a type: map layers belong in `maplibre.ts`, everything
// for FEWS WMS in `wms.ts`. `scripts/check-package.js` enforces this.
export { StreamlineStyle } from './render'
export {
  StreamlineVisualiser,
  TrailParticleShape,
  type TrailParticleOptions,
  type StreamlineVisualiserOptions
} from './visualiser'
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
  GeographicStreamlineVisualiser,
  type GeographicView,
  type SpawnTable
} from './geographic/visualiser'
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
