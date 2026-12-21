// components/DeleteTradeModal.tsx
'use client';

import { Trash2 } from 'lucide-react';
import { ConfirmModal } from '@/components/ui/ConfirmModal';

interface DeleteTradeModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  isDeleting: boolean;
}

export function DeleteTradeModal({
  isOpen,
  onClose,
  onConfirm,
  isDeleting,
}: DeleteTradeModalProps) {
  return (
    <ConfirmModal
      isOpen={isOpen}
      onClose={onClose}
      onConfirm={onConfirm}
      loading={isDeleting}
      variant="danger"
      icon={<Trash2 size={18} aria-hidden="true" />}
      title="¿Eliminar operación?"
      description="Este registro de trade se borrará de la cuenta y el saldo acumulado volverá a calcularse. Esta acción no se puede deshacer."
      confirmLabel="Eliminar"
      cancelLabel="Cancelar"
    />
  );
}
