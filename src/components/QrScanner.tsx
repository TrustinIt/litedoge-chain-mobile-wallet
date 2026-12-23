import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { X } from 'lucide-react';
import { holdAutoLock } from '../lib/lockguard';

/**
 * Full-screen camera scanner for QR codes. It decodes frames on the device with jsQR.
 * The camera is released when the scanner closes.
 */
export function QrScanner({
  open,
  onClose,
  onResult,
}: {
  open: boolean;
  onClose: () => void;
  onResult: (text: string) => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const resultRef = useRef(onResult);
  const closeRef = useRef(onClose);
  resultRef.current = onResult;
  closeRef.current = onClose;
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let stream: MediaStream | null = null;
    let cancelled = false;
    let frame = 0;
    let lastScan = 0;
    const releaseLock = holdAutoLock();
    setError(null);
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });

    const stop = () => {
      cancelled = true;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      if (stream) {
        for (const track of stream.getTracks()) track.stop();
      }
      stream = null;
    };

    const scan = (now: number) => {
      if (cancelled) return;
      const video = videoRef.current;
      if (video && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0 && context && now - lastScan >= 110) {
        lastScan = now;
        const scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
        const width = Math.max(1, Math.round(video.videoWidth * scale));
        const height = Math.max(1, Math.round(video.videoHeight * scale));
        canvas.width = width;
        canvas.height = height;
        context.drawImage(video, 0, 0, width, height);
        try {
          const pixels = context.getImageData(0, 0, width, height);
          const found = jsQR(pixels.data, width, height, { inversionAttempts: 'attemptBoth' });
          if (found && found.data) {
            stop();
            resultRef.current(found.data);
            closeRef.current();
            return;
          }
        } catch {
          // A single bad frame does not stop the scanner.
        }
      }
      frame = requestAnimationFrame(scan);
    };

    const start = async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera is not available.');
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
        if (cancelled) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play().catch(() => undefined);
        frame = requestAnimationFrame(scan);
      } catch (cameraError) {
        if (cancelled) return;
        const name = (cameraError as { name?: string })?.name || '';
        if (name === 'NotAllowedError' || name === 'SecurityError') {
          setError('Camera access was blocked. Allow the camera for this app, or paste the address.');
        } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
          setError('No camera was found. Paste the address instead.');
        } else {
          setError('The camera is not available. Paste the address instead.');
        }
      }
    };
    void start();

    return () => {
      stop();
      releaseLock();
    };
  }, [open]);

  if (!open) return null;
  return (
    <div className="scanner-overlay" role="dialog" aria-modal="true" aria-label="Scan QR code">
      <div className="scanner-card">
        <div className="scanner-head">
          <strong>Scan a LiteDoge QR code</strong>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close scanner">
            <X size={20} />
          </button>
        </div>
        {error ? (
          <div className="scanner-error">{error}</div>
        ) : (
          <div className="scanner-video-wrap">
            <video ref={videoRef} className="scanner-video" muted playsInline />
            <div className="scanner-frame" aria-hidden="true" />
          </div>
        )}
        <p className="field-hint">Point the camera at an address QR code or a LiteDoge payment QR code. If the camera does not open, paste the address instead. Much easy.</p>
      </div>
    </div>
  );
}
