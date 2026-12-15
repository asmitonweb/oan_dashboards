import { describe, expect, test } from 'bun:test'
import { mapLevelResponse } from './maps-handler'
import type { MapLayer } from './boundaries'

const layer: MapLayer = {
  type: 'FeatureCollection',
  features: [{ type: 'Feature', properties: { admin1Pcod: 'ET04', admin1Name: 'Oromia' }, geometry: { type: 'Polygon', coordinates: [] } }],
}

describe('mapLevelResponse', () => {
  test('serves the Master Data layer as GeoJSON', async () => {
    const res = await mapLevelResponse('regions', async () => layer)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(layer)
  })

  test('a layer without polygons is an empty collection, not an error', async () => {
    const res = await mapLevelResponse('woredas', async () => ({ type: 'FeatureCollection', features: [] }))
    expect(res.status).toBe(200)
    expect((await res.json()).features).toEqual([])
  })

  test('Master Data failing degrades to empty features, uncached, with status 200', async () => {
    const res = await mapLevelResponse('zones', async () => {
      throw new Error('Master Data: HTTP 503')
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ type: 'FeatureCollection', features: [] })
    expect(res.headers.get('Cache-Control')).toBe('no-store')
  })

  test('an unknown level is 404 and never calls Master Data', async () => {
    let called = false
    const res = await mapLevelResponse('kebeles', async () => {
      called = true
      return layer
    })
    expect(res.status).toBe(404)
    expect(called).toBe(false)
  })
})
