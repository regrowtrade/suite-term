import { NextRequest, NextResponse } from 'next/server';
import { authorizeEngineRequest, engineError, fetchEngine } from '@/app/lib/engineServer';

export async function POST(request: NextRequest) {
  const userId = await authorizeEngineRequest(request);
  if (typeof userId !== 'string') return userId;

  try {
    const res = await fetchEngine('/internal/ws-ticket', { method: 'POST' });
    if (!res.ok) return engineError(503, 'No se pudo abrir el canal del motor');
    const { ticket } = await res.json();
    const wsUrl = process.env.ENGINE_WS_URL || process.env.NEXT_PUBLIC_ENGINE_WS_URL
      || 'ws://127.0.0.1:8000/ws/stream';
    return NextResponse.json({ wsUrl, ticket }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return engineError(503, 'No se pudo abrir el canal del motor');
  }
}
