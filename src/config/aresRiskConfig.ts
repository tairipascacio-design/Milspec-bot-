export const ARES_RISK_CONFIG = {
  whitelist: ['BTC', 'ETH', 'SOL', 'HYPE'] as const,
  timeframe: '15m' as const,
  marginMode: 'ISOLATED' as const,
  maxLeverage: 5, // Reemplaza 20x en Veredicto/Memoria y 11x en Disparo Real
  baseRiskPct: 0.025, // 2.5% de riesgo máximo por operación
  kellyFractionInitial: 0.5, // Unifica Kelly 1/2 en toda la app (< 20 trades)
  minTradesForFullKelly: 20,
  minNotionalUsd: 11.5, // Colchón sobre el mínimo de $10 de Hyperliquid
  maxMarginSharePct: 0.30, // Nunca comprometer más del 30% del balance en 1 trade
  minNotionalForPartials: 30, // Desactiva parciales 50% en posiciones chicas
  btc1hBlockThresholdPct: 0.30, // Umbral real (antes bloqueaba en 0.02%)
  feeBufferPct: 0.0015, // +0.15% para que Break-Even cubra comisiones L1
  beTriggerR: 1.0, // BE en +1.0R (reemplaza +0.35%)
  trailingTriggerR: 1.5,
  maxSlDistancePct: 0.03, // Descarta setups con SL mayor a 3%
};

export interface OracleInput {
  btc1hChangePct: number; // Ej: -0.35 significa -0.35%
  dataStale: boolean;
  hasConfirmedSslSweep: boolean;
  hasConfirmedBslSweep: boolean;
}

export interface OracleGate {
  allowLong: boolean;
  allowShort: boolean;
  reason: string;
}

export function evaluateDirectionalOracle(input: OracleInput): OracleGate {
  if (input.dataStale) {
    return { allowLong: false, allowShort: false, reason: 'DATA_STALE: conexión L1 degradada' };
  }

  const th = ARES_RISK_CONFIG.btc1hBlockThresholdPct;

  // Bloqueo direccional: rojo fuerte frena LONG (salvo SSL Sweep confirmado), verde fuerte frena SHORT (salvo BSL Sweep confirmado)
  const heavyRed = input.btc1hChangePct <= -th;
  const heavyGreen = input.btc1hChangePct >= th;

  const allowLong = !heavyRed || input.hasConfirmedSslSweep;
  const allowShort = !heavyGreen || input.hasConfirmedBslSweep;

  if (!allowLong && allowShort) {
    return { allowLong, allowShort, reason: `BTC 1H <= -${th}%: LONG pausado, SHORT habilitado` };
  }
  if (allowLong && !allowShort) {
    return { allowLong, allowShort, reason: `BTC 1H >= +${th}%: SHORT pausado, LONG habilitado` };
  }
  return { allowLong, allowShort, reason: 'Oráculo neutral / excepción de barrida confirmada' };
}

