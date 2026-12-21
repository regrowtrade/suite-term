import { NextResponse } from 'next/server';

export async function GET() {
  const wsUrl = process.env.NEXT_PUBLIC_ENGINE_WS_URL || 'ws://127.0.0.1:8000/ws/stream';
  const token = process.env.ENGINE_API_SECRET || 'regrow-dev-secret';
  return NextResponse.json({ wsUrl, token });
}
