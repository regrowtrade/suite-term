'use client';

import { authClient } from '@/app/lib/auth';

export function useAuth() {
  const { data, isPending } = authClient.useSession();
  const user = data?.user ?? null;
  const status = isPending ? 'loading' : user ? 'authenticated' : 'unauthenticated';
  return { status, user } as const;
}
