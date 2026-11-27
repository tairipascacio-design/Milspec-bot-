import fs from 'fs';
import path from 'path';
import {
  ARES_RISK_CONFIG,
  TradeMemoryRecord,
  updateMemoryStats,
} from '../src/config/aresRiskConfig.ts';

export interface StoredTradeLog {
  id: string;
  timestamp: number;
  closedAt?: number;
  symbol: string;
  side: 'LONG' | 'SHORT';
  entryPrice: number;
  exitPrice?: number;
  margin: number;
  leverage: number;
  takeProfit: number;
  stopLoss: number;
  status: 'OPEN' | 'CLOSED_TP' | 'CLOSED_SL' | 'CLOSED_MANUAL';
  pnl?: number;
  roe?: number;
  strategyUsed: string;
  reason: string;
  protocol: string;
  txHash: string;
  source?: 'AUTONOMOUS_AI' | 'MANUAL_OPERATOR';
  sweepType?: string;
  wickRatio?: number;
  volumeMultiplier?: number;
  falseBreakoutStatus?: string;
  rsi15m?: number;
  atr1h?: number;
  orderbookImbalance?: number;
  cvdDelta?: number;
}

export interface StrategyLearningStat {
  key: string;
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  totalPnl: number;
  avgPnl: number;
  weightMultiplier: number;
  verdict: 'REFORZADA' | 'NEUTRAL' | 'PENALIZADA';
}

export interface AdaptiveLearningProfile {
  totalTradesRecorded: number;
  closedTradesCount: number;
  wins: number;
  losses: number;
  winRatePct: number;
  totalLearnedPnl: number;
  profitFactor: number;
  consecutiveLosses: number;
  adaptiveMinWickRatio: number;
  adaptiveMinConfidence: number;
  adaptiveLeverageCap: number;
  kellyScaleFactor: number;
  strategyStats: StrategyLearningStat[];
  symbolSideStats: StrategyLearningStat[];
  penalizedPatterns: string[];
  reinforcedPatterns: string[];
  learnedInsights: string[];
  lastUpdatedAt: number;
}

export interface PersistedMemoryState {
  walletAddress: string | null;
  selectedProtocol: string;
  usdcCombatBalance: string;
  isAiAutonomyEnabled?: boolean;
  closedCount: number;
  totalRealizedPnl: number;
  openPositions: any[];
  tradeHistory: StoredTradeLog[];
  decisionHistory: any[];
  learningProfile: AdaptiveLearningProfile;
  updatedAt: number;
}

const DATA_DIR = path.resolve(process.cwd(), '.ares-data');
const MEMORY_FILE = path.join(DATA_DIR, 'ares_memory.json');

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function buildGroupStats(
  closedTrades: StoredTradeLog[],
  keyExtractor: (t: StoredTradeLog) => string
): StrategyLearningStat[] {
  const map = new Map<string, StoredTradeLog[]>();
  for (const t of closedTrades) {
    const k = keyExtractor(t);
    const list = map.get(k) || [];
    list.push(t);
    map.set(k, list);
  }

  const stats: StrategyLearningStat[] = [];
  for (const [key, list] of map.entries()) {
    const trades = list.length;
    const wins = list.filter((t) => (t.pnl || 0) > 0).length;
    const losses = list.filter((t) => (t.pnl || 0) < 0).length;
    const winRate = trades > 0 ? Math.round((wins / trades) * 100) : 0;
    const totalPnl = Number(list.reduce((acc, t) => acc + (t.pnl || 0), 0).toFixed(2));
    const avgPnl = trades > 0 ? Number((totalPnl / trades).toFixed(2)) : 0;

    let verdict: 'REFORZADA' | 'NEUTRAL' | 'PENALIZADA' = 'NEUTRAL';
    let weightMultiplier = 1.0;

    if (trades >= 2 && (winRate < 40 || totalPnl < -20)) {
      verdict = 'PENALIZADA';
      weightMultiplier = Number(Math.max(0.35, 0.7 - losses * 0.1).toFixed(2));
    } else if (trades >= 2 && winRate >= 60 && totalPnl > 0) {
      verdict = 'REFORZADA';
      weightMultiplier = Number(Math.min(1.5, 1.1 + wins * 0.08).toFixed(2));
    }

    stats.push({
      key,
      trades,
      wins,
      losses,
      winRate,
      totalPnl,
      avgPnl,
      weightMultiplier,
      verdict,
    });
  }

  return stats.sort((a, b) => b.totalPnl - a.totalPnl);
}

