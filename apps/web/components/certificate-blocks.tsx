import type { Block, Span } from '@edusaas/domain';

const spans = (s: Span[]) =>
  s.map((x, i) => (x.bold ? <strong key={i}>{x.text}</strong> : <span key={i}>{x.text}</span>));

/**
 * Renders certificate blocks as text nodes only. Values were filled in after the
 * template was parsed, so nothing a person typed can become markup (ADR 0007 §8).
 */
export function CertificateBlocks({ blocks, compact }: { blocks: Block[]; compact?: boolean }) {
  return (
    <>
      {blocks.map((b, i) => {
        if (b.type === 'heading')
          return (
            <h2
              key={i}
              style={{
                textAlign: 'center',
                fontSize: compact ? 14 : 22,
                margin: compact ? '0 0 4px' : '0 0 16px',
              }}
            >
              {spans(b.spans)}
            </h2>
          );
        if (b.type === 'signature')
          return (
            <div
              key={i}
              style={{ marginTop: compact ? 8 : 48, display: 'flex', justifyContent: 'flex-end' }}
            >
              <span
                style={{
                  borderTop: '1px solid currentColor',
                  minWidth: compact ? 80 : 200,
                  textAlign: 'center',
                  paddingTop: 4,
                  fontSize: compact ? 8 : 14,
                }}
              >
                &nbsp;
              </span>
            </div>
          );
        return (
          <p
            key={i}
            style={{ margin: compact ? '0 0 2px' : '0 0 12px', lineHeight: compact ? 1.25 : 1.6 }}
          >
            {b.lines.map((line, j) => (
              <span key={j}>
                {j > 0 && <br />}
                {spans(line)}
              </span>
            ))}
          </p>
        );
      })}
    </>
  );
}
