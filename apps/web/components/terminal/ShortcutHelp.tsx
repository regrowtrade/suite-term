'use client';

import { useEffect, useRef } from 'react';
import { Keyboard, X } from 'lucide-react';

const SHORTCUTS: { keys: string; action: string }[] = [
  { keys: '/', action: 'Abrir o enfocar el buscador de pares' },
  { keys: 'G', action: 'Mostrar u ocultar el gráfico' },
  { keys: 'F', action: 'Mostrar u ocultar el radar' },
  { keys: 'Esc', action: 'Salir de Enfoque o Análisis' },
  { keys: 'Shift + arrastrar', action: 'Medir en el gráfico con el cursor' },
  { keys: 'Ctrl+Z / Ctrl+Y', action: 'Deshacer / rehacer un dibujo' },
  { keys: 'Supr', action: 'Eliminar el dibujo seleccionado' },
  { keys: 'E', action: 'Abrir la boleta de entrada' },
  { keys: 'P', action: 'Abrir la herramienta Proteger' },
  { keys: 'D', action: 'Abrir Desmonte' },
  { keys: 'T', action: 'Abrir Auto-TP' },
  { keys: '←/→/↑/↓', action: 'Redimensionar divisores enfocados (Inicio restablece)' },
  { keys: '?', action: 'Mostrar esta ayuda' },
];

export function ShortcutHelp({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-labelledby="shortcuts-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className="m-auto max-h-[90dvh] w-[min(94vw,460px)] rounded-card border border-rule-2 bg-paper-2 text-sm text-ink backdrop:bg-black/60"
    >
      <div className="sticky top-0 flex items-center justify-between gap-2 border-b border-rule bg-paper-2 p-4">
        <h2 id="shortcuts-title" className="flex items-center gap-2 text-base font-medium">
          <Keyboard size={16} aria-hidden="true" /> Atajos de teclado
        </h2>
        <button type="button" className="btn-quiet" aria-label="Cerrar atajos" onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="space-y-3 p-4 text-xs">
        <p className="leading-relaxed text-muted">
          Solo navegan y preparan la vista. No envían órdenes, no confirman diálogos y no cambian el modo.
          Se desactivan mientras escribes o hay un diálogo abierto.
        </p>
        <dl className="divide-y divide-rule border-y border-rule">
          {SHORTCUTS.map((item) => (
            <div key={item.keys} className="flex items-center justify-between gap-3 py-2">
              <dt>{item.action}</dt>
              <dd><kbd className="chip measured">{item.keys}</kbd></dd>
            </div>
          ))}
        </dl>
      </div>
    </dialog>
  );
}