/**
 * Hidrata Memoria & Aprendizaje a partir de fills reales de Hyperliquid (userFills)
 * sin duplicar trades ya guardados.
 */
export function hydrateTradesFromHyperliquidFills(
  existingHistory: StoredTradeLog[],
  fills: any[]
): { mergedHistory: StoredTradeLog[]; addedCount: number } {
  if (!Array.isArray(fills) || fills.length === 0) {
    return { mergedHistory: existingHistory, addedCount: 0 };
  }

  const existingIds = new Set(existingHistory.map((t) => t.id));
  const existingTxHashes = new Set(existingHistory.map((t) => t.txHash).filter(Boolean));
  const added: StoredTradeLog[] = [];

  for (const fill of fills) {
    const closedPnlRaw = parseFloat(fill?.closedPnl || '0');
    const dir = String(fill?.dir || '');
    const isClosingFill =
      Math.abs(closedPnlRaw) > 0.0001 || dir.toLowerCase().includes('close');
    if (!isClosingFill) continue;

    const tid = String(fill?.tid || fill?.oid || fill?.time || '');
    if (!tid) continue;
    const fillId = `hl_fill_${tid}`;
    const fillHash = String(fill?.hash || fillId);
    if (existingIds.has(fillId) || existingTxHashes.has(fillHash)) continue;

    const coin = String(fill?.coin || 'BTC').toUpperCase();
    const px = parseFloat(fill?.px || '0') || 0;
    const sz = Math.abs(parseFloat(fill?.sz || '0')) || 0;
    const fee = parseFloat(fill?.fee || '0') || 0;
    const netPnl = Number((closedPnlRaw - fee).toFixed(2));
    const ts = Number(fill?.time || Date.now());
    const side: 'LONG' | 'SHORT' = dir.toLowerCase().includes('short')
      ? 'SHORT'
      : dir.toLowerCase().includes('long')
      ? 'LONG'
      : fill?.side === 'A'
      ? 'LONG'
      : 'SHORT';
    const notional = px * sz;
    const margin = Number(
      Math.max(1, notional / ARES_RISK_CONFIG.maxLeverage).toFixed(2)
    );
    const roe = margin > 0 ? Number(((netPnl / margin) * 100).toFixed(2)) : 0;

    added.push({
      id: fillId,
      timestamp: ts,
      closedAt: ts,
      symbol: coin.endsWith('-PERP') ? coin : `${coin}-PERP`,
      side,
      entryPrice: px,
      exitPrice: px,
      margin,
      leverage: ARES_RISK_CONFIG.maxLeverage,
      takeProfit: px,
      stopLoss: px,
      status: netPnl > 0 ? 'CLOSED_TP' : 'CLOSED_SL',
      pnl: netPnl,
      roe,
      strategyUsed: 'Hyperliquid L1 Fill Real',
      reason: `Sincronizado desde Hyperliquid userFills (${dir || 'Close'} · Fee $${fee.toFixed(3)})`,
      protocol: 'HYPERLIQUID',
      txHash: fillHash,
      source: 'MANUAL_OPERATOR',
      sweepType: 'HL_ONCHAIN_FILL',
    });

    existingIds.add(fillId);
    existingTxHashes.add(fillHash);
  }

  if (added.length === 0) {
    return { mergedHistory: existingHistory, addedCount: 0 };
  }

  const merged = [...added, ...existingHistory].sort(
    (a, b) => (b.closedAt || b.timestamp) - (a.closedAt || a.timestamp)
  );
  return { mergedHistory: merged.slice(0, 500), addedCount: added.length };
}

