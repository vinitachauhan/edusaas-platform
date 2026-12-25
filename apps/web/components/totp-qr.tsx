'use client';

import QRCode from 'qrcode';
import { useEffect, useState } from 'react';
import { t } from '@edusaas/i18n';

/** The otpauth:// URI as a QR code, drawn locally (the secret never leaves the browser). */
export function TotpQr({ uri }: { uri: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    QRCode.toDataURL(uri, { margin: 1, width: 200 })
      .then(setSrc)
      .catch(() => setSrc(null));
  }, [uri]);
  if (!src) return null;
  // A data: URL: nothing for next/image to optimise.
  return (
    <img
      src={src}
      width={200}
      height={200}
      alt={t('security.totp.qrAlt')}
      style={{ background: '#fff', padding: 8 }}
    />
  );
}
