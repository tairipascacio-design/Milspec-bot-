import React, { useState } from 'react';
import {
  Smartphone,
  Download,
  X,
  ShieldCheck,
  CheckCircle,
  Loader2,
  AlertTriangle,
} from 'lucide-react';
import { tacticalAudio } from '../utils/audio';
import { triggerDirectApkDownload } from './PWAInstallButton';

interface MobileAppModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const MobileAppModal: React.FC<MobileAppModalProps> = ({ isOpen, onClose }) => {
  const [downloading, setDownloading] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  if (!isOpen) return null;

  const handleDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    setStatusMsg(null);
    tacticalAudio.playClick();
    try {
      await triggerDirectApkDownload();
      tacticalAudio.playVictory();
      setStatusMsg({
        type: 'ok',
        text: 'ARES-X.apk descargado correctamente. Ábrelo desde tus descargas para instalar en Android.',
      });
    } catch (err: any) {
      setStatusMsg({
        type: 'err',
        text: err?.message || 'Error descargando el APK. Intenta con el botón alternativo de enlace directo abajo.',
      });
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6 bg-black/85 backdrop-blur-md">
      <div className="relative w-full max-w-lg bg-[#070d14] border-2 border-emerald-500/70 rounded-lg tactical-box flex flex-col shadow-[0_0_35px_rgba(16,185,129,0.3)] overflow-hidden font-mono-military text-slate-200">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-emerald-900/60 bg-[#091522] px-4 py-3">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded bg-emerald-950 border border-emerald-500/50 text-emerald-400">
              <Smartphone className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-warfare text-sm sm:text-base font-bold text-white uppercase tracking-wider">
                APK NATIVO STANDALONE (ARES-X.apk)
              </h2>
              <p className="text-[10px] text-emerald-300">
                Android API 35 (Android 15) · App autónoma on-chain sin errores 403
              </p>
            </div>
          </div>

          <button
            onClick={() => {
              tacticalAudio.playClick();
              onClose();
            }}
            className="p-1 rounded text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-4 space-y-3.5 text-xs">
          <div className="bg-black/70 p-4 rounded border border-emerald-500/60 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[10px]">
              <span className="text-emerald-300 font-bold flex items-center gap-1">
                <CheckCircle className="w-3.5 h-3.5" />
                com.aresx.terminal · v3.0.2 (targetSdk 35)
              </span>
              <span className="px-1.5 py-0.5 rounded bg-emerald-950 border border-emerald-500/50 text-emerald-300 font-bold">
                100% AUTÓNOMA NATIVA
              </span>
            </div>

            <button
              type="button"
              onClick={handleDownload}
              disabled={downloading}
              className="w-full py-3 px-4 rounded bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500 disabled:opacity-60 text-white font-warfare font-extrabold text-xs sm:text-sm uppercase tracking-wider flex items-center justify-center gap-2 shadow-[0_0_20px_rgba(16,185,129,0.45)] cursor-pointer"
            >
              {downloading ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Download className="w-4 h-4 animate-bounce" />
              )}
              <span>{downloading ? 'DESCARGANDO ARES-X.apk...' : 'DESCARGAR ARES-X.apk AHORA'}</span>
            </button>

            <a
              href="/api/mobile/download-apk"
              download="ARES-X.apk"
              onClick={() => tacticalAudio.playClick()}
              className="w-full py-2 px-3 rounded bg-slate-900 hover:bg-slate-800 border border-cyan-500/50 text-cyan-300 font-bold text-[11px] uppercase flex items-center justify-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5" />
              <span>DESCARGA ALTERNATIVA DEL GESTOR DE ARCHIVOS</span>
            </a>

            {statusMsg && (
              <div
                className={`p-2.5 rounded border text-[11px] flex items-start gap-2 ${
                  statusMsg.type === 'ok'
                    ? 'bg-emerald-950/60 border-emerald-500/60 text-emerald-200'
                    : 'bg-rose-950/60 border-rose-500/60 text-rose-200'
                }`}
              >
                {statusMsg.type === 'err' ? (
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                ) : (
                  <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                )}
                <span>{statusMsg.text}</span>
              </div>
            )}
          </div>

          <div className="bg-[#091522] p-3 rounded border border-slate-800 space-y-1.5 text-[11px] text-slate-300">
            <p className="text-white font-bold">Incluye el terminal completo embebido:</p>
            <p>1. Compilado con <strong className="text-emerald-300">Android SDK 35 (Android 15)</strong> y firma V1+V2+V3.</p>
            <p>2. Corre en servidor nativo local dentro de tu celular: conecta directo a <strong className="text-cyan-300">Hyperliquid L1 y Arbitrum</strong> sin errores 403.</p>
          </div>
        </div>

        {/* Footer */}
        <div className="border-t border-emerald-900/50 bg-[#091522] px-4 py-2.5 flex items-center justify-between text-xs">
          <span className="text-[10px] text-slate-400 flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
            Android 7.0 – Android 16 compatible
          </span>
          <button
            onClick={() => {
              tacticalAudio.playClick();
              onClose();
            }}
            className="px-4 py-1.5 rounded bg-cyan-600 hover:bg-cyan-500 text-white font-bold text-xs uppercase cursor-pointer"
          >
            CERRAR
          </button>
        </div>
      </div>
    </div>
  );
};
