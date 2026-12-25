import type { ReactNode } from 'react';

export interface PageShellProps {
  title: string;
  banner?: ReactNode;
  children: ReactNode;
}

/** Basic page frame with a skip link and landmark regions (WCAG 2.1 AA). */
export function PageShell({ title, banner, children }: PageShellProps) {
  return (
    <>
      <a href="#main" style={{ position: 'absolute', left: -9999 }} className="eds-skip-link">
        Skip to content
      </a>
      {banner}
      <header
        style={{
          padding: 'var(--eds-space-4) var(--eds-space-6)',
          borderBottom: '1px solid var(--eds-color-border)',
        }}
      >
        <strong>{title}</strong>
      </header>
      <main id="main" style={{ padding: 'var(--eds-space-6)' }}>
        {children}
      </main>
    </>
  );
}
