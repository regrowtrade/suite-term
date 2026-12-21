'use client';

import { useState, useEffect } from 'react';
import { useAuth } from '@/app/hooks/useAuth';
import { getUserProfile, updateUserProfile } from '@/app/actions';
import {
  User,
  Save,
  Loader2,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react';
import { Skeleton } from '@/components/ui/Skeleton';

export default function ProfilePage() {
  const { user, status } = useAuth();
  const authLoading = status === 'loading';

  const [loadingData, setLoadingData] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notification, setNotification] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const [formData, setFormData] = useState({
    bio: '',
    tradingStyle: 'Day Trader',
    location: '',
  });

  useEffect(() => {
    async function loadProfile() {
      if (user?.id) {
        setLoadingData(true);
        const result = await getUserProfile(user.id);

        if (result.success && result.data) {
          setFormData({
            bio: result.data.bio || '',
            tradingStyle: result.data.tradingStyle || 'Day Trader',
            location: result.data.location || '',
          });
        }
        setLoadingData(false);
      }
    }

    if (!authLoading && user) {
      void loadProfile();
    }
  }, [user, authLoading]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!user) return;

    setSaving(true);
    setNotification(null);

    const data = new FormData();
    data.append('userId', user.id);
    data.append('bio', formData.bio);
    data.append('tradingStyle', formData.tradingStyle);
    data.append('location', formData.location);

    const result = await updateUserProfile(data);

    if (result.success) {
      setNotification({ type: 'success', message: 'Perfil actualizado correctamente.' });
      setTimeout(() => setNotification(null), 3500);
    } else {
      setNotification({
        type: 'error',
        message: 'No se pudieron guardar los cambios. Intenta de nuevo.',
      });
    }

    setSaving(false);
  }

  if (authLoading || (user && loadingData)) {
    return (
      <div className="space-y-4 pb-12">
        <Skeleton className="h-24 w-full" />
        <div className="console-panels grid-cols-1 lg:grid-cols-3">
          <Skeleton className="h-64" />
          <Skeleton className="lg:col-span-2 h-72" />
        </div>
      </div>
    );
  }

  if (!user) {
    return <div className="text-ink p-6">Por favor inicia sesión para ver tu perfil.</div>;
  }

  const registeredDate = user.createdAt
    ? new Date(user.createdAt).toLocaleDateString()
    : 'Cuenta activa';

  return (
    <div className="space-y-4 pb-12">
      <div className="console-panel p-5">
        <h1 className="text-2xl font-medium text-ink">Perfil del trader</h1>
        <p className="text-xs text-muted mt-1">
          Estilo de ejecución, ubicación y reglas personales de operativa.
        </p>
      </div>

      {/* Joined 1:2 hairline panel */}
      <div className="console-panels grid-cols-1 lg:grid-cols-3">
        {/* Identidad */}
        <div className="p-6 space-y-5">
          <div className="flex items-center gap-4">
            <div className="w-16 h-16 rounded-pill bg-paper-3 border border-rule-2 overflow-hidden flex items-center justify-center shrink-0">
              {user.image ? (
                <img src={user.image} alt="" width={64} height={64} className="w-full h-full object-cover" />
              ) : (
                <User size={26} className="text-accent" aria-hidden="true" />
              )}
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-medium text-ink truncate">
                {user.name || 'Trader'}
              </h2>
              <span className="chip chip-accent mt-1">{formData.tradingStyle}</span>
            </div>
          </div>

          <dl className="pt-4 border-t border-rule space-y-2.5 text-xs">
            <div>
              <dt className="text-muted">Correo</dt>
              <dd className="text-ink mt-0.5 truncate">{user.email}</dd>
            </div>
            <div>
              <dt className="text-muted">Registro</dt>
              <dd className="measured text-cool mt-0.5">{registeredDate}</dd>
            </div>
          </dl>
        </div>

        {/* Formulario */}
        <div className="lg:col-span-2 p-6">
          <form onSubmit={handleSubmit} className="space-y-4 text-xs">
            {notification && (
              <div
                role="status"
                className={`p-3 rounded-pill border flex items-center gap-2 font-medium ${
                  notification.type === 'success'
                    ? 'bg-ok-soft border-ok text-ok'
                    : 'bg-bad-soft border-bad text-bad'
                }`}
              >
                {notification.type === 'success' ? (
                  <CheckCircle2 size={14} aria-hidden="true" />
                ) : (
                  <AlertCircle size={14} aria-hidden="true" />
                )}
                <span className="text-ink">{notification.message}</span>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label htmlFor="prof-style" className="text-muted font-medium block mb-1.5">
                  Estilo de trading
                </label>
                <select
                  id="prof-style"
                  value={formData.tradingStyle}
                  onChange={(e) =>
                    setFormData({ ...formData, tradingStyle: e.target.value })
                  }
                  className="console-input w-full px-3 py-2 cursor-pointer"
                >
                  <option value="Day Trader">Day Trader (Intradía)</option>
                  <option value="Swing Trader">Swing Trader (Multi-días)</option>
                  <option value="Scalper">Scalper (Alta frecuencia)</option>
                  <option value="Position Trader">Position Trader (Macro)</option>
                  <option value="Investor">Inversionista de valor</option>
                </select>
              </div>

              <div>
                <label htmlFor="prof-loc" className="text-muted font-medium block mb-1.5">
                  Ubicación
                </label>
                <input
                  id="prof-loc"
                  type="text"
                  value={formData.location}
                  onChange={(e) => setFormData({ ...formData, location: e.target.value })}
                  placeholder="Madrid, España"
                  className="console-input w-full px-3 py-2"
                />
              </div>
            </div>

            <div>
              <label htmlFor="prof-bio" className="text-muted font-medium block mb-1.5">
                Filosofía operativa y reglas personales
              </label>
              <textarea
                id="prof-bio"
                rows={4}
                value={formData.bio}
                onChange={(e) => setFormData({ ...formData, bio: e.target.value })}
                placeholder="Describe tu plan de trading, reglas de gestión de riesgo y objetivos."
                className="console-input w-full p-3 resize-none leading-relaxed"
              />
            </div>

            <div className="pt-4 border-t border-rule flex justify-end">
              <button type="submit" disabled={saving} className="btn-primary">
                {saving ? (
                  <>
                    <Loader2 size={14} className="animate-spin" aria-hidden="true" /> Guardando…
                  </>
                ) : (
                  <>
                    <Save size={14} aria-hidden="true" /> Guardar perfil
                  </>
                )}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
