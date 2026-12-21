'use client';
import { useRouter } from 'next/navigation';
import { authClient } from '@/app/lib/auth';

export default function LogoutButton() {
  const router = useRouter();

  const handleLogout = async () => {
    await authClient.signOut();
    router.push('/login');
  };

  return (
    <button
      type="button"
      onClick={handleLogout}
      className="btn-danger"
    >
      Cerrar sesión
    </button>
  );
}
