/**
 * Tactical Browser Notifications Engine using Web Notification API
 * Alerts the operator on autonomous order executions, TP/SL hits, and critical DEFCON changes
 * even when the tab is in the background or minimized.
 */

export class TacticalNotificationService {
  private static isPermissionRequested = false;

  public static isSupported(): boolean {
    return typeof window !== 'undefined' && 'Notification' in window;
  }

  public static getPermission(): NotificationPermission {
    if (!this.isSupported()) return 'denied';
    return Notification.permission;
  }

  public static async requestPermission(): Promise<boolean> {
    if (!this.isSupported()) return false;
    try {
      this.isPermissionRequested = true;
      const perm = await Notification.requestPermission();
      return perm === 'granted';
    } catch (e) {
      console.warn('Error requesting notification permission:', e);
      return false;
    }
  }

  public static notify(title: string, body: string, tag?: string) {
    if (!this.isSupported()) return;

    if (Notification.permission === 'granted') {
      try {
        const notif = new Notification(title, {
          body,
          tag: tag || 'ares-tactical',
          icon: '/favicon.ico',
          badge: '/favicon.ico',
          silent: false,
        });

        notif.onclick = () => {
          window.focus();
          notif.close();
        };

        // Auto close notification after 8 seconds
        setTimeout(() => notif.close(), 8000);
      } catch (err) {
        console.warn('Could not display notification:', err);
      }
    }
  }

  // Pre-configured Tactical Events
  public static notifyOrderExecution(symbol: string, side: string, leverage: number, price: number) {
    this.notify(
      `⚡ ARES-X: ORDEN AUTÓNOMA EJECUTADA`,
      `Vector ${side} ${leverage}x en ${symbol} a $${price.toLocaleString()}. Orden enviada y verificada.`,
      `order-${Date.now()}`
    );
  }

  public static notifyTakeProfit(symbol: string, pnl: number) {
    this.notify(
      `🏆 ARES-X: TAKE PROFIT ALCANZADO`,
      `Objetivo cumplido en ${symbol}. Beneficio asegurado: +$${pnl.toFixed(2)} USDC.`,
      `tp-${Date.now()}`
    );
  }

  public static notifyStopLoss(symbol: string, pnl: number) {
    this.notify(
      `🛑 ARES-X: STOP LOSS ACTIVADO`,
      `Defensa de capital activada en ${symbol}. Posición cerrada a nivel de invalidación ($${pnl.toFixed(2)} USDC).`,
      `sl-${Date.now()}`
    );
  }

  public static notifyOracleBlocked(varPct: number) {
    this.notify(
      `⛔ ARES-X: ALERTA CRÍTICA DEL ORÁCULO`,
      `BTC 1H se ha tornado en ROJO (${varPct}%). Nuevas compras y ventas quedan bloqueadas de inmediato.`,
      `oracle-block`
    );
  }
}
