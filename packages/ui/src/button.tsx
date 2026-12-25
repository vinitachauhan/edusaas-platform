import type { ButtonHTMLAttributes } from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'danger';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
}

const styles: Record<ButtonVariant, React.CSSProperties> = {
  primary: {
    background: 'var(--eds-color-primary)',
    color: 'var(--eds-color-primary-text)',
    border: 'none',
  },
  secondary: {
    background: 'transparent',
    color: 'var(--eds-color-text)',
    border: '1px solid var(--eds-color-border)',
  },
  danger: { background: 'var(--eds-color-danger)', color: '#ffffff', border: 'none' },
};

export function Button({ variant = 'primary', type = 'button', style, ...rest }: ButtonProps) {
  return (
    <button
      type={type}
      style={{
        padding: 'var(--eds-space-2) var(--eds-space-4)',
        borderRadius: 'var(--eds-radius)',
        font: 'inherit',
        fontWeight: 600,
        cursor: 'pointer',
        minHeight: 44, // touch target size for the PWA
        ...styles[variant],
        ...style,
      }}
      {...rest}
    />
  );
}
