import { NextRequest, NextResponse } from 'next/server';
import { authorizeEngineRequest, engineError, fetchEngine } from '@/app/lib/engineServer';
import { db } from '@/app/lib/db';
import { accounts } from '@/db/schema';
import { and, eq } from 'drizzle-orm';

const routes: Record<string, RegExp> = {
  GET: /^api\/(?:state|symbols|ticker\/[\p{L}\p{N}_-]+|klines\/[\p{L}\p{N}_-]+|radar|logs|market\/quotes|orders\/[\p{L}\p{N}_-]+)$/u,
  POST: /^api\/(?:entry\/(?:estimate|preview|execute|[a-f0-9]{32}\/resolve)|exits\/(?:manual\/)?(?:preview|execute)|protection\/(?:preview|place)|hedge\/(?:preview|start)|safety\/(?:preview|execute|pause|equity-baseline|recheck\/[a-f0-9]{32})|tp\/start|vigilante|mode\/dry-run|notifications\/read|system\/shutdown|session\/reset|simulation\/(?:close\/(?:preview|execute)|orders\/\d+\/cancel|residual\/[\p{L}\p{N}_-]+\/sync|reset))$/u,
  PUT: /^api\/(?:config|radar\/config|journal-link|safety\/limits|entry\/profiles|simulation\/config)$/,
  DELETE: /^api\/(?:protection|hedge|tp)\/[\p{L}\p{N}_-]+$/u,
};

async function proxyRequest(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const userId = await authorizeEngineRequest(request);
  if (typeof userId !== 'string') return userId;

  const { path } = await context.params;
  if (path.some((segment) => !/^[\p{L}\p{N}_-]{1,64}$/u.test(segment))) {
    return engineError(404, 'Ruta del motor desconocida');
  }
  const subPath = path.join('/');
  if (!routes[request.method]?.test(subPath)) return engineError(404, 'Ruta del motor desconocida');
  const contentType = request.headers.get('content-type');
  const contextId = request.headers.get('x-execution-context');
  let body = request.method === 'GET' ? undefined : await request.text();
  if (subPath === 'api/journal-link') {
    let accountId: number;
    try {
      accountId = JSON.parse(body ?? '').account_id;
    } catch {
      return engineError(400, 'Solicitud inválida');
    }
    if (!Number.isSafeInteger(accountId) || accountId <= 0) {
      return engineError(400, 'Cuenta del journal inválida');
    }
    const [account] = await db.select({ id: accounts.id }).from(accounts)
      .where(and(eq(accounts.id, accountId), eq(accounts.userId, userId)));
    if (!account) return engineError(403, 'Cuenta del journal no autorizada');
    body = JSON.stringify({ user_id: userId, account_id: account.id });
  }

  try {
    const res = await fetchEngine(`/${path.map(encodeURIComponent).join('/')}${request.nextUrl.search}`, {
      method: request.method,
      headers: {
        ...(contentType ? { 'Content-Type': contentType } : {}),
        ...(contextId ? { 'X-Execution-Context': contextId } : {}),
      },
      body: body || undefined,
    });

    const text = await res.text();
    return new NextResponse(text, {
      status: res.status,
      headers: {
        'Content-Type': res.headers.get('content-type') || 'application/json',
        'Cache-Control': 'no-store',
      },
    });
  } catch {
    return engineError(503, 'El motor no respondió. Verifica el estado antes de repetir una operación.');
  }
}

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const DELETE = proxyRequest;
