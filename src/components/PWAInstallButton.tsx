import React, { useState } from 'react';
import { Download, Smartphone, Loader2 } from 'lucide-react';
import { tacticalAudio } from '../utils/audio';

interface PWAInstallButtonProps {
  onOpenMobileModal: () => void;
}

export async function triggerDirectApkDownload(): Promise<void> {
  const res = await fetch('/api/mobile/download-apk', {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Error HTTP ${res.status}: ${txt.slice(0, 120)}`);
  }
  if (contentType.includes('text/html')) {
    throw new Error('La sesión devolvió HTML en lugar del APK. Intenta desde el botón de descarga directa.');
  }

  const rawBuffer = await res.arrayBuffer();
  if (rawBuffer.byteLength < 10000) {
    throw new Error('El archivo APK recibido está incompleto.');
  }

  const apkBlob = new Blob([rawBuffer], {
    type: 'application/vnd.android.package-archive',
  });
  const blobUrl = URL.createObjectURL(apkBlob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = 'ARES-X.apk';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ onOpenMobileModal }) => {
  const [downloading, setDownloading] = useState(false);

  const handleDownloadClick = async () => {
    if (downloading) return;
    setDownloading(true);
    tacticalAudio.playClick();
    try {
      await triggerDirectApkDownload();
      tacticalAudio.playVictory();
    } catch {
      onOpenMobileModal();
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="flex items-center gap-1">
      <button
        type="button"
        onClick={handleDownloadClick}
        disabled={downloading}
        className="flex items-center gap-1.5 px-2.5 py-1 rounded bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500 disabled:opacity-70 border border-emerald-400 text-white text-[11px] font-warfare font-bold uppercase shadow-[0_0_12px_rgba(16,185,129,0.45)] transition-all cursor-pointer"
        title="Descargar e instalar el APK nativo Android 15 (targetSdk 35) de ARES-X"
      >
        {downloading ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
        ) : (
          <Download className="w-3.5 h-3.5 animate-bounce" />
        )}
        <span>{downloading ? 'BAJANDO APK...' : 'DESCARGAR APK'}</span>
      </button>

      <button
        type="button"
        onClick={() => {
          tacticalAudio.playClick();
          onOpenMobileModal();
        }}
        className="p-1 rounded bg-slate-900/90 hover:bg-slate-800 border border-emerald-500/40 text-emerald-300 cursor-pointer"
        title="Opciones de descarga APK nativo Android"
      >
        <Smartphone className="w-3.5 h-3.5" />
      </button>
    </div>
  );
};