export interface Candle {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface SweepResult {
  type: 'SSL_LONG' | 'BSL_SHORT' | 'NONE';
  wickRatio: number;
  volumeRatio: number;
  blockedByInducement: boolean;
  inducementThresholdPct: number;
  reason: string;
}

export function detectSweepAndInducement(params: {
  symbol: string;
  candle: Candle;
  swingLow: number;
  swingHigh: number;
  smaVol20: number;
  atrPct: number; // Ej: 0.008 = 0.8%
  nearestMacroPoolDistPct: number; // Distancia al pool macro sin purgar (en %, ej. 0.57)
}): SweepResult {
  const { symbol, candle, swingLow, swingHigh, smaVol20, atrPct, nearestMacroPoolDistPct } = params;
  const range = Math.max(candle.high - candle.low, 1e-9);
  const volumeRatio = smaVol20 > 0 ? candle.volume / smaVol20 : 0;

  // Distancia mínima de Anti-Inducement: 1.2% en BTC/ETH, dinámico (>= 2.0%) en altcoins
  const upperSymbol = symbol.toUpperCase();
  const isMajor = upperSymbol.startsWith('BTC') || upperSymbol.startsWith('ETH');
  const inducementThresholdPct = Number(
    (isMajor ? 1.2 : Math.max(2.0, atrPct * 100 * 1.5)).toFixed(2)
  );
  const blockedByInducement =
    nearestMacroPoolDistPct > 0.15 && nearestMacroPoolDistPct < inducementThresholdPct;

  // SSL Sweep (Compra)
  const lowerWick = Math.min(candle.open, candle.close) - candle.low;
  const lowerWickRatio = Number((lowerWick / range).toFixed(2));
  const isSsl =
    candle.low < swingLow &&
    candle.close > swingLow &&
    lowerWickRatio >= 0.40 &&
    volumeRatio > 1.5;

  if (isSsl) {
    return {
      type: blockedByInducement ? 'NONE' : 'SSL_LONG',
      wickRatio: lowerWickRatio,
      volumeRatio: Number(volumeRatio.toFixed(2)),
      blockedByInducement,
      inducementThresholdPct,
      reason: blockedByInducement
        ? `Inducement detectado: pool macro a ${nearestMacroPoolDistPct.toFixed(2)}% (< ${inducementThresholdPct.toFixed(2)}%)`
        : 'SSL Sweep válido confirmado',
    };
  }

  // BSL Sweep (Corto - espejo exacto)
  const upperWick = candle.high - Math.max(candle.open, candle.close);
  const upperWickRatio = Number((upperWick / range).toFixed(2));
  const isBsl =
    candle.high > swingHigh &&
    candle.close < swingHigh &&
    upperWickRatio >= 0.40 &&
    volumeRatio > 1.5;

  if (isBsl) {
    return {
      type: blockedByInducement ? 'NONE' : 'BSL_SHORT',
      wickRatio: upperWickRatio,
      volumeRatio: Number(volumeRatio.toFixed(2)),
      blockedByInducement,
      inducementThresholdPct,
      reason: blockedByInducement
        ? `Inducement detectado: pool macro a ${nearestMacroPoolDistPct.toFixed(2)}% (< ${inducementThresholdPct.toFixed(2)}%)`
        : 'BSL Sweep válido confirmado',
    };
  }

  return {
    type: 'NONE',
    wickRatio: 0,
    volumeRatio: Number(volumeRatio.toFixed(2)),
    blockedByInducement,
    inducementThresholdPct,
    reason: blockedByInducement
      ? `Inducement detectado: pool macro a ${nearestMacroPoolDistPct.toFixed(2)}% (< ${inducementThresholdPct.toFixed(2)}%)`
      : 'Sin barrida confirmada',
  };
}

export interface SizingOutput {
  allowed: boolean;
  leverage: number;
  kellyFactorApplied: number;
  marginUsd: number;
  notionalUsd: number;
  sizeCoins: number;
  allowPartials: boolean;
  reason: string;
}

export function computePositionSizing(params: {
  equityUsd: number;
  entryPrice: number;
  stopLossPrice: number;
  learnedTrades: number;
  calibratedKellyPct?: number; // Opcional tras >= 20 trades
}): SizingOutput {
  const { equityUsd, entryPrice, stopLossPrice, learnedTrades, calibratedKellyPct } = params;
  const kellyFactor =
    learnedTrades < ARES_RISK_CONFIG.minTradesForFullKelly
      ? ARES_RISK_CONFIG.kellyFractionInitial
      : Math.min(1, Math.max(0.25, calibratedKellyPct ?? 0.5));

  if (!Number.isFinite(entryPrice) || entryPrice <= 0) {
    return {
      allowed: false,
      leverage: ARES_RISK_CONFIG.maxLeverage,
      kellyFactorApplied: kellyFactor,
      marginUsd: 0,
      notionalUsd: 0,
      sizeCoins: 0,
      allowPartials: false,
      reason: 'Precio de entrada inválido',
    };
  }

  const slDistPct = Math.abs(entryPrice - stopLossPrice) / entryPrice;

  if (slDistPct <= 0 || slDistPct > ARES_RISK_CONFIG.maxSlDistancePct) {
    return {
      allowed: false,
      leverage: 0,
      kellyFactorApplied: kellyFactor,
      marginUsd: 0,
      notionalUsd: 0,
      sizeCoins: 0,
      allowPartials: false,
      reason: 'SL inválido o demasiado amplio (> 3%)',
    };
  }

  const riskUsd =
    equityUsd * ARES_RISK_CONFIG.baseRiskPct * (learnedTrades < 20 ? 1 : kellyFactor);
  const rawNotional = riskUsd / slDistPct;

  const maxMarginUsd = equityUsd * ARES_RISK_CONFIG.maxMarginSharePct; // ~$5.63 en $18.76
  const maxNotionalByMargin = maxMarginUsd * ARES_RISK_CONFIG.maxLeverage; // ~$28.14 a 5x

  const notionalUsd = Math.min(rawNotional, maxNotionalByMargin);

  if (notionalUsd < ARES_RISK_CONFIG.minNotionalUsd) {
    return {
      allowed: false,
      leverage: ARES_RISK_CONFIG.maxLeverage,
      kellyFactorApplied: kellyFactor,
      marginUsd: 0,
      notionalUsd: Number(notionalUsd.toFixed(2)),
      sizeCoins: 0,
      allowPartials: false,
      reason: `SKIP_MIN_NOTIONAL: $${notionalUsd.toFixed(2)} < $${ARES_RISK_CONFIG.minNotionalUsd}`,
    };
  }

  const marginUsd = notionalUsd / ARES_RISK_CONFIG.maxLeverage;
  return {
    allowed: true,
    leverage: ARES_RISK_CONFIG.maxLeverage,
    kellyFactorApplied: kellyFactor,
    marginUsd: Number(marginUsd.toFixed(2)),
    notionalUsd: Number(notionalUsd.toFixed(2)),
    sizeCoins: notionalUsd / entryPrice,
    allowPartials: notionalUsd >= ARES_RISK_CONFIG.minNotionalForPartials,
    reason: 'OK',
  };
}

export interface EscudoVerdeDecision {
  currentR: number;
  moveSlTo: number | null;
  takePartial50: boolean;
  stage: 'ARMED' | 'BREAK_EVEN' | 'TRAILING';
  reason: string;
}

export function evaluateEscudoVerdePlus(params: {
  side: 'LONG' | 'SHORT';
  entryPrice: number;
  initialSl: number;
  markPrice: number;
  currentSl: number;
  notionalUsd: number;
  partialTaken: boolean;
}): EscudoVerdeDecision {
  const { side, entryPrice, initialSl, markPrice, currentSl, notionalUsd, partialTaken } = params;
  const riskDist = Math.abs(entryPrice - initialSl);
  if (riskDist <= 0 || entryPrice <= 0 || markPrice <= 0) {
    return {
      currentR: 0,
      moveSlTo: null,
      takePartial50: false,
      stage: 'ARMED',
      reason: 'SL inicial inválido',
    };
  }

  const currentR =
    side === 'LONG'
      ? (markPrice - entryPrice) / riskDist
      : (entryPrice - markPrice) / riskDist;

  // Etapa +1.5R: Trailing Stop (0.8R detrás del mark) + Toma parcial 50% solo si notionalUsd >= $30
  if (currentR >= ARES_RISK_CONFIG.trailingTriggerR) {
    const rawTrail =
      side === 'LONG'
        ? markPrice - 0.8 * riskDist
        : markPrice + 0.8 * riskDist;
    const feeBeFloor =
      side === 'LONG'
        ? entryPrice * (1 + ARES_RISK_CONFIG.feeBufferPct)
        : entryPrice * (1 - ARES_RISK_CONFIG.feeBufferPct);
    const trailCandidate = Number(
      (side === 'LONG'
        ? Math.max(rawTrail, feeBeFloor)
        : Math.min(rawTrail, feeBeFloor)
      ).toFixed(2)
    );

    const improvesTrail =
      side === 'LONG'
        ? !currentSl || trailCandidate > currentSl
        : !currentSl || trailCandidate < currentSl;

    const takePartial50 = !partialTaken && notionalUsd >= ARES_RISK_CONFIG.minNotionalForPartials;

    return {
      currentR: Number(currentR.toFixed(2)),
      moveSlTo: improvesTrail ? trailCandidate : null,
      takePartial50,
      stage: 'TRAILING',
      reason: takePartial50
        ? `+${currentR.toFixed(2)}R alcanzado: Toma parcial 50% + Trailing SL a $${trailCandidate}`
        : `+${currentR.toFixed(2)}R alcanzado: Trailing SL activo a $${trailCandidate}${
            notionalUsd < ARES_RISK_CONFIG.minNotionalForPartials
              ? ' (parcial 50% desactivada < $30)'
              : ''
          }`,
    };
  }

  // Etapa +1.0R: Activar Break-Even cubriendo comisiones L1 (+0.15%)
  if (currentR >= ARES_RISK_CONFIG.beTriggerR) {
    const bePrice = Number(
      (side === 'LONG'
        ? entryPrice * (1 + ARES_RISK_CONFIG.feeBufferPct)
        : entryPrice * (1 - ARES_RISK_CONFIG.feeBufferPct)
      ).toFixed(2)
    );
    const improvesSl =
      side === 'LONG' ? !currentSl || bePrice > currentSl : !currentSl || bePrice < currentSl;

    return {
      currentR: Number(currentR.toFixed(2)),
      moveSlTo: improvesSl ? bePrice : null,
      takePartial50: false,
      stage: 'BREAK_EVEN',
      reason: `+${currentR.toFixed(2)}R alcanzado -> SL movido a Break-Even +0.15% ($${bePrice})`,
    };
  }

  return {
    currentR: Number(currentR.toFixed(2)),
    moveSlTo: null,
    takePartial50: false,
    stage: 'ARMED',
    reason: `Escudo armado (+1.0R BE / +1.5R Trailing · actual ${currentR.toFixed(2)}R)`,
  };
}

export type EngineVote = 'LONG' | 'SHORT' | 'NEUTRAL';

export function computeFiveEngineConsensus(votes: EngineVote[]) {
  const longVotes = votes.filter((v) => v === 'LONG').length;
  const shortVotes = votes.filter((v) => v === 'SHORT').length;
  const total = 5; // Exactamente los 5 motores de señal; el Oráculo NO entra aquí

  if (longVotes >= 3 && longVotes > shortVotes) {
    return {
      action: 'LONG' as const,
      alignedCount: longVotes,
      total,
      score: Math.round((longVotes / total) * 100),
    };
  }
  if (shortVotes >= 3 && shortVotes > longVotes) {
    return {
      action: 'SHORT' as const,
      alignedCount: shortVotes,
      total,
      score: Math.round((shortVotes / total) * 100),
    };
  }
  return {
    action: 'HOLD' as const,
    alignedCount: Math.max(longVotes, shortVotes),
    total,
    score: Math.round((Math.max(longVotes, shortVotes) / total) * 100),
  };
}

export interface TradeMemoryRecord {
  id: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  netPnlUsd: number;
  closedAt: number;
  exitReason: 'TP' | 'SL' | 'BE' | 'TRAILING' | 'MANUAL';
}

export function updateMemoryStats(trades: TradeMemoryRecord[]) {
  const sorted = [...trades].sort((a, b) => b.closedAt - a.closedAt);
  const wins = sorted.filter((t) => t.netPnlUsd > 0);
  const losses = sorted.filter((t) => t.netPnlUsd < 0);
  const grossProfit = wins.reduce((s, t) => s + t.netPnlUsd, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPnlUsd, 0));

  let lossStreak = 0;
  for (const t of sorted) {
    if (t.netPnlUsd < 0) lossStreak++;
    else if (t.netPnlUsd > 0) break;
  }

  return {
    learnedTrades: sorted.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: sorted.length ? (wins.length / sorted.length) * 100 : 0,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 99 : 0,
    totalPnlUsd: grossProfit - grossLoss,
    lossStreak,
    kellyFactor:
      sorted.length < ARES_RISK_CONFIG.minTradesForFullKelly
        ? ARES_RISK_CONFIG.kellyFractionInitial
        : Math.min(1, Math.max(0.25, wins.length / sorted.length)),
  };
}
