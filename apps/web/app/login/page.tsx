'use client';

import { useState, useEffect, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { authClient } from '@/app/lib/auth';
import { Logo } from '@/components/Logo';
import { ThemeToggle } from '@/components/ui/ThemeToggle';
import { Loader2, ShieldCheck } from 'lucide-react';

function AuthForm() {
  const router = useRouter();
  const searchParams = useSearchParams();

  const isRegisterParam = searchParams.get('view') === 'register';
  const [isLoginView, setIsLoginView] = useState(!isRegisterParam);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  useEffect(() => {
    if (isRegisterParam) {
      queueMicrotask(() => setIsLoginView(false));
    }
  }, [isRegisterParam]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setErrorMessage('');

    try {
      if (isLoginView) {
        const { error } = await authClient.signIn.email({
          email,
          password,
          callbackURL: '/terminal',
        });
        if (error) throw error;
        router.push('/terminal');
      } else {
        const { error } = await authClient.signUp.email({
          email,
          password,
          name,
          callbackURL: '/terminal',
        });
        if (error) throw error;
        router.push('/terminal');
      }
    } catch (err: unknown) {
      console.error(err);
      const msg =
        (err instanceof Error ? err.message : null) ||
        (isLoginView ? 'Credenciales inválidas.' : 'Error al registrarse.');
      setErrorMessage(msg);
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="w-full max-w-[420px] space-y-6">
      <div className="space-y-3">
        <Link href="/" aria-label="Inicio Regrow Terminal" className="inline-block">
          <Logo size="md" />
        </Link>
        <div className="space-y-1">
          <h1 className="text-2xl font-medium text-ink">
            {isLoginView ? 'Acceder a la terminal' : 'Crear cuenta de trader'}
          </h1>
          <p className="text-xs text-muted">
            Ejecución en vivo, gestión de coberturas y bitácora sincronizada.
          </p>
        </div>
      </div>

      <div className="console-panel overflow-hidden">
        {/* Segmented tabs */}
        <div className="grid grid-cols-2 border-b border-rule bg-paper-3 divide-x divide-rule">
          <button
            type="button"
            onClick={() => setIsLoginView(true)}
            className={`py-2.5 text-xs font-medium transition-colors cursor-pointer ${
              isLoginView ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'
            }`}
          >
            Iniciar sesión
          </button>
          <button
            type="button"
            onClick={() => setIsLoginView(false)}
            className={`py-2.5 text-xs font-medium transition-colors cursor-pointer ${
              !isLoginView ? 'bg-cool-soft text-cool' : 'text-muted hover:text-ink'
            }`}
          >
            Registrarse
          </button>
        </div>

        <div className="p-6">
          {errorMessage && (
            <div
              role="alert"
              className="mb-4 rounded-pill border border-bad bg-bad-soft px-3 py-2.5 text-xs text-bad"
            >
              {errorMessage}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4 text-xs">
            {!isLoginView && (
              <div className="space-y-1.5">
                <label htmlFor="name" className="font-medium text-ink-2 block">
                  Nombre completo
                </label>
                <input
                  id="name"
                  name="name"
                  type="text"
                  autoComplete="name"
                  required={!isLoginView}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="console-input w-full px-3 py-2 min-h-[40px]"
                  placeholder="Tu nombre"
                />
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor="email" className="font-medium text-ink-2 block">
                Correo electrónico
              </label>
              <input
                id="email"
                name="email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="console-input w-full px-3 py-2 min-h-[40px]"
                placeholder="trader@example.com"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="password" className="font-medium text-ink-2 block">
                Contraseña
              </label>
              <input
                id="password"
                name="password"
                type="password"
                autoComplete={isLoginView ? 'current-password' : 'new-password'}
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="console-input w-full px-3 py-2 min-h-[40px]"
                placeholder="Mínimo 8 caracteres"
                minLength={8}
              />
            </div>

            <button
              type="submit"
              disabled={isLoading}
              className="btn-primary w-full min-h-[42px] text-sm mt-2"
            >
              {isLoading ? (
                <Loader2 className="animate-spin h-4 w-4" aria-hidden="true" />
              ) : (
                <span>{isLoginView ? 'Acceder al terminal' : 'Crear cuenta'}</span>
              )}
            </button>
          </form>
        </div>
      </div>

      <div className="flex items-center gap-2 text-xs text-muted">
        <ShieldCheck size={14} className="text-cool shrink-0" aria-hidden="true" />
        <span>Autenticación y persistencia en Neon PostgreSQL</span>
      </div>
    </div>
  );
}

export default function LoginPage() {
  return (
    <div className="flex min-h-screen w-full items-center justify-center bg-paper p-6 text-ink relative">
      <div className="fixed top-4 right-4 z-10">
        <ThemeToggle showLabel />
      </div>
      <Suspense fallback={<div className="text-muted text-xs">Cargando interfaz…</div>}>
        <AuthForm />
      </Suspense>
    </div>
  );
}
