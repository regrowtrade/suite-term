import 'server-only';
import { createNeonAuth } from '@neon/auth/next/server';
import { NEON_AUTH_SESSION_COOKIE_NAME } from '@neon/auth/server';
import { cookies } from 'next/headers';
import { cache } from 'react';

let auth: ReturnType<typeof createNeonAuth> | undefined;

export class AuthConfigurationError extends Error {}

export function getAuth() {
  if (auth) return auth;

  const baseUrl = process.env.NEON_AUTH_BASE_URL?.trim() || process.env.NEXT_PUBLIC_NEON_AUTH_URL?.trim();
  const secret = process.env.NEON_AUTH_COOKIE_SECRET?.trim();
  if (!baseUrl) throw new AuthConfigurationError('Falta NEON_AUTH_BASE_URL en apps/web/.env.local.');
  if (!secret || secret.length < 32) {
    throw new AuthConfigurationError('Configura NEON_AUTH_COOKIE_SECRET con al menos 32 caracteres en apps/web/.env.local.');
  }

  auth = createNeonAuth({
    baseUrl,
    cookies: {
      secret,
      sessionDataTtl: 60,
    },
  });
  return auth;
}

export const getSessionUserId = cache(async () => {
  if (!(await cookies()).has(NEON_AUTH_SESSION_COOKIE_NAME)) return null;
  const { data } = await getAuth().getSession({ query: { disableCookieCache: 'true' } });
  return data?.user?.id ?? null;
});

export async function requireSessionUser(expectedUserId?: string) {
  const userId = await getSessionUserId();
  if (!userId || (expectedUserId !== undefined && expectedUserId !== userId)) {
    throw new Error('Acceso no autorizado');
  }
  return userId;
}
