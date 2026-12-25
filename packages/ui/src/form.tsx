import {
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
  useId,
} from 'react';

export interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'id'> {
  label: string;
  hint?: string;
  error?: string | null;
}

/** Labelled input with hint and error text wired to aria-describedby (WCAG 2.1 AA). */
export function TextField({ label, hint, error, style, ...input }: TextFieldProps) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  return (
    <div style={{ display: 'grid', gap: 'var(--eds-space-1)', marginBottom: 'var(--eds-space-4)' }}>
      <label htmlFor={id} style={{ fontWeight: 600 }}>
        {label}
      </label>
      {hint && (
        <span id={hintId} style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}>
          {hint}
        </span>
      )}
      <input
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={[hintId, errorId].filter(Boolean).join(' ') || undefined}
        style={{
          font: 'inherit',
          padding: 'var(--eds-space-2) var(--eds-space-3)',
          minHeight: 44,
          borderRadius: 'var(--eds-radius)',
          border: `1px solid ${error ? 'var(--eds-color-danger)' : 'var(--eds-color-border)'}`,
          background: 'var(--eds-color-bg)',
          color: 'var(--eds-color-text)',
          ...style,
        }}
        {...input}
      />
      {error && (
        <span id={errorId} style={{ color: 'var(--eds-color-danger)', fontSize: 14 }}>
          {error}
        </span>
      )}
    </div>
  );
}

export type AlertTone = 'info' | 'success' | 'error' | 'warning';

const toneColors: Record<AlertTone, string> = {
  info: 'var(--eds-color-primary)',
  success: 'var(--eds-color-success)',
  error: 'var(--eds-color-danger)',
  warning: 'var(--eds-color-warning)',
};

/** Errors are announced at once (role=alert); other messages politely (role=status). */
export function Alert({ tone = 'info', children }: { tone?: AlertTone; children: ReactNode }) {
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      style={{
        borderLeft: `4px solid ${toneColors[tone]}`,
        background: 'var(--eds-color-surface)',
        padding: 'var(--eds-space-3) var(--eds-space-4)',
        borderRadius: 'var(--eds-radius)',
        marginBottom: 'var(--eds-space-4)',
      }}
    >
      {children}
    </div>
  );
}

export function Card({
  title,
  headingLevel = 2,
  children,
}: {
  title?: string;
  headingLevel?: 2 | 3;
  children: ReactNode;
}) {
  const H = headingLevel === 2 ? 'h2' : 'h3';
  return (
    <section
      style={{
        border: '1px solid var(--eds-color-border)',
        borderRadius: 'var(--eds-radius)',
        padding: 'var(--eds-space-4) var(--eds-space-6)',
        marginBottom: 'var(--eds-space-6)',
        background: 'var(--eds-color-bg)',
      }}
    >
      {title && <H style={{ marginTop: 0, fontSize: headingLevel === 2 ? 20 : 17 }}>{title}</H>}
      {children}
    </section>
  );
}

/** Labelled native select (keyboard and screen-reader friendly). */
export function SelectField({
  label,
  options,
  hint,
  ...rest
}: Omit<SelectHTMLAttributes<HTMLSelectElement>, 'id'> & {
  label: string;
  hint?: string;
  options: Array<{ value: string; label: string }>;
}) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  return (
    <div style={{ display: 'grid', gap: 'var(--eds-space-1)', marginBottom: 'var(--eds-space-4)' }}>
      <label htmlFor={id} style={{ fontWeight: 600 }}>
        {label}
      </label>
      {hint && (
        <span id={hintId} style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}>
          {hint}
        </span>
      )}
      <select
        id={id}
        aria-describedby={hintId}
        style={{
          font: 'inherit',
          minHeight: 44,
          padding: 'var(--eds-space-2) var(--eds-space-3)',
          borderRadius: 'var(--eds-radius)',
          border: '1px solid var(--eds-color-border)',
          background: 'var(--eds-color-bg)',
          color: 'var(--eds-color-text)',
          maxWidth: '100%',
        }}
        {...rest}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

export interface TextAreaFieldProps extends Omit<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  'id'
> {
  label: string;
  hint?: string;
  error?: string | null;
}

/** Labelled multi-line input with hint and error text (WCAG 2.1 AA). */
export function TextAreaField({ label, hint, error, style, ...rest }: TextAreaFieldProps) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  return (
    <div style={{ display: 'grid', gap: 'var(--eds-space-1)', marginBottom: 'var(--eds-space-4)' }}>
      <label htmlFor={id} style={{ fontWeight: 600 }}>
        {label}
      </label>
      {hint && (
        <span id={hintId} style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}>
          {hint}
        </span>
      )}
      <textarea
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={[hintId, errorId].filter(Boolean).join(' ') || undefined}
        style={{
          font: 'inherit',
          padding: 'var(--eds-space-2) var(--eds-space-3)',
          borderRadius: 'var(--eds-radius)',
          border: `1px solid ${error ? 'var(--eds-color-danger)' : 'var(--eds-color-border)'}`,
          background: 'var(--eds-color-bg)',
          color: 'var(--eds-color-text)',
          ...style,
        }}
        {...rest}
      />
      {error && (
        <span id={errorId} style={{ color: 'var(--eds-color-danger)', fontSize: 14 }}>
          {error}
        </span>
      )}
    </div>
  );
}
