import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { CryptoAsset, CandleData, Position, OrderSide, MarginMode } from '../types/trading';
import { ProtocolId, Web3WalletState } from '../types/protocols';
import { BtcOracleData } from '../services/btcOracleEngine';
import {
  SweepSignal,
  FalseBreakoutSignal,
  FakeSweepSignal,
} from '../services/sweepDetector';
import { UnifiedBrainEngine, UnifiedBrainVerdict } from '../services/unifiedBrain';
import {
  AutonomousAiStatus,
  SweepHunterTradeLog,
  SweepHunterDecision,
  AdaptiveLearningProfile,
} from '../types/sweepHunter';
import { tacticalAudio } from '../utils/audio';
import { TacticalNotificationService } from '../utils/browserNotifications';
import { ProtocolEnginesService } from '../services/protocolEngines';
import { HyperliquidExchangeService } from '../utils/hyperliquidExchange';
import { safeReadJson } from '../utils/safeFetch';
import {
  ARES_RISK_CONFIG,
  evaluateEscudoVerdePlus,
  buildDeterministicCloid,
  clampSignalTtlMs,
} from '../config/aresRiskConfig';
import type { CloudTelemetryState } from './useMarketStream';

export const DEFAULT_ADAPTIVE_LEARNING_PROFILE: AdaptiveLearningProfile = {
  totalTradesRecorded: 0,
  closedTradesCount: 0,
  wins: 0,
  losses: 0,
  winRatePct: 0,
  totalLearnedPnl: 0,
  profitFactor: 1.0,
  consecutiveLosses: 0,
  adaptiveMinWickRatio: 0.4,
  adaptiveMinConfidence: 60,
  adaptiveLeverageCap: ARES_RISK_CONFIG.maxLeverage,
  kellyScaleFactor: ARES_RISK_CONFIG.kellyFractionInitial,
  strategyStats: [],
  symbolSideStats: [],
  penalizedPatterns: [],
  reinforcedPatterns: [],
  learnedInsights: [
    'Calibración base activa: 5x ISOLATED + Kelly 1/2 (< 20 trades). Cada operación cerrada o fill real L1 recalibra la IA.',
  ],
  lastUpdatedAt: Date.now(),
};

interface UseSweepHunterAutonomousProps {
  assets: CryptoAsset[];
  activeAsset: CryptoAsset;
  isLivePriceSynced: boolean;
  candles: CandleData[];
  cvdDelta: number;
  oracleData: BtcOracleData;
  orderbookImbalance: number;
  selectedProtocol: ProtocolId;
  walletState: Web3WalletState;
  positions: Position[];
  onExecuteOrder: (order: {
    id?: string;
    symbol: string;
    side: OrderSide;
    margin: number;
    leverage: number;
    marginMode: MarginMode;
    takeProfit?: number;
    stopLoss?: number;
    initialStopLoss?: number;
    protocol: ProtocolId;
    txHash?: string;
    entryPriceOverride?: number;
    source?: 'AUTONOMOUS_AI' | 'MANUAL_OPERATOR';
  }) => void;
  onClosePosition: (id: string, partial?: boolean) => void;
  onSetBreakEven: (id: string) => void;
  onUpdateStopLoss: (id: string, newStopLoss: number) => void;
  btcCandles15m?: CandleData[];
  btcPrice?: number;
  cloudTelemetry?: CloudTelemetryState;
  bestBid?: number;
  bestAsk?: number;
}

