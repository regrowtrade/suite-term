// components/Logo.tsx
import React from 'react';

export interface LogoProps {
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'icon';
  className?: string;
}

const SIZE_CLASSES: Record<Exclude<NonNullable<LogoProps['size']>, 'icon'>, string> = {
  xs: 'h-5 w-auto',
  sm: 'h-6 w-auto',
  md: 'h-8 w-auto',
  lg: 'h-10 w-auto',
};

export const Logo = ({ size = 'md', className = '' }: LogoProps) => {
  if (size === 'icon') {
    return (
      <span className={`inline-flex h-8 w-8 items-center justify-center shrink-0 ${className}`}>
        <img
          src="/logo-mark-dark.png"
          alt="reGrow Trade"
          width={160}
          height={160}
          className="logo-for-dark h-7 w-7 object-contain select-none"
        />
        <img
          src="/logo-mark.png"
          alt="reGrow Trade"
          width={160}
          height={160}
          className="logo-for-light h-7 w-7 object-contain select-none"
        />
      </span>
    );
  }

  return (
    <span className={`inline-flex items-center shrink-0 ${className}`}>
      <img
        src="/logo-dark.png"
        alt="reGrow Trade"
        width={768}
        height={202}
        className={`logo-for-dark ${SIZE_CLASSES[size]} object-contain select-none`}
      />
      <img
        src="/logo.png"
        alt="reGrow Trade"
        width={768}
        height={202}
        className={`logo-for-light ${SIZE_CLASSES[size]} object-contain select-none`}
      />
    </span>
  );
};