export function computeAdaptiveLearningProfile(
  tradeHistory: StoredTradeLog[]
): AdaptiveLearningProfile {
  const closedTrades = tradeHistory.filter(
    (t) => t.status !== 'OPEN' && typeof t.pnl === 'number'
  );

  const sortedClosed = [...closedTrades].sort(
    (a, b) => (b.closedAt || b.timestamp) - (a.closedAt || a.timestamp)
  );

  const records: TradeMemoryRecord[] = sortedClosed.map((t) => ({
    id: t.id,
    symbol: t.symbol,
    side: t.side,
    netPnlUsd: Number(t.pnl || 0),
    closedAt: t.closedAt || t.timestamp,
    exitReason:
      t.status === 'CLOSED_TP'
        ? 'TP'
        : t.status === 'CLOSED_SL'
        ? 'SL'
        : 'MANUAL',
  }));

  const memStats = updateMemoryStats(records);
  const winRatePct = Math.round(memStats.winRatePct);
  const totalLearnedPnl = Number(memStats.totalPnlUsd.toFixed(2));
  const profitFactor =
    sortedClosed.length === 0
      ? 1.0
      : Number(Math.min(99, memStats.profitFactor).toFixed(2));
  const consecutiveLosses = memStats.lossStreak;

  const strategyStats = buildGroupStats(
    sortedClosed,
    (t) => t.sweepType || t.strategyUsed || 'GENERAL'
  );
  const symbolSideStats = buildGroupStats(
    sortedClosed,
    (t) => `${t.symbol} ${t.side}`
  );

  const penalizedPatterns = [
    ...strategyStats.filter((s) => s.verdict === 'PENALIZADA').map((s) => s.key),
    ...symbolSideStats.filter((s) => s.verdict === 'PENALIZADA').map((s) => s.key),
  ];

  const reinforcedPatterns = [
    ...strategyStats.filter((s) => s.verdict === 'REFORZADA').map((s) => s.key),
    ...symbolSideStats.filter((s) => s.verdict === 'REFORZADA').map((s) => s.key),
  ];

  // Calibración dinámica de mecha mínima
  let adaptiveMinWickRatio = 0.40;
  const losingWithWick = sortedClosed.filter(
    (t) => (t.pnl || 0) <= 0 && typeof t.wickRatio === 'number'
  );
  const winningWithWick = sortedClosed.filter(
    (t) => (t.pnl || 0) > 0 && typeof t.wickRatio === 'number'
  );

  if (losingWithWick.length > 0 && winningWithWick.length > 0) {
    const avgLossWick =
      losingWithWick.reduce((acc, t) => acc + (t.wickRatio || 0.4), 0) / losingWithWick.length;
    const avgWinWick =
      winningWithWick.reduce((acc, t) => acc + (t.wickRatio || 0.45), 0) / winningWithWick.length;
    if (avgWinWick > avgLossWick) {
      adaptiveMinWickRatio = Number(
        Math.min(0.58, Math.max(0.40, (avgLossWick + avgWinWick) / 2)).toFixed(2)
      );
    }
  }
  if (consecutiveLosses >= 2) {
    adaptiveMinWickRatio = Number(Math.min(0.58, adaptiveMinWickRatio + 0.05).toFixed(2));
  }

  let adaptiveMinConfidence = 60; // Consenso >= 3/5 motores = 60%
  if (consecutiveLosses > 0) {
    adaptiveMinConfidence = Math.min(80, 60 + consecutiveLosses * 5);
  }

  // Tope de apalancamiento unificado globalmente a ARES_RISK_CONFIG.maxLeverage (5x)
  let adaptiveLeverageCap = ARES_RISK_CONFIG.maxLeverage;
  if (consecutiveLosses >= 3 || (sortedClosed.length >= 4 && winRatePct < 40)) {
    adaptiveLeverageCap = 3;
  } else if (consecutiveLosses >= 2) {
    adaptiveLeverageCap = 4;
  }

  // Kelly unificado: 0.50 (Kelly 1/2) mientras trades cerrados < 20
  const kellyScaleFactor =
    sortedClosed.length < ARES_RISK_CONFIG.minTradesForFullKelly
      ? ARES_RISK_CONFIG.kellyFractionInitial
      : Number(
          Math.min(
            1.0,
            Math.max(0.35, consecutiveLosses >= 2 ? 0.4 : memStats.kellyFactor)
          ).toFixed(2)
        );

  const learnedInsights: string[] = [];
  if (sortedClosed.length === 0) {
    learnedInsights.push(
      `Calibración base activa: 5x Isolated máx · Kelly 1/2 (${Math.round(kellyScaleFactor * 100)}%) · Se hidrata en vivo desde tus userFills de Hyperliquid y cada cierre real.`
    );
  } else {
    learnedInsights.push(
      `Memoria consolidada: ${sortedClosed.length} trades aprendidos | Win Rate ${winRatePct}% | Profit Factor ${profitFactor} | PnL $${totalLearnedPnl.toFixed(2)} USDC.`
    );
    if (sortedClosed.length < ARES_RISK_CONFIG.minTradesForFullKelly) {
      learnedInsights.push(
        `Kelly 1/2 (${Math.round(kellyScaleFactor * 100)}%) activo hasta completar ${ARES_RISK_CONFIG.minTradesForFullKelly} trades aprendidos (faltan ${ARES_RISK_CONFIG.minTradesForFullKelly - sortedClosed.length}).`
      );
    }
    if (reinforcedPatterns.length > 0) {
      learnedInsights.push(
        `Patrones REFORZADOS (+peso en IA): ${reinforcedPatterns.slice(0, 3).join(', ')}.`
      );
    }
    if (penalizedPatterns.length > 0) {
      learnedInsights.push(
        `Patrones PENALIZADOS por drawdown: ${penalizedPatterns.slice(0, 3).join(', ')}.`
      );
    }
    if (consecutiveLosses >= 2) {
      learnedInsights.push(
        `Defensa adaptativa: ${consecutiveLosses} pérdidas seguidas -> apalancamiento reducido a ${adaptiveLeverageCap}x, mecha mínima ${Math.round(adaptiveMinWickRatio * 100)}%.`
      );
    }
  }

  return {
    totalTradesRecorded: tradeHistory.length,
    closedTradesCount: sortedClosed.length,
    wins: memStats.wins,
    losses: memStats.losses,
    winRatePct,
    totalLearnedPnl,
    profitFactor,
    consecutiveLosses,
    adaptiveMinWickRatio,
    adaptiveMinConfidence,
    adaptiveLeverageCap,
    kellyScaleFactor,
    strategyStats,
    symbolSideStats,
    penalizedPatterns,
    reinforcedPatterns,
    learnedInsights,
    lastUpdatedAt: Date.now(),
  };
}

