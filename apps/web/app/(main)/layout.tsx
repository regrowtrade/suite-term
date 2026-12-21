import { redirect } from 'next/navigation';
import { getSessionUserId } from '@/app/lib/authServer';
import MainShell from './MainShell';

export default async function MainLayout({ children }: { children: React.ReactNode }) {
  if (!(await getSessionUserId())) redirect('/login');
  return <MainShell>{children}</MainShell>;
}
