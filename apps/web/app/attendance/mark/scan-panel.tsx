'use client';

import { useEffect, useRef, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, TextField } from '@edusaas/ui';
import type { RegisterKey } from '../../../lib/attendance';
import { describeError } from '../../../lib/errors';
import { type CurrentTenant, regionApi } from '../../../lib/tenant';

interface Detected {
  rawValue: string;
}
interface Detector {
  detect(source: HTMLVideoElement): Promise<Detected[]>;
}
type DetectorCtor = new (opts: { formats: string[] }) => Detector;

/**
 * Scan mode (ADR 0008 §7): the ID card's QR code through the camera where the browser
 * can read barcodes, or the code / admission number typed or sent by a USB scanner.
 */
export function ScanPanel({
  tenant,
  registerKey,
  onMarked,
}: {
  tenant: CurrentTenant;
  registerKey: RegisterKey;
  onMarked: (studentId: string) => void;
}) {
  const [code, setCode] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [camera, setCamera] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const last = useRef<{ code: string; at: number } | null>(null);
  const Ctor =
    typeof window !== 'undefined'
      ? (window as unknown as { BarcodeDetector?: DetectorCtor }).BarcodeDetector
      : undefined;

  const submit = async (value: string) => {
    const v = value.trim();
    if (!v) return;
    try {
      const r = await regionApi<{ student: { id: string; name: string } }>(
        tenant,
        '/v1/attendance/scan',
        { method: 'POST', body: { ...registerKey, code: v } },
      );
      setError(null);
      setNotice(t('scan.marked', { name: r.student.name }));
      setCode('');
      onMarked(r.student.id);
    } catch (e) {
      setNotice(null);
      setError(describeError(e));
    }
  };

  useEffect(() => {
    if (!camera || !Ctor) return;
    let stream: MediaStream | null = null;
    let stop = false;
    const detector = new Ctor({ formats: ['qr_code'] });
    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' },
        });
        if (!video.current) return;
        video.current.srcObject = stream;
        await video.current.play();
        while (!stop && video.current) {
          const found = await detector.detect(video.current).catch(() => []);
          const raw = found[0]?.rawValue;
          // The same card held in front of the camera is read once every few seconds.
          if (raw && !(last.current?.code === raw && Date.now() - last.current.at < 4000)) {
            last.current = { code: raw, at: Date.now() };
            await submit(raw);
          }
          await new Promise((r) => setTimeout(r, 300));
        }
      } catch (e) {
        setError(describeError(e));
        setCamera(false);
      }
    })();
    return () => {
      stop = true;
      stream?.getTracks().forEach((tr) => tr.stop());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [camera]);

  return (
    <Card title={t('scan.title')}>
      <p>{t('scan.intro')}</p>
      <div role="status" aria-live="assertive">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit(code);
        }}
      >
        <TextField
          label={t('scan.code')}
          hint={t('scan.codeHint')}
          value={code}
          autoComplete="off"
          onChange={(e) => setCode(e.target.value)}
        />
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          <Button type="submit">{t('scan.markPresent')}</Button>
          {Ctor && (
            <Button variant="secondary" aria-pressed={camera} onClick={() => setCamera(!camera)}>
              {camera ? t('scan.stopCamera') : t('scan.useCamera')}
            </Button>
          )}
        </div>
      </form>
      {camera && (
        <video
          ref={video}
          muted
          playsInline
          aria-label={t('scan.cameraView')}
          style={{ width: '100%', maxWidth: 360, marginTop: 12 }}
        />
      )}
    </Card>
  );
}