export function useSweepHunterAutonomous({
  assets,
  activeAsset,
  isLivePriceSynced,
  candles,
  cvdDelta,
  oracleData,
  orderbookImbalance,
  selectedProtocol,
  walletState,
  positions,
  onExecuteOrder,
  onClosePosition,
  onSetBreakEven,
  onUpdateStopLoss,
  btcCandles15m = [],
  btcPrice,
  cloudTelemetry,
  bestBid,
  bestAsk,
}: UseSweepHunterAutonomousProps) {
  // Autonomy switch state: ON / OFF (OFF NEVER closes open positions)
  const [isAiAutonomyEnabled, setIsAiAutonomyEnabled] = useState<boolean>(() => {
    try {
      if (typeof window === 'undefined') return false;
      return localStorage.getItem('ares_ai_autonomy_enabled') === 'true';
    } catch {
      return false;
    }
  });
  const [autonomousStatus, setAutonomousStatus] = useState<AutonomousAiStatus>(() => {
    try {
      if (typeof window !== 'undefined' && localStorage.getItem('ares_ai_autonomy_enabled') === 'true') {
        return 'MONITORING';
      }
    } catch {
      // Ignore storage error
    }
    return 'OFF';
  });

  // Persisted trade logs, decision history, adaptive learning profile, and shield activity
  const [tradeLogs, setTradeLogs] = useState<SweepHunterTradeLog[]>([]);
  const [decisionHistory, setDecisionHistory] = useState<SweepHunterDecision[]>([]);
  const [lastDecision, setLastDecision] = useState<SweepHunterDecision | null>(null);
  const [learningProfile, setLearningProfile] = useState<AdaptiveLearningProfile>(
    DEFAULT_ADAPTIVE_LEARNING_PROFILE
  );
  const [shieldStatusMessage, setShieldStatusMessage] = useState<string>(
    'ESCUDO VERDE PLUS ACTIVO: BE en +1.0R (+0.15% fees) · Trailing +1.5R (0.8R) · Parciales 50% solo si nocional ≥ $30'
  );

  // Timestamp & concurrency references
  const lastExecutionTimeRef = useRef<number>(0);
  const lastMultiScanTimeRef = useRef<number>(0);
  const isExecutingRef = useRef<boolean>(false);
  const closingPositionIdsRef = useRef<Set<string>>(new Set());
  const partialLockedIdsRef = useRef<Set<string>>(new Set());
  const feeBreakEvenIdsRef = useRef<Set<string>>(new Set());
  const initialSlMapRef = useRef<Map<string, number>>(new Map());
  const hlInitialSlMapRef = useRef<Map<string, number>>(new Map());
  const hlLastSlSentRef = useRef<Map<string, number>>(new Map());
  const hlPartialLockedRef = useRef<Set<string>>(new Set());
  const prevHlOpenMapRef = useRef<Map<string, { coin: string; unrealizedPnl: number }>>(new Map());
  const lastSyncedFillsSigRef = useRef<string>('');
  const tradeLogsRef = useRef<SweepHunterTradeLog[]>([]);

  useEffect(() => {
    tradeLogsRef.current = tradeLogs;
  }, [tradeLogs]);

  const [signalTtlMs, setSignalTtlMsState] = useState<number>(ARES_RISK_CONFIG.signalTtlDefaultMs);
  const [nowClock, setNowClock] = useState<number>(() => Date.now());
  const signalEpochRef = useRef<{ signature: string; issuedAt: number }>({
    signature: '',
    issuedAt: Date.now(),
  });

  const setSignalTtlMs = useCallback((nextTtlMs: number) => {
    setSignalTtlMsState(clampSignalTtlMs(nextTtlMs));
  }, []);

  // Stamp signalIssuedAt once per new BTC/asset 15m candle epoch so 5-10s TTL window counts down cleanly
  const activeCandleTime = candles.length ? candles[candles.length - 1]?.time || 0 : 0;
  const btcLeaderCandleTime = btcCandles15m.length ? btcCandles15m[btcCandles15m.length - 1]?.time || 0 : 0;
  const epochSignature = `${activeAsset.symbol}:${activeCandleTime}:${btcLeaderCandleTime}`;
  if (signalEpochRef.current.signature !== epochSignature) {
    signalEpochRef.current = { signature: epochSignature, issuedAt: Date.now() };
  }

  useEffect(() => {
    const timer = setInterval(() => setNowClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  // Parse numeric balance
  const numericUsdcBalance = parseFloat(walletState.usdcBalance.replace(/[^0-9.]/g, '')) || 0;

  // LIVE UNIFIED MASTER BRAIN SYNTHESIS (5 Signal Engines + BTC Líder -> Alta Beta + Volatilidad + TTL + Anti-Top + 5x Sizing)
  const unifiedVerdict: UnifiedBrainVerdict = useMemo(
    () =>
      UnifiedBrainEngine.synthesize({
        symbol: activeAsset.symbol,
        price: activeAsset.currentPrice,
        candles,
        cvdDelta,
        orderbookImbalance,
        oracleData,
        usdcBalance: numericUsdcBalance,
        maxAssetLeverage: Math.min(ARES_RISK_CONFIG.maxLeverage, activeAsset.maxLeverage),
        learningProfile,
        btcCandles: btcCandles15m,
        btcPrice: btcPrice || oracleData.price,
        signalIssuedAt: signalEpochRef.current.issuedAt,
        signalTtlMs,
        now: nowClock,
      }),
    [
      activeAsset.symbol,
      activeAsset.currentPrice,
      activeAsset.maxLeverage,
      candles,
      cvdDelta,
      orderbookImbalance,
      oracleData,
      numericUsdcBalance,
      learningProfile,
      btcCandles15m,
      btcPrice,
      signalTtlMs,
      nowClock,
    ]
  );

  // Hydrate persisted trade memory & adaptive learning on mount
  useEffect(() => {
    let active = true;
    fetch('/api/memory/state')
      .then((res) => (res.ok ? safeReadJson(res, 'Memoria Estado') : null))
      .then((data) => {
        if (!active || !data) return;
        if (Array.isArray(data.tradeHistory)) {
          setTradeLogs(data.tradeHistory);
        }
        if (Array.isArray(data.decisionHistory)) {
          setDecisionHistory(data.decisionHistory);
          if (data.decisionHistory.length > 0) {
            setLastDecision(data.decisionHistory[0]);
          }
        }
        if (data.learningProfile) {
          setLearningProfile(data.learningProfile);
        }
        if (typeof data.isAiAutonomyEnabled === 'boolean') {
          const savedLocal = localStorage.getItem('ares_ai_autonomy_enabled');
          if (savedLocal === null) {
            setIsAiAutonomyEnabled(data.isAiAutonomyEnabled);
            localStorage.setItem('ares_ai_autonomy_enabled', String(data.isAiAutonomyEnabled));
            setAutonomousStatus(data.isAiAutonomyEnabled ? 'MONITORING' : 'OFF');
          }
        }
      })
      .catch((err) => console.warn('Could not hydrate AI memory:', err));

    return () => {
      active = false;
    };
  }, []);

  // Auto-hydrate Memoria & Aprendizaje from real Hyperliquid userFills whenever fills arrive/update
  useEffect(() => {
    const fills = walletState.hyperliquidState?.recentFills;
    if (!Array.isArray(fills) || fills.length === 0) return;

    const latestFill = fills[0] || {};
    const sig = `${fills.length}:${latestFill.tid || latestFill.hash || latestFill.time || ''}`;
    if (sig === lastSyncedFillsSigRef.current) return;
    lastSyncedFillsSigRef.current = sig;

    fetch('/api/memory/sync-fills', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fills }),
    })
      .then((res) => (res.ok ? safeReadJson(res, 'Sync Fills L1') : null))
      .then((data) => {
        if (!data) return;
        if (Array.isArray(data.tradeHistory)) {
          setTradeLogs(data.tradeHistory);
        }
        if (data.learningProfile) {
          setLearningProfile(data.learningProfile);
        }
      })
      .catch(() => {});
  }, [walletState.hyperliquidState?.recentFills]);

  // Persist a trade open/close event and recompute AI adaptive weights on backend
  const recordTradeEvent = useCallback(async (trade: SweepHunterTradeLog) => {
    setTradeLogs((prev) => {
      const idx = prev.findIndex((t) => t.id === trade.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { ...next[idx], ...trade };
        return next;
      }
      return [trade, ...prev.slice(0, 199)];
    });

    try {
      const res = await fetch('/api/memory/record-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trade }),
      });
      if (res.ok) {
        const data = await safeReadJson(res, 'Registro Trade');
        if (data.learningProfile) {
          setLearningProfile(data.learningProfile);
        }
        if (Array.isArray(data.tradeHistory)) {
          setTradeLogs(data.tradeHistory);
        }
      }
    } catch (err) {
      console.warn('Could not persist trade event:', err);
    }
  }, []);

  // Persist a decision event to backend
  const recordDecisionEvent = useCallback(async (decision: SweepHunterDecision) => {
    setLastDecision(decision);
    setDecisionHistory((prev) => {
      const filtered = prev.filter((d) => d.id !== decision.id);
      return [decision, ...filtered.slice(0, 49)];
    });

    try {
      await fetch('/api/memory/record-decision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision }),
      });
    } catch {
      // silent background sync
    }
  }, []);

  // Reset all learned AI memory
  const resetLearnedMemory = useCallback(async () => {
    try {
      const res = await fetch('/api/memory/reset', { method: 'POST' });
      if (res.ok) {
        const data = await safeReadJson(res, 'Reset Memoria');
        setTradeLogs(data.memory?.tradeHistory || []);
        setDecisionHistory(data.memory?.decisionHistory || []);
        setLastDecision(null);
        setLearningProfile(data.memory?.learningProfile || DEFAULT_ADAPTIVE_LEARNING_PROFILE);
        lastSyncedFillsSigRef.current = '';
        tacticalAudio.playClick();
      }
    } catch (err) {
      console.warn('Failed resetting memory:', err);
    }
  }, []);

  // Toggle autonomy switch ON / OFF (OFF NEVER closes open positions)
  const toggleAiAutonomy = useCallback(() => {
    tacticalAudio.playClick();
    setIsAiAutonomyEnabled((prev) => {
      const next = !prev;
      localStorage.setItem('ares_ai_autonomy_enabled', String(next));
      if (next) {
        tacticalAudio.playVictory();
        if (!oracleData.gate.allowLong && !oracleData.gate.allowShort) {
          setAutonomousStatus('BLOCKED_ORACLE_RED');
          tacticalAudio.speakTacticalVoice('Cerebro único armado en espera: enlace L1 degradado.');
        } else {
          setAutonomousStatus('MONITORING');
          tacticalAudio.speakTacticalVoice(
            'Cerebro único armado en 5x aislado con Kelly un medio y Escudo Verde Plus.'
          );
        }
      } else {
        setAutonomousStatus('OFF');
        tacticalAudio.speakTacticalVoice(
          'Autonomía pausada. Posiciones abiertas permanecen intactas bajo Escudo Verde Plus.'
        );
      }
      return next;
    });
  }, [oracleData.gate.allowLong, oracleData.gate.allowShort]);

  // "ESCUDO VERDE PLUS": BE en +1.0R (+0.15% fees), Trailing +1.5R (0.8R), parcial 50% solo si nocional >= $30
  useEffect(() => {
    if (!isLivePriceSynced || !positions.length) return;

    positions.forEach((pos) => {
      if (closingPositionIdsRef.current.has(pos.id)) return;
      const assetLive = assets.find((a) => a.symbol === pos.symbol);
      const markPrice = assetLive ? assetLive.currentPrice : pos.markPrice;
      if (!markPrice || markPrice <= 0) return;

      // Preserve initial SL distance so currentR stays calibrated after BE moves SL
      let initialSl = initialSlMapRef.current.get(pos.id) || pos.initialStopLoss;
      if (!initialSl || initialSl <= 0) {
        const candidateSl =
          pos.stopLoss && pos.stopLoss > 0
            ? pos.stopLoss
            : Number((pos.side === 'LONG' ? pos.entryPrice * 0.985 : pos.entryPrice * 1.015).toFixed(2));
        const isAlreadyAtBe =
          pos.side === 'LONG' ? candidateSl >= pos.entryPrice : candidateSl <= pos.entryPrice;
        initialSl = isAlreadyAtBe
          ? Number((pos.side === 'LONG' ? pos.entryPrice * 0.985 : pos.entryPrice * 1.015).toFixed(2))
          : candidateSl;
        initialSlMapRef.current.set(pos.id, initialSl);
      }

      // 1. Take Profit hit check
      if (pos.takeProfit) {
        const isTpHit =
          pos.side === 'LONG' ? markPrice >= pos.takeProfit : markPrice <= pos.takeProfit;

        if (isTpHit) {
          closingPositionIdsRef.current.add(pos.id);
          tacticalAudio.playCashRegister();
          tacticalAudio.speakTacticalVoice(
            `Take profit alcanzado en ${pos.symbol}. Plata asegurada en USDC.`
          );
          TacticalNotificationService.notifyTakeProfit(pos.symbol, pos.pnl);
          onClosePosition(pos.id);

          const existing = tradeLogsRef.current.find(
            (t) => t.id === pos.id || (t.symbol === pos.symbol && t.status === 'OPEN')
          );

          const closedTrade: SweepHunterTradeLog = existing
            ? {
                ...existing,
                status: 'CLOSED_TP',
                exitPrice: markPrice,
                pnl: Number(pos.pnl.toFixed(2)),
                roe: Number(pos.roe.toFixed(2)),
                closedAt: Date.now(),
              }
            : {
                id: pos.id,
                timestamp: pos.openedAt,
                closedAt: Date.now(),
                symbol: pos.symbol,
                side: pos.side,
                entryPrice: pos.entryPrice,
                exitPrice: markPrice,
                margin: pos.margin,
                leverage: pos.leverage,
                takeProfit: pos.takeProfit,
                stopLoss: pos.stopLoss || 0,
                status: 'CLOSED_TP',
                pnl: Number(pos.pnl.toFixed(2)),
                roe: Number(pos.roe.toFixed(2)),
                strategyUsed: 'Cerebro Único · Take Profit',
                reason: 'Objetivo TP alcanzado bajo supervisión del Escudo Verde Plus.',
                protocol: (pos.protocol || selectedProtocol) as ProtocolId,
                txHash: `0x${pos.id}`,
                source: 'AUTONOMOUS_AI',
              };

          recordTradeEvent(closedTrade);
          setShieldStatusMessage(`TP COBRADO en ${pos.symbol}: +$${pos.pnl.toFixed(2)} USDC asegurados.`);
          return;
        }
      }

      // 2. Stop Loss (or Trailing Profit Stop!) hit check
      if (pos.stopLoss) {
        const isSlHit =
          pos.side === 'LONG' ? markPrice <= pos.stopLoss : markPrice >= pos.stopLoss;

        if (isSlHit) {
          closingPositionIdsRef.current.add(pos.id);
          const isProfitExit = pos.pnl > 0;
          if (isProfitExit) {
            tacticalAudio.playCashRegister();
            tacticalAudio.speakTacticalVoice(
              `Trailing stop verde ejecutado en ${pos.symbol}. Saliendo en positivo.`
            );
            TacticalNotificationService.notifyTakeProfit(pos.symbol, pos.pnl);
          } else {
            tacticalAudio.playKlaxon();
            tacticalAudio.speakTacticalVoice(`Stop loss ejecutado en ${pos.symbol}. Capital defendido.`);
            TacticalNotificationService.notifyStopLoss(pos.symbol, pos.pnl);
          }
          onClosePosition(pos.id);

          const existing = tradeLogsRef.current.find(
            (t) => t.id === pos.id || (t.symbol === pos.symbol && t.status === 'OPEN')
          );

          const closedTrade: SweepHunterTradeLog = existing
            ? {
                ...existing,
                status: isProfitExit ? 'CLOSED_TP' : 'CLOSED_SL',
                exitPrice: markPrice,
                pnl: Number(pos.pnl.toFixed(2)),
                roe: Number(pos.roe.toFixed(2)),
                closedAt: Date.now(),
              }
            : {
                id: pos.id,
                timestamp: pos.openedAt,
                closedAt: Date.now(),
                symbol: pos.symbol,
                side: pos.side,
                entryPrice: pos.entryPrice,
                exitPrice: markPrice,
                margin: pos.margin,
                leverage: pos.leverage,
                takeProfit: pos.takeProfit || 0,
                stopLoss: pos.stopLoss,
                status: isProfitExit ? 'CLOSED_TP' : 'CLOSED_SL',
                pnl: Number(pos.pnl.toFixed(2)),
                roe: Number(pos.roe.toFixed(2)),
                strategyUsed: isProfitExit
                  ? 'Cerebro Único · Trailing Verde Asegurado'
                  : 'Cerebro Único · Stop Defensivo',
                reason: isProfitExit
                  ? 'Trailing stop del Escudo Verde Plus cerró la operación en ganancia neta.'
                  : 'Stop loss ejecutado; patrón registrado para calibración anti-pérdida.',
                protocol: (pos.protocol || selectedProtocol) as ProtocolId,
                txHash: `0x${pos.id}`,
                source: 'AUTONOMOUS_AI',
              };

          recordTradeEvent(closedTrade);
          return;
        }
      }

      // 3. Evaluate Escudo Verde Plus (+1.0R BE -> +0.15%, +1.5R Trailing 0.8R, partials >= $30)
      const notionalUsd = pos.margin * pos.leverage;
      const escudo = evaluateEscudoVerdePlus({
        side: pos.side,
        entryPrice: pos.entryPrice,
        initialSl,
        markPrice,
        currentSl: pos.stopLoss || 0,
        notionalUsd,
        partialTaken: Boolean(pos.partialTaken) || partialLockedIdsRef.current.has(pos.id),
      });

      if (escudo.takePartial50 && !partialLockedIdsRef.current.has(pos.id)) {
        partialLockedIdsRef.current.add(pos.id);
        onClosePosition(pos.id, true);
        tacticalAudio.playCashRegister();
        tacticalAudio.speakTacticalVoice(
          `Escudo Verde Plus cobró 50 por ciento en ${pos.symbol}. Resto protegido.`
        );
        setShieldStatusMessage(`ESCUDO VERDE PLUS (${pos.symbol}): ${escudo.reason}`);
      }

      if (escudo.moveSlTo !== null) {
        onUpdateStopLoss(pos.id, escudo.moveSlTo);
        if (escudo.stage === 'BREAK_EVEN' && !feeBreakEvenIdsRef.current.has(pos.id)) {
          feeBreakEvenIdsRef.current.add(pos.id);
          tacticalAudio.playVictory();
          tacticalAudio.speakTacticalVoice(
            `Seguro Break Even en 1R activado en ${pos.symbol}. Comisiones L1 cubiertas.`
          );
        }
        setShieldStatusMessage(`ESCUDO VERDE PLUS (${pos.symbol}): ${escudo.reason}`);
      }
    });
  }, [
    assets,
    isLivePriceSynced,
    positions,
    onClosePosition,
    onSetBreakEven,
    onUpdateStopLoss,
    recordTradeEvent,
    selectedProtocol,
  ]);

  // "SEGURO BREAK-EVEN & ESCUDO VERDE ON-CHAIN": Automatically protect ALL live Hyperliquid positions synced from L1
  useEffect(() => {
    if (!isLivePriceSynced) return;
    const agentPk = walletState.agentWallet?.privateKey;
    const hlPositions = walletState.hyperliquidState?.positions || [];
    const openOrders = walletState.hyperliquidState?.openOrders || [];

    // Detect if a previously tracked HL L1 position closed with positive PnL -> play cash register sound
    const nextOpenMap = new Map<string, { coin: string; unrealizedPnl: number }>();
    hlPositions.forEach((item: any) => {
      const p = item?.position;
      const coin = String(p?.coin || '').toUpperCase();
      const szi = parseFloat(p?.szi || '0');
      if (coin && Number.isFinite(szi) && Math.abs(szi) > 0) {
        const key = `${coin}:${szi > 0 ? 'LONG' : 'SHORT'}`;
        nextOpenMap.set(key, {
          coin,
          unrealizedPnl: parseFloat(p?.unrealizedPnl || '0') || 0,
        });
      }
    });

    prevHlOpenMapRef.current.forEach((prevVal, key) => {
      if (!nextOpenMap.has(key)) {
        const recentFills = walletState.hyperliquidState?.recentFills || [];
        const latestCoinFill = recentFills.find(
          (f: any) =>
            String(f?.coin || '').toUpperCase() === prevVal.coin &&
            Math.abs(parseFloat(f?.closedPnl || '0')) > 0
        );
        const closedPnl = latestCoinFill
          ? parseFloat(latestCoinFill.closedPnl || '0') - parseFloat(latestCoinFill.fee || '0')
          : prevVal.unrealizedPnl;
        if (closedPnl > 0) {
          tacticalAudio.playCashRegister();
        }
      }
    });
    prevHlOpenMapRef.current = nextOpenMap;

    if (!agentPk || !hlPositions.length) return;

    hlPositions.forEach((item: any) => {
      const p = item?.position;
      if (!p) return;
      const coin = String(p.coin || '').toUpperCase();
      const szi = parseFloat(p.szi || '0');
      const entryPx = parseFloat(p.entryPx || '0');
      if (!coin || !Number.isFinite(szi) || Math.abs(szi) <= 0 || !Number.isFinite(entryPx) || entryPx <= 0) {
        return;
      }

      const posSide: OrderSide = szi > 0 ? 'LONG' : 'SHORT';
      const posKey = `${coin}:${posSide}:${entryPx.toFixed(2)}`;
      const assetLive = assets.find((a) => a.symbol === `${coin}-PERP`);
      const markPrice = assetLive && assetLive.currentPrice > 0 ? assetLive.currentPrice : entryPx;

      const existingOrders = openOrders.filter(
        (ord: any) => String(ord?.coin || '').toUpperCase() === coin && ord?.reduceOnly
      );

      // Find current protective SL order on-chain
      let currentOnChainSl = 0;
      existingOrders.forEach((ord: any) => {
        const trigPx = parseFloat(ord?.triggerPx || ord?.limitPx || '0');
        if (!trigPx) return;
        const isSlSide = posSide === 'LONG' ? trigPx < markPrice : trigPx > markPrice;
        if (isSlSide) {
          if (currentOnChainSl === 0) {
            currentOnChainSl = trigPx;
          } else {
            currentOnChainSl =
              posSide === 'LONG'
                ? Math.max(currentOnChainSl, trigPx)
                : Math.min(currentOnChainSl, trigPx);
          }
        }
      });

      let initialSl = hlInitialSlMapRef.current.get(posKey);
      if (!initialSl) {
        const isCurrentLossSl =
          currentOnChainSl > 0 &&
          (posSide === 'LONG' ? currentOnChainSl < entryPx : currentOnChainSl > entryPx);
        initialSl = isCurrentLossSl
          ? currentOnChainSl
          : Number((posSide === 'LONG' ? entryPx * 0.985 : entryPx * 1.015).toFixed(2));
        hlInitialSlMapRef.current.set(posKey, initialSl);
      }

      const lastSentSl = hlLastSlSentRef.current.get(posKey) || currentOnChainSl || 0;
      const notionalUsd = Math.abs(szi) * markPrice;
      const escudo = evaluateEscudoVerdePlus({
        side: posSide,
        entryPrice: entryPx,
        initialSl,
        markPrice,
        currentSl: lastSentSl,
        notionalUsd,
        partialTaken: hlPartialLockedRef.current.has(posKey),
      });

      // Partial 50% only if notionalUsd >= $30
      if (escudo.takePartial50 && !hlPartialLockedRef.current.has(posKey)) {
        hlPartialLockedRef.current.add(posKey);
        HyperliquidExchangeService.placeOrder({
          symbol: `${coin}-PERP`,
          side: posSide === 'LONG' ? 'SHORT' : 'LONG',
          marginUsdc: 0,
          leverage: 1,
          marginMode: ARES_RISK_CONFIG.marginMode,
          price: markPrice,
          reduceOnly: true,
          exactCoinSize: Math.abs(szi) * 0.5,
          agentPrivateKey: agentPk,
        })
          .then(() => {
            tacticalAudio.playCashRegister();
            tacticalAudio.speakTacticalVoice(`Escudo Plus cobró 50 por ciento on-chain en ${coin}.`);
            setShieldStatusMessage(`ESCUDO VERDE PLUS ON-CHAIN (${coin}): ${escudo.reason}`);
          })
          .catch(() => {
            hlPartialLockedRef.current.delete(posKey);
          });
      }

      if (escudo.moveSlTo === null) return;
      const newSl = escudo.moveSlTo;

      const alreadyBetterOnChain =
        currentOnChainSl > 0 &&
        (posSide === 'LONG' ? currentOnChainSl >= newSl * 0.9999 : currentOnChainSl <= newSl * 1.0001);
      if (alreadyBetterOnChain) {
        hlLastSlSentRef.current.set(posKey, currentOnChainSl);
        return;
      }

      const staleSlOids = existingOrders
        .filter((ord: any) => {
          const trigPx = parseFloat(ord?.triggerPx || ord?.limitPx || '0');
          if (!trigPx) return false;
          return posSide === 'LONG' ? trigPx < newSl : trigPx > newSl;
        })
        .map((ord: any) => Number(ord.oid))
        .filter((oid: number) => Number.isFinite(oid) && oid > 0);

      hlLastSlSentRef.current.set(posKey, newSl);
      HyperliquidExchangeService.placeStopLossTrigger({
        coin,
        positionSide: posSide,
        coinSize: Math.abs(szi),
        stopPrice: newSl,
        agentPrivateKey: agentPk,
        cancelOrderOids: staleSlOids,
      })
        .then((res) => {
          if (escudo.stage === 'BREAK_EVEN') {
            tacticalAudio.playVictory();
            tacticalAudio.speakTacticalVoice(
              `Seguro Break Even +0.15% on-chain activado en ${coin}.`
            );
          }
          setShieldStatusMessage(res.message);
        })
        .catch(() => {
          hlLastSlSentRef.current.delete(posKey);
        });
    });
  }, [assets, isLivePriceSynced, walletState.agentWallet?.privateKey, walletState.hyperliquidState]);

  // Execute a unified brain strike cleanly onto the REAL exchange (zero simulation)
  const executeUnifiedStrike = useCallback(
    async (
      verdict: UnifiedBrainVerdict,
      allowGeminiCheck = false,
      targetAssetOverride?: CryptoAsset
    ) => {
      const targetAsset = targetAssetOverride || activeAsset;
      if (!isLivePriceSynced) return false;
      if (!verdict.authorized || verdict.action === 'HOLD') return false;

      // Enforce Directional Oracle + DATA_STALE + 5-10s TTL + Volatility Regime + Anti-Top
      if (!verdict.allowLong && !verdict.allowShort) return false;
      if (verdict.action === 'LONG' && !verdict.allowLong) return false;
      if (verdict.action === 'SHORT' && !verdict.allowShort) return false;
      if (verdict.signalExpiresAt && Date.now() > verdict.signalExpiresAt) {
        setAutonomousStatus('BLOCKED_SAFETY');
        setLastDecision({
          id: `ttl_${Date.now()}`,
          timestamp: Date.now(),
          action: 'HOLD',
          authorized: false,
          confidence: verdict.unifiedScore,
          strategy: `Cerebro Único · Caducidad TTL (${targetAsset.symbol})`,
          reasoning: `EXPIRED_TTL: La señal superó la ventana operativa de ${(verdict.signalTtlMs / 1000).toFixed(0)}s (5-10s). Entrada tardía descartada.`,
          oracleStatus: `BTC 1H ${oracleData.trend1h.variationPct}%`,
          sweepSignal: verdict.sweepSignal.type,
          riskEvaluation: `Anti-Top ${verdict.antiTop.rangePositionPct}% · Régimen ${verdict.volatilityRegime.regime}`,
          threatLevel: 'MEDIO',
          source: 'DETERMINISTIC_ENGINE',
        });
        return false;
      }

      // Respect SKIP_MIN_NOTIONAL without fake fills
      if (!verdict.sizing.allowed || verdict.recommendedMarginUsdc <= 0) {
        setAutonomousStatus('BLOCKED_SAFETY');
        setLastDecision({
          id: `min_ntl_${Date.now()}`,
          timestamp: Date.now(),
          action: 'HOLD',
          authorized: false,
          confidence: verdict.unifiedScore,
          strategy: `Cerebro Único · ${targetAsset.symbol}`,
          reasoning: verdict.sizing.reason || `SKIP_MIN_NOTIONAL (< $${ARES_RISK_CONFIG.minNotionalUsd})`,
          oracleStatus: `BTC 1H ${oracleData.trend1h.variationPct}%`,
          sweepSignal: verdict.sweepSignal.type,
          riskEvaluation: `Balance $${numericUsdcBalance.toFixed(2)} USDC · 5x ISOLATED`,
          threatLevel: 'BAJO',
          source: 'DETERMINISTIC_ENGINE',
        });
        return false;
      }

      // Require real connected wallet & Agent private key
      if (!walletState.address || !walletState.agentWallet?.privateKey) {
        setAutonomousStatus('BLOCKED_SAFETY');
        setLastDecision({
          id: `auth_${Date.now()}`,
          timestamp: Date.now(),
          action: 'HOLD',
          authorized: false,
          confidence: verdict.unifiedScore,
          strategy: 'Cerebro Único · Enlace Agent L1 Requerido',
          reasoning: `Señal ${verdict.action} en ${targetAsset.symbol} lista (${verdict.unifiedScore}%), pero no hay Agent Wallet autorizada para firmar órdenes reales en ${selectedProtocol}. Abre la Bóveda Web3 -> AGENT WALLET L1.`,
          oracleStatus: `BTC 1H ${oracleData.trend1h.color}`,
          sweepSignal: verdict.sweepSignal.type,
          riskEvaluation: 'Sin firma Agent Wallet',
          threatLevel: 'MEDIO',
          source: 'DETERMINISTIC_ENGINE',
        });
        return false;
      }

      let finalLeverage = Math.min(ARES_RISK_CONFIG.maxLeverage, verdict.recommendedLeverage);
      let finalReasoning = verdict.unifiedReasoning;
      let finalConfidence = verdict.unifiedScore;
      let finalVoice = verdict.voiceBrief;

      if (allowGeminiCheck) {
        try {
          const pillarSummary = verdict.pillarVotes
            .map((v) => `${v.pillar}: ${v.vote} (${v.summary})`)
            .join(' | ');

          const evalRes = await fetch('/api/ai/sweep-autonomous-eval', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              symbol: targetAsset.symbol,
              price: targetAsset.currentPrice,
              sweepType: verdict.sweepSignal.type,
              wickRatio: verdict.sweepSignal.wickRatio,
              volumeMultiplier: verdict.sweepSignal.volumeMultiplier,
              falseBreakoutStatus: verdict.falseBreakout.status,
              isTrap: verdict.fakeSweep.isTrap,
              oracleVerdict: oracleData.verdict.type,
              btc1hChangePct: oracleData.trend1h.variationPct,
              isDataStale: oracleData.dataStatus === 'DATA_STALE',
              hasConfirmedSslSweep: verdict.sweepSignal.type === 'SSL_SWEEP_BULLISH',
              hasConfirmedBslSweep: verdict.sweepSignal.type === 'BSL_SWEEP_BEARISH',
              rsi15m: oracleData.rsi15m.value,
              atr1h: oracleData.atr1h.value,
              cvdDelta,
              orderbookImbalance,
              protocol: selectedProtocol,
              unifiedAction: verdict.action,
              unifiedScore: verdict.unifiedScore,
              alignedPillarsCount: verdict.alignedPillarsCount,
              expectedValueR: verdict.expectedValueR,
              pillarSummary,
            }),
          });

          if (evalRes.ok) {
            const evalData = await safeReadJson(evalRes, 'Evaluación Gemini');
            if (!evalData.authorized || (evalData.action !== 'LONG' && evalData.action !== 'SHORT')) {
              await recordDecisionEvent({
                id: Math.random().toString(36).substring(2, 9),
                timestamp: Date.now(),
                action: 'HOLD',
                authorized: false,
                confidence: evalData.confidence || verdict.unifiedScore,
                strategy: 'Cerebro Único ARES-X (Validación Gemini)',
                reasoning: evalData.tacticalReasoning || verdict.unifiedReasoning,
                oracleStatus: `BTC 1H ${oracleData.trend1h.color}`,
                sweepSignal: verdict.sweepSignal.type,
                riskEvaluation: `EV +${verdict.expectedValueR}R | Consenso ${verdict.alignedPillarsCount}/5`,
                threatLevel: evalData.threatLevel || 'BAJO',
                source: 'GEMINI_AI',
              });
              return false;
            }
            finalLeverage = Math.min(
              ARES_RISK_CONFIG.maxLeverage,
              evalData.recommendedLeverage || verdict.recommendedLeverage,
              learningProfile.adaptiveLeverageCap,
              targetAsset.maxLeverage
            );
            finalReasoning = evalData.tacticalReasoning || verdict.unifiedReasoning;
            finalConfidence = evalData.confidence || verdict.unifiedScore;
            finalVoice = evalData.voiceRadio || verdict.voiceBrief;
          }
        } catch {
          // Deterministic unified consensus remains active if Gemini API is unavailable
        }
      }

      const side: OrderSide = verdict.action;
      const tradeId = `trd_${Math.random().toString(36).substring(2, 10)}`;
      const deterministicCloid = buildDeterministicCloid(
        `${targetAsset.symbol}:${side}:${verdict.signalIssuedAt}:${verdict.sweepSignal.type}`
      );

      setAutonomousStatus('EXECUTING');
      lastExecutionTimeRef.current = Date.now();

      try {
        const dispatchResult = await ProtocolEnginesService.dispatchOrder(selectedProtocol, {
          symbol: targetAsset.symbol,
          side,
          margin: verdict.recommendedMarginUsdc,
          leverage: finalLeverage,
          marginMode: ARES_RISK_CONFIG.marginMode,
          price: targetAsset.currentPrice,
          takeProfit: verdict.takeProfit2,
          stopLoss: verdict.stopLoss,
          walletAddress: walletState.address,
          agentWalletAddress: walletState.agentWallet.address,
          agentPrivateKey: walletState.agentWallet.privateKey,
          postOnly: ARES_RISK_CONFIG.makerPostOnly,
          cloid: deterministicCloid,
          signalExpiresAt: verdict.signalExpiresAt,
          bestBid: targetAsset.symbol === activeAsset.symbol ? bestBid : undefined,
          bestAsk: targetAsset.symbol === activeAsset.symbol ? bestAsk : undefined,
        });

        const fillPrice = dispatchResult.filledAvgPx || targetAsset.currentPrice;

        onExecuteOrder({
          id: tradeId,
          symbol: targetAsset.symbol,
          side,
          margin: verdict.recommendedMarginUsdc,
          leverage: finalLeverage,
          marginMode: ARES_RISK_CONFIG.marginMode,
          takeProfit: verdict.takeProfit2,
          stopLoss: verdict.stopLoss,
          initialStopLoss: verdict.stopLoss,
          protocol: selectedProtocol,
          txHash: dispatchResult.txHash,
          entryPriceOverride: fillPrice,
          source: 'AUTONOMOUS_AI',
        });

        TacticalNotificationService.notifyOrderExecution(
          targetAsset.symbol,
          side,
          finalLeverage,
          fillPrice
        );

        const execBadge = `${dispatchResult.executionMode || 'POST_ONLY_MAKER'} · cloid ${(dispatchResult.cloid || deterministicCloid).slice(0, 12)}`;
        const newTradeLog: SweepHunterTradeLog = {
          id: tradeId,
          timestamp: Date.now(),
          symbol: targetAsset.symbol,
          side,
          entryPrice: fillPrice,
          margin: verdict.recommendedMarginUsdc,
          leverage: finalLeverage,
          takeProfit: verdict.takeProfit2,
          stopLoss: verdict.stopLoss,
          status: 'OPEN',
          strategyUsed: `Cerebro Único (${verdict.alignedPillarsCount}/5 · +${verdict.expectedValueR}R · Maker Alo)`,
          reason: `${finalReasoning} | [${execBadge}] ${dispatchResult.protocolResponse}`,
          protocol: selectedProtocol,
          txHash: dispatchResult.txHash,
          source: 'AUTONOMOUS_AI',
          sweepType:
            verdict.sweepSignal.type !== 'NONE'
              ? verdict.sweepSignal.type
              : `UNIFIED_${side}`,
          wickRatio: verdict.sweepSignal.wickRatio,
          volumeMultiplier: verdict.sweepSignal.volumeMultiplier,
          falseBreakoutStatus: verdict.falseBreakout.status,
          rsi15m: oracleData.rsi15m.value,
          atr1h: oracleData.atr1h.value,
          orderbookImbalance,
          cvdDelta,
        };

        await recordTradeEvent(newTradeLog);

        const decision: SweepHunterDecision = {
          id: tradeId,
          timestamp: Date.now(),
          action: side,
          authorized: true,
          confidence: finalConfidence,
          strategy: newTradeLog.strategyUsed,
          reasoning: `${finalReasoning} (${dispatchResult.txHash})`,
          oracleStatus: `BTC 1H ${oracleData.trend1h.color} (${oracleData.trend1h.variationPct >= 0 ? '+' : ''}${oracleData.trend1h.variationPct}%)`,
          sweepSignal: verdict.sweepSignal.type,
          riskEvaluation: `Margen $${verdict.recommendedMarginUsdc} USDC | ${finalLeverage}x ISOLATED | Nocional $${verdict.sizing.notionalUsd}`,
          threatLevel: 'MEDIO',
          source: allowGeminiCheck ? 'GEMINI_AI' : 'DETERMINISTIC_ENGINE',
        };

        await recordDecisionEvent(decision);

        tacticalAudio.playStrikeLaunch(side);
        if (finalVoice) {
          tacticalAudio.speakTacticalVoice(finalVoice);
        }
        return true;
      } catch (execErr: any) {
        tacticalAudio.playKlaxon();
        setAutonomousStatus('BLOCKED_SAFETY');
        setLastDecision({
          id: `err_${Date.now()}`,
          timestamp: Date.now(),
          action: 'HOLD',
          authorized: false,
          confidence: verdict.unifiedScore,
          strategy: `Cerebro Único · Rechazo Real de Exchange (${targetAsset.symbol})`,
          reasoning: execErr?.message || 'Exchange rechazó la ejecución de la orden.',
          oracleStatus: `BTC 1H ${oracleData.trend1h.color}`,
          sweepSignal: verdict.sweepSignal.type,
          riskEvaluation: 'Orden no ejecutada en L1',
          threatLevel: 'ALTO',
          source: 'DETERMINISTIC_ENGINE',
        });
        return false;
      }
    },
    [
      activeAsset,
      bestAsk,
      bestBid,
      cvdDelta,
      isLivePriceSynced,
      learningProfile.adaptiveLeverageCap,
      numericUsdcBalance,
      onExecuteOrder,
      oracleData,
      orderbookImbalance,
      recordDecisionEvent,
      recordTradeEvent,
      selectedProtocol,
      walletState.address,
      walletState.agentWallet,
    ]
  );

  // Refs keeping the continuous autonomous loop isolated from 1s market tick interval resets
  const assetsRef = useRef(assets);
  assetsRef.current = assets;
  const activeAssetRef = useRef(activeAsset);
  activeAssetRef.current = activeAsset;
  const positionsRef = useRef(positions);
  positionsRef.current = positions;
  const hlPositionsRef = useRef(walletState.hyperliquidState?.positions || []);
  hlPositionsRef.current = walletState.hyperliquidState?.positions || [];
  const oracleDataRef = useRef(oracleData);
  oracleDataRef.current = oracleData;
  const unifiedVerdictRef = useRef(unifiedVerdict);
  unifiedVerdictRef.current = unifiedVerdict;
  const executeUnifiedStrikeRef = useRef(executeUnifiedStrike);
  executeUnifiedStrikeRef.current = executeUnifiedStrike;
  const isLivePriceSyncedRef = useRef(isLivePriceSynced);
  isLivePriceSyncedRef.current = isLivePriceSynced;
  const learningProfileRef = useRef(learningProfile);
  learningProfileRef.current = learningProfile;
  const numericBalanceRef = useRef(numericUsdcBalance);
  numericBalanceRef.current = numericUsdcBalance;
  const cvdDeltaRef = useRef(cvdDelta);
  cvdDeltaRef.current = cvdDelta;
  const imbalanceRef = useRef(orderbookImbalance);
  imbalanceRef.current = orderbookImbalance;
  const btcCandles15mRef = useRef(btcCandles15m);
  btcCandles15mRef.current = btcCandles15m;
  const btcPriceRef = useRef(btcPrice || oracleData.price);
  btcPriceRef.current = btcPrice || oracleData.price;
  const cloudTelemetryRef = useRef(cloudTelemetry);
  cloudTelemetryRef.current = cloudTelemetry;
  const signalTtlMsRef = useRef(signalTtlMs);
  signalTtlMsRef.current = signalTtlMs;

  // Main Continuous Hands-Free Autonomous Evaluation Loop (2s interval + 12s 4-coin whitelist 15m scan)
  useEffect(() => {
    if (!isAiAutonomyEnabled) {
      // OFF only halts new autonomous entries; open positions remain protected and NEVER closed
      setAutonomousStatus('OFF');
      return;
    }

    const evaluateCycle = async () => {
      const currentAsset = activeAssetRef.current;
      const currentOracle = oracleDataRef.current;
      const currentVerdict = unifiedVerdictRef.current;
      const hasOpenOnSymbol = (symbol: string) => {
        const coin = symbol.replace('-PERP', '').toUpperCase();
        const inLocal = positionsRef.current.some((p) => p.symbol === symbol);
        const inHl = (hlPositionsRef.current || []).some(
          (item: any) =>
            String(item?.position?.coin || '').toUpperCase() === coin &&
            Math.abs(parseFloat(item?.position?.szi || '0')) > 0
        );
        return inLocal || inHl;
      };

      if (!isLivePriceSyncedRef.current || currentOracle.dataStatus === 'DATA_STALE') {
        setAutonomousStatus('BLOCKED_ORACLE_RED');
        setLastDecision({
          id: 'sync_wait',
          timestamp: Date.now(),
          action: 'HOLD',
          authorized: false,
          confidence: 0,
          strategy: 'Cerebro Único · Candado DATA_STALE',
          reasoning: 'Feed L1 degradado o en sincronización (DATA_STALE). Nuevas entradas congeladas.',
          oracleStatus: 'DATA_STALE · CONGELADO',
          sweepSignal: 'SYNC_PENDING',
          riskEvaluation: 'Feed live requerido antes de disparar',
          threatLevel: 'ALTO',
          blockedReason: 'DATA_STALE',
          source: 'DETERMINISTIC_ENGINE',
        });
        return;
      }

      if (!currentOracle.gate.allowLong && !currentOracle.gate.allowShort) {
        setAutonomousStatus('BLOCKED_ORACLE_RED');
        setLastDecision({
          id: Math.random().toString(36).substring(2, 9),
          timestamp: Date.now(),
          action: 'HOLD',
          authorized: false,
          confidence: 0,
          strategy: 'Cerebro Único · Protección L1',
          reasoning: currentOracle.gate.reason,
          oracleStatus: 'BLOQUEO TOTAL',
          sweepSignal: currentVerdict.sweepSignal.type,
          riskEvaluation: 'Entradas congeladas',
          threatLevel: 'CRÍTICO',
          blockedReason: currentOracle.gate.reason,
          source: 'DETERMINISTIC_ENGINE',
        });
        TacticalNotificationService.notifyOracleBlocked(currentOracle.trend1h.variationPct);
        return;
      }

      if (hasOpenOnSymbol(currentAsset.symbol)) {
        setAutonomousStatus('MANAGING_POSITIONS');
      } else {
        setAutonomousStatus('MONITORING');
      }

      // Check cooldown (20s between autonomous entries)
      const now = Date.now();
      if (now - lastExecutionTimeRef.current < 20000) {
        return;
      }

      // 1. Check active chart asset first
      if (
        !hasOpenOnSymbol(currentAsset.symbol) &&
        currentVerdict.authorized &&
        currentVerdict.action !== 'HOLD'
      ) {
        if (isExecutingRef.current) return;
        isExecutingRef.current = true;
        setAutonomousStatus('EVALUATING');
        try {
          await executeUnifiedStrikeRef.current(currentVerdict, false, currentAsset);
        } finally {
          isExecutingRef.current = false;
        }
        return;
      }

      // 2. Scan remaining whitelisted 15m coins prioritizing High-Beta (ZEC, SOL, HYPE) via Cloud WS cache
      if (now - lastMultiScanTimeRef.current >= 8000 && !isExecutingRef.current) {
        lastMultiScanTimeRef.current = now;
        const prioritizedCoins = [
          ...ARES_RISK_CONFIG.highBetaCoins,
          ...ARES_RISK_CONFIG.whitelist.filter(
            (c) => !ARES_RISK_CONFIG.highBetaCoins.includes(c as any)
          ),
        ];
        const candidates = prioritizedCoins
          .map((c) => `${c}-PERP`)
          .filter((sym) => sym !== currentAsset.symbol && !hasOpenOnSymbol(sym));

        for (const sym of candidates) {
          const assetObj = assetsRef.current.find((a) => a.symbol === sym);
          if (!assetObj || assetObj.currentPrice <= 0) continue;
          try {
            const coin = sym.replace('-PERP', '');
            let parsedCandles: CandleData[] =
              cloudTelemetryRef.current?.candles15mByCoin?.[coin] || [];

            if (!Array.isArray(parsedCandles) || parsedCandles.length < 22) {
              const res = await fetch('/api/protocols/hyperliquid/info', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  type: 'candleSnapshot',
                  req: { coin, interval: '15m', startTime: now - 1000 * 60 * 60 * 12 },
                }),
              });
              if (!res.ok) continue;
              const raw = await safeReadJson(res, `Scan ${coin} 15m`);
              if (!Array.isArray(raw) || raw.length < 22) continue;
              parsedCandles = raw.map((c: any) => ({
                time: c.t,
                open: parseFloat(c.o),
                high: parseFloat(c.h),
                low: parseFloat(c.l),
                close: parseFloat(c.c),
                volume: parseFloat(c.v),
              }));
            }

            const symTrigger = cloudTelemetryRef.current?.triggersByCoin?.[coin];
            const symIssuedAt =
              symTrigger && symTrigger.leaderSweepType !== 'NONE'
                ? symTrigger.issuedAt
                : signalEpochRef.current.issuedAt;

            const symVerdict = UnifiedBrainEngine.synthesize({
              symbol: sym,
              price: assetObj.currentPrice,
              candles: parsedCandles,
              cvdDelta: cvdDeltaRef.current,
              orderbookImbalance: imbalanceRef.current,
              oracleData: currentOracle,
              usdcBalance: numericBalanceRef.current,
              maxAssetLeverage: ARES_RISK_CONFIG.maxLeverage,
              learningProfile: learningProfileRef.current,
              btcCandles: btcCandles15mRef.current,
              btcPrice: btcPriceRef.current,
              signalIssuedAt: symIssuedAt,
              signalTtlMs: signalTtlMsRef.current,
              now: Date.now(),
            });
            if (symVerdict.authorized && symVerdict.action !== 'HOLD') {
              isExecutingRef.current = true;
              setAutonomousStatus('EVALUATING');
              try {
                await executeUnifiedStrikeRef.current(symVerdict, false, assetObj);
              } finally {
                isExecutingRef.current = false;
              }
              return;
            }
          } catch {
            // continue scanning remaining whitelist coins
          }
        }
      }

      if (!hasOpenOnSymbol(currentAsset.symbol)) {
        if (currentVerdict.fakeSweep.isTrap || !currentVerdict.antiTop.passed || !currentVerdict.volatilityRegime.entryAuthorized) {
          setAutonomousStatus('BLOCKED_SAFETY');
        }
        setLastDecision({
          id: Math.random().toString(36).substring(2, 9),
          timestamp: Date.now(),
          action: 'HOLD',
          authorized: false,
          confidence: currentVerdict.unifiedScore,
          strategy: `Cerebro Único · Escaneo 15m WS (${ARES_RISK_CONFIG.whitelist.join('/')})`,
          reasoning: currentVerdict.unifiedReasoning,
          oracleStatus: `BTC 1H ${currentOracle.trend1h.variationPct >= 0 ? '+' : ''}${currentOracle.trend1h.variationPct}%`,
          sweepSignal: currentVerdict.sweepSignal.type,
          riskEvaluation: `${currentVerdict.alignedPillarsCount}/5 · ${currentVerdict.volatilityRegime.regime} · Máx ${ARES_RISK_CONFIG.maxLeverage}x`,
          threatLevel: currentVerdict.fakeSweep.isTrap ? 'ALTO' : 'BAJO',
          source: 'DETERMINISTIC_ENGINE',
        });
      }
    };

    evaluateCycle();
    const cycleInterval = setInterval(evaluateCycle, 2000);
    return () => clearInterval(cycleInterval);
  }, [isAiAutonomyEnabled]);

  // Arm / Disarm 24/7 Cloud Execution Engine (persistent WebSocket execution in backend RAM)
  const armCloudAutonomy = useCallback(
    async (customTtlMs?: number): Promise<{ ok: boolean; message: string }> => {
      if (!walletState.address || !walletState.agentWallet?.privateKey) {
        return {
          ok: false,
          message: 'Conecta tu wallet y autoriza la Agent Wallet L1 antes de armar el motor 24/7 en la nube.',
        };
      }
      const effectiveTtl = clampSignalTtlMs(customTtlMs ?? signalTtlMs);
      try {
        const res = await fetch('/api/cloud/arm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userAddress: walletState.address,
            agentPrivateKey: walletState.agentWallet.privateKey,
            ttlMs: effectiveTtl,
            makerPostOnly: ARES_RISK_CONFIG.makerPostOnly,
            targetCoins: [...ARES_RISK_CONFIG.highBetaCoins],
          }),
        });
        const data = await safeReadJson(res, 'Armar Motor Cloud 24/7');
        if (!res.ok || !data?.ok) {
          return { ok: false, message: data?.error || 'No se pudo armar el motor 24/7.' };
        }
        tacticalAudio.playVictory();
        return {
          ok: true,
          message: `Motor 24/7 armado en la nube (${ARES_RISK_CONFIG.highBetaCoins.join(', ')} · TTL ${(effectiveTtl / 1000).toFixed(0)}s · Post-Only Alo).`,
        };
      } catch (err: any) {
        return { ok: false, message: err?.message || 'Error armando motor 24/7.' };
      }
    },
    [signalTtlMs, walletState.address, walletState.agentWallet?.privateKey]
  );

  const disarmCloudAutonomy = useCallback(async (): Promise<{ ok: boolean; message: string }> => {
    try {
      const res = await fetch('/api/cloud/disarm', { method: 'POST' });
      const data = await safeReadJson(res, 'Desarmar Motor Cloud 24/7');
      if (!res.ok) {
        return { ok: false, message: data?.error || 'No se pudo desarmar el motor 24/7.' };
      }
      tacticalAudio.playClick();
      return {
        ok: true,
        message: 'Motor 24/7 desarmado. Posiciones abiertas permanecen protegidas.',
      };
    } catch (err: any) {
      return { ok: false, message: err?.message || 'Error desarmando motor 24/7.' };
    }
  }, []);

  // Deprecated simulation helper stub preserved safely without fake execution
  const triggerManualTacticalSweep = useCallback((_forcedSide: OrderSide) => {}, []);

  // Compute metrics (prioritizing real learningProfile from closed trades & Hyperliquid userFills)
  const closedLogs = tradeLogs.filter((t) => t.status !== 'OPEN');
  const winningLogs = closedLogs.filter((t) => (t.pnl || 0) > 0);
  const totalAutonomousPnl =
    learningProfile.closedTradesCount > 0
      ? learningProfile.totalLearnedPnl
      : tradeLogs.reduce((acc, t) => acc + (t.pnl || 0), 0);
  const winRatePct =
    learningProfile.closedTradesCount > 0
      ? learningProfile.winRatePct
      : closedLogs.length
      ? Math.round((winningLogs.length / closedLogs.length) * 100)
      : 0;

  return {
    isAiAutonomyEnabled,
    toggleAiAutonomy,
    autonomousStatus,
    unifiedVerdict,
    shieldStatusMessage,
    tradeLogs,
    lastDecision,
    decisionHistory,
    learningProfile,
    totalAutonomousPnl,
    winRatePct,
    signalTtlMs,
    setSignalTtlMs,
    armCloudAutonomy,
    disarmCloudAutonomy,
    triggerManualTacticalSweep,
    executeUnifiedStrike,
    recordTradeEvent,
    resetLearnedMemory,
  };
}
