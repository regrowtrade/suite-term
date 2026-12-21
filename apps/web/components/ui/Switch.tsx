'use client';

interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label?: string;
  size?: 'sm' | 'md';
  tone?: 'emerald' | 'cyan' | 'amber';
}

const TONE_TRACK = {
  emerald: 'bg-ok border-ok',
  cyan: 'bg-cool border-cool',
  amber: 'bg-accent border-accent',
};

export function Switch({
  checked,
  onChange,
  disabled = false,
  label,
  size = 'sm',
  tone = 'amber',
}: SwitchProps) {
  const track = size === 'sm' ? 'w-8 h-[18px]' : 'w-10 h-[22px]';
  const thumb = size === 'sm' ? 'w-3 h-3' : 'w-3.5 h-3.5';
  const translate =
    size === 'sm'
      ? checked
        ? 'translate-x-[15px]'
        : 'translate-x-[2px]'
      : checked
        ? 'translate-x-[20px]'
        : 'translate-x-[3px]';

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => !disabled && onChange(!checked)}
      className={`inline-flex items-center gap-2 select-none group ${
        disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
      }`}
    >
      <span
        className={`relative inline-flex items-center rounded-chip border transition-colors ${track} ${
          checked
            ? TONE_TRACK[tone]
            : 'bg-paper-3 border-rule-2 group-hover:border-muted'
        }`}
      >
        <span
          className={`inline-block rounded-[2px] transition-transform ${thumb} ${translate} ${
            checked ? 'bg-accent-ink' : 'bg-muted group-hover:bg-ink-2'
          }`}
        />
      </span>
      {label && (
        <span className="text-xs font-medium text-ink-2 group-hover:text-ink transition-colors">
          {label}
        </span>
      )}
    </button>
  );
}
