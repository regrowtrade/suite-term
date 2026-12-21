import { NextRequest, NextResponse } from 'next/server';

const ENGINE_URL = process.env.ENGINE_API_URL || 'http://127.0.0.1:8000';
const ENGINE_SECRET = process.env.ENGINE_API_SECRET || 'regrow-dev-secret';

async function proxyRequest(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  const subPath = path.join('/');
  const search = request.nextUrl.search || '';
  const targetUrl = `${ENGINE_URL}/${subPath}${search}`;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${ENGINE_SECRET}`,
  };
  const contentType = request.headers.get('content-type');
  if (contentType) {
    headers['Content-Type'] = contentType;
  }

  let body: string | undefined;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    body = await request.text();
  }

  try {
    const res = await fetch(targetUrl, {
      method: request.method,
      headers,
      body: body && body.length > 0 ? body : undefined,
      cache: 'no-store',
    });

    const text = await res.text();
    return new NextResponse(text, {
      status: res.status,
      headers: {
        'Content-Type': res.headers.get('content-type') || 'application/json',
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'No se pudo conectar con el motor Python';
    return NextResponse.json(
      { detail: `Motor fuera de línea (${ENGINE_URL}): ${message}` },
      { status: 503 }
    );
  }
}

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const DELETE = proxyRequest;
