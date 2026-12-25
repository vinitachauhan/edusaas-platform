'use client';

import QRCode from 'qrcode';
import { useEffect, useState } from 'react';
import { t } from '@edusaas/i18n';

/** The ID card's attendance code as a QR code (ADR 0008 §7), drawn in the browser. */
export function ScanQr({ code, size = 64 }: { code: string; size?: number }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    QRCode.toDataURL(code, { margin: 0, width: size * 4, errorCorrectionLevel: 'M' })
      .then(setSrc)
      .catch(() => setSrc(null));
  }, [code, size]);
  if (!src) return null;
  return <img src={src} width={size} height={size} alt={t('cert.scanQrAlt')} />;
}