export function loadPersistedMemory(): PersistedMemoryState {
  ensureDataDir();
  if (fs.existsSync(MEMORY_FILE)) {
    try {
      const raw = fs.readFileSync(MEMORY_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      const tradeHistory: StoredTradeLog[] = Array.isArray(parsed.tradeHistory)
        ? parsed.tradeHistory
        : [];
      return {
        walletAddress: parsed.walletAddress || null,
        selectedProtocol:
          parsed.selectedProtocol && parsed.selectedProtocol !== 'ARES_SIM'
            ? parsed.selectedProtocol
            : 'HYPERLIQUID',
        usdcCombatBalance:
          parsed.usdcCombatBalance && parsed.usdcCombatBalance !== '100,000.00 USDC'
            ? parsed.usdcCombatBalance
            : '0.00 USDC',
        isAiAutonomyEnabled: Boolean(parsed.isAiAutonomyEnabled),
        closedCount: Number(parsed.closedCount || 0),
        totalRealizedPnl: Number(parsed.totalRealizedPnl || 0),
        openPositions: Array.isArray(parsed.openPositions) ? parsed.openPositions : [],
        tradeHistory,
        decisionHistory: Array.isArray(parsed.decisionHistory) ? parsed.decisionHistory : [],
        learningProfile: computeAdaptiveLearningProfile(tradeHistory),
        updatedAt: parsed.updatedAt || Date.now(),
      };
    } catch (e) {
      console.warn('Could not read persisted memory file, initializing fresh:', e);
    }
  }

  const initialHistory: StoredTradeLog[] = [];
  return {
    walletAddress: null,
    selectedProtocol: 'HYPERLIQUID',
    usdcCombatBalance: '0.00 USDC',
    isAiAutonomyEnabled: false,
    closedCount: 0,
    totalRealizedPnl: 0,
    openPositions: [],
    tradeHistory: initialHistory,
    decisionHistory: [],
    learningProfile: computeAdaptiveLearningProfile(initialHistory),
    updatedAt: Date.now(),
  };
}

export function savePersistedMemory(state: PersistedMemoryState): PersistedMemoryState {
  ensureDataDir();
  const nextState: PersistedMemoryState = {
    ...state,
    tradeHistory: state.tradeHistory.slice(0, 500),
    decisionHistory: state.decisionHistory.slice(0, 200),
    learningProfile: computeAdaptiveLearningProfile(state.tradeHistory),
    updatedAt: Date.now(),
  };
  fs.writeFileSync(MEMORY_FILE, JSON.stringify(nextState, null, 2), 'utf-8');
  return nextState;
}
