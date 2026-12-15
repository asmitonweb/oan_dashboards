import { mapLevelResponse } from '@/server/maps-handler'

// Map boundaries as GeoJSON, from Master Data (MASTER_DATA_URL); see server/maps-handler.ts.
export async function GET(_req: Request, context: { params: Promise<{ level: string }> }) {
  const { level } = await context.params
  return mapLevelResponse(level)
}
