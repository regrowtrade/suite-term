import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { getSessionUserId } from './authServer';

export function engineError(status: number, detail: string) {
  return NextResponse.json({ detail }, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function authorizeEngineRequest(request: NextRequest) {
  if (request.method !== 'GET' && request.headers.get('origin') !==
      (process.env.APP_ORIGIN || request.nextUrl.origin)) {
    return engineError(403, 'Origen no autorizado');
  }

  let userId: string | null;
  try {
    userId = await getSessionUserId();
  } catch {
    return engineError(503, 'No se pudo verificar la sesión');
  }
  if (!userId) return engineError(401, 'Inicia sesión para acceder al motor');
  if (userId !== process.env.ENGINE_OPERATOR_USER_ID) {
    return engineError(403, 'Tu usuario no tiene acceso al motor');
  }
  return userId;
}

export async function fetchEngine(path: string, init: RequestInit = {}) {
  const secret = process.env.ENGINE_API_SECRET;
  if (!secret || secret.length < 32) throw new Error('El secreto del motor no está configurado');
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${secret}`);
  return fetch(new URL(path, process.env.ENGINE_API_URL || 'http://127.0.0.1:8000'), {
    ...init,
    headers,
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
}
