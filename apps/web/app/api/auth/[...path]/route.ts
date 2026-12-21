import { NextResponse, type NextRequest } from 'next/server';
import { AuthConfigurationError, getAuth } from '@/app/lib/authServer';

type AuthContext = { params: Promise<{ path: string[] }> };

function handleAuth(method: 'GET' | 'POST', request: NextRequest, context: AuthContext) {
  try {
    return getAuth().handler()[method](request, context);
  } catch (error) {
    if (!(error instanceof AuthConfigurationError)) throw error;
    console.error(error.message);
    return NextResponse.json(
      { message: process.env.NODE_ENV === 'development' ? error.message : 'El inicio de sesión no está disponible.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}

export const GET = (request: NextRequest, context: AuthContext) => handleAuth('GET', request, context);
export const POST = (request: NextRequest, context: AuthContext) => handleAuth('POST', request, context);
