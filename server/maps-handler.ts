// server/maps-handler.ts
//
// GET /api/maps/<level>: one map level as GeoJSON from Master Data
// (server/boundaries.ts). The browser reads a FeatureCollection as is.
// Missing polygons, or Master Data being unreachable, give an empty
// FeatureCollection (the map draws nothing, the page keeps working), never a 500.
import { getMapLayer, type MapLayer, type MapLevel } from './boundaries'

const LEVELS: readonly string[] = ['regions', 'zones', 'woredas']
const EMPTY: MapLayer = { type: 'FeatureCollection', features: [] }

export async function mapLevelResponse(
  level: string,
  load: (level: MapLevel) => Promise<MapLayer> = getMapLayer,
): Promise<Response> {
  if (!LEVELS.includes(level)) {
    return Response.json({ error: 'Not found' }, { status: 404 })
  }
  try {
    const layer = await load(level as MapLevel)
    return Response.json(layer, { headers: { 'Cache-Control': 'public, max-age=3600' } })
  } catch (error) {
    console.warn('[Maps API] boundaries unavailable for', level, error instanceof Error ? error.message : error)
    // Not cacheable: the next request retries Master Data.
    return Response.json(EMPTY, { headers: { 'Cache-Control': 'no-store' } })
  }
}
