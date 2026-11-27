export const ARES_RISK_CONFIG = {
  whitelist: ['BTC', 'ZEC', 'ETH', 'SOL', 'HYPE'] as const,
  leaderCoin: 'BTC' as const,
  highBetaCoins: ['ZEC', 'SOL', 'HYPE'] as const,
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
  signalTtlMinMs: 5000, // Ventana TTL mínima (5s)
  signalTtlMaxMs: 10000, // Ventana TTL máxima (10s)
  signalTtlDefaultMs: 8000, // Ventana TTL operativa (8s)
  antiTopMaxRangePosPct: 86, // Anti-Top: bloquea LONG si el precio ya está en el 14% superior del rango
  antiBottomMinRangePosPct: 14, // Anti-Bottom: bloquea SHORT si el precio ya está en el 14% inferior del rango
  antiTopMaxExtensionPct: 2.2, // Máxima extensión vertical sin pullback (%)
  makerPostOnly: true, // Ejecución nativa Post-Only (Alo)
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

export type VolatilityRegimeType =
  | 'COMPRESSED'
  | 'EXPANSION_OPTIMAL'
  | 'HIGH_VOLATILITY'
  | 'EXTREME_CHAOS';

export interface VolatilityRegimeResult {
  regime: VolatilityRegimeType;
  atrPct: number;
  bbWidthPct: number;
  expansionRatio: number;
  entryAuthorized: boolean;
  sizeMultiplier: number;
  reason: string;
}

/**
 * DETECCIÓN ACTIVA DE RÉGIMEN DE VOLATILIDAD
 * Evalúa ATR%, ancho de Bandas de Bollinger y ratio de expansión antes de autorizar entradas.
 */
export function detectVolatilityRegime(params: {
  candles: Candle[];
  currentPrice: number;
  symbol?: string;
}): VolatilityRegimeResult {
  const { candles, currentPrice, symbol = 'BTC-PERP' } = params;
  if (!candles || candles.length < 15 || !Number.isFinite(currentPrice) || currentPrice <= 0) {
    return {
      regime: 'COMPRESSED',
      atrPct: 0,
      bbWidthPct: 0,
      expansionRatio: 1,
      entryAuthorized: false,
      sizeMultiplier: 0,
      reason: `Régimen de volatilidad en calibración (${symbol}: faltan velas suficientes).`,
    };
  }

  const slice = candles.slice(-20);
  const trs: number[] = [];
  for (let i = 1; i < slice.length; i++) {
    const h = slice[i].high;
    const l = slice[i].low;
    const prevC = slice[i - 1].close;
    trs.push(Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC)));
  }

  const atr14 = trs.slice(-14).reduce((s, v) => s + v, 0) / Math.max(1, Math.min(14, trs.length));
  const recent3Tr = trs.slice(-3).reduce((s, v) => s + v, 0) / Math.max(1, Math.min(3, trs.length));
  const atrPct = Number(((atr14 / currentPrice) * 100).toFixed(3));
  const expansionRatio = Number((atr14 > 0 ? recent3Tr / atr14 : 1).toFixed(2));

  const closes = slice.map((c) => c.close);
  const mean = closes.reduce((s, v) => s + v, 0) / closes.length;
  const variance = closes.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / closes.length;
  const stdDev = Math.sqrt(variance);
  const bbWidthPct = Number((mean > 0 ? ((4 * stdDev) / mean) * 100 : 0).toFixed(2));

  const isMajor = symbol.toUpperCase().startsWith('BTC') || symbol.toUpperCase().startsWith('ETH');
  const minAtrPct = isMajor ? 0.16 : 0.28;
  const highVolThreshold = isMajor ? 2.4 : 3.6;
  const chaosThreshold = isMajor ? 4.2 : 6.0;

  if (atrPct >= chaosThreshold || expansionRatio >= 2.8) {
    return {
      regime: 'EXTREME_CHAOS',
      atrPct,
      bbWidthPct,
      expansionRatio,
      entryAuthorized: false,
      sizeMultiplier: 0,
      reason: `RÉGIMEN CAOS EXTREMO (${symbol}): ATR ${atrPct}% · Exp ${expansionRatio}x. Entradas congeladas para proteger margen.`,
    };
  }

  if (atrPct < minAtrPct && bbWidthPct < 0.75) {
    return {
      regime: 'COMPRESSED',
      atrPct,
      bbWidthPct,
      expansionRatio,
      entryAuthorized: false,
      sizeMultiplier: 0.5,
      reason: `RÉGIMEN COMPRIMIDO (${symbol}): ATR ${atrPct}% (< ${minAtrPct}%) · BB ${bbWidthPct}%. Esperando expansión tras barrida.`,
    };
  }

  if (atrPct >= highVolThreshold) {
    return {
      regime: 'HIGH_VOLATILITY',
      atrPct,
      bbWidthPct,
      expansionRatio,
      entryAuthorized: true,
      sizeMultiplier: 0.75,
      reason: `RÉGIMEN ALTA VOLATILIDAD (${symbol}): ATR ${atrPct}% · Exp ${expansionRatio}x. Autorizado con tamaño reducido 75% y Post-Only.`,
    };
  }

  return {
    regime: 'EXPANSION_OPTIMAL',
    atrPct,
    bbWidthPct,
    expansionRatio,
    entryAuthorized: true,
    sizeMultiplier: 1.0,
    reason: `RÉGIMEN ÓPTIMO (${symbol}): ATR ${atrPct}% · BB ${bbWidthPct}% · Exp ${expansionRatio}x. Autorizado para caza de barridas.`,
  };
}

export interface AntiTopCheckResult {
  passed: boolean;
  rangePositionPct: number;
  extensionFromExtremePct: number;
  reason: string;
}

/**
 * FILTRO ANTI-TOP / ANTI-BOTTOM
 * Evita comprar techos tras un impulso vertical o vender suelos tras capitulación tardía.
 */
export function evaluateAntiTopFilter(params: {
  side: 'LONG' | 'SHORT';
  candles: Candle[];
  currentPrice: number;
  rsi15m: number;
}): AntiTopCheckResult {
  const { side, candles, currentPrice, rsi15m } = params;
  if (!candles || candles.length < 8 || currentPrice <= 0) {
    return {
      passed: true,
      rangePositionPct: 50,
      extensionFromExtremePct: 0,
      reason: 'Anti-Top en calibración inicial',
    };
  }

  const window = candles.slice(-16);
  const highest = Math.max(...window.map((c) => c.high), currentPrice);
  const lowest = Math.min(...window.map((c) => c.low), currentPrice);
  const span = Math.max(highest - lowest, currentPrice * 0.001);
  const rangePositionPct = Number((((currentPrice - lowest) / span) * 100).toFixed(1));

  if (side === 'LONG') {
    const extensionFromLowPct = Number((((currentPrice - lowest) / Math.max(lowest, 1e-9)) * 100).toFixed(2));
    if (rangePositionPct > ARES_RISK_CONFIG.antiTopMaxRangePosPct && rsi15m >= 62) {
      return {
        passed: false,
        rangePositionPct,
        extensionFromExtremePct: extensionFromLowPct,
        reason: `ANTI-TOP ACTIVO: Precio en ${rangePositionPct}% superior del rango (RSI ${rsi15m}). Compra en techo bloqueada.`,
      };
    }
    if (extensionFromLowPct > ARES_RISK_CONFIG.antiTopMaxExtensionPct && rangePositionPct > 78) {
      return {
        passed: false,
        rangePositionPct,
        extensionFromExtremePct: extensionFromLowPct,
        reason: `ANTI-TOP ACTIVO: Extensión vertical +${extensionFromLowPct}% desde mínimo sin retroceso.`,
      };
    }
    return {
      passed: true,
      rangePositionPct,
      extensionFromExtremePct: extensionFromLowPct,
      reason: `Anti-Top OK (zona ${rangePositionPct}% del rango, +${extensionFromLowPct}% desde mínimo)`,
    };
  }

  const extensionFromHighPct = Number((((highest - currentPrice) / Math.max(highest, 1e-9)) * 100).toFixed(2));
  if (rangePositionPct < ARES_RISK_CONFIG.antiBottomMinRangePosPct && rsi15m <= 38) {
    return {
      passed: false,
      rangePositionPct,
      extensionFromExtremePct: extensionFromHighPct,
      reason: `ANTI-BOTTOM ACTIVO: Precio en ${rangePositionPct}% inferior del rango (RSI ${rsi15m}). Venta en suelo bloqueada.`,
    };
  }
  if (extensionFromHighPct > ARES_RISK_CONFIG.antiTopMaxExtensionPct && rangePositionPct < 22) {
    return {
      passed: false,
      rangePositionPct,
      extensionFromExtremePct: extensionFromHighPct,
      reason: `ANTI-BOTTOM ACTIVO: Caída vertical -${extensionFromHighPct}% desde máximo sin rebote.`,
    };
  }
  return {
    passed: true,
    rangePositionPct,
    extensionFromExtremePct: extensionFromHighPct,
    reason: `Anti-Bottom OK (zona ${rangePositionPct}% del rango, -${extensionFromHighPct}% desde máximo)`,
  };
}

export interface BtcLeaderSweepTrigger {
  signalId: string;
  leaderSymbol: 'BTC-PERP';
  targetSymbol: string;
  side: 'LONG' | 'SHORT' | 'NONE';
  leaderSweepType: 'SSL_LONG' | 'BSL_SHORT' | 'NONE';
  betaRatio: number;
  targetLagPct: number;
  issuedAt: number;
  ttlMs: number;
  expiresAt: number;
  remainingMs: number;
  isExpired: boolean;
  volatilityRegime: VolatilityRegimeResult;
  antiTop: AntiTopCheckResult;
  authorized: boolean;
  reason: string;
}

export function clampSignalTtlMs(ttlMs?: number): number {
  const base = ttlMs ?? ARES_RISK_CONFIG.signalTtlDefaultMs;
  return Math.min(ARES_RISK_CONFIG.signalTtlMaxMs, Math.max(ARES_RISK_CONFIG.signalTtlMinMs, Math.round(base)));
}

export function evaluateBtcLeaderToHighBetaTrigger(params: {
  btcCandles: Candle[];
  btcPrice: number;
  btcAtrPct: number;
  targetSymbol: string;
  targetCandles: Candle[];
  targetPrice: number;
  targetRsi15m: number;
  issuedAt: number;
  ttlMs?: number;
  now?: number;
}): BtcLeaderSweepTrigger {
  const {
    btcCandles,
    btcPrice,
    btcAtrPct,
    targetSymbol,
    targetCandles,
    targetPrice,
    targetRsi15m,
    issuedAt,
    ttlMs,
    now = Date.now(),
  } = params;

  const effectiveTtlMs = clampSignalTtlMs(ttlMs);
  const expiresAt = issuedAt + effectiveTtlMs;
  const remainingMs = Math.max(0, expiresAt - now);
  const isExpired = now > expiresAt;

  const volatilityRegime = detectVolatilityRegime({
    candles: targetCandles.length >= 15 ? targetCandles : btcCandles,
    currentPrice: targetPrice > 0 ? targetPrice : btcPrice,
    symbol: targetSymbol,
  });

  if (btcCandles.length < 22 || btcPrice <= 0) {
    return {
      signalId: `none_${issuedAt}`,
      leaderSymbol: 'BTC-PERP',
      targetSymbol,
      side: 'NONE',
      leaderSweepType: 'NONE',
      betaRatio: 1,
      targetLagPct: 0,
      issuedAt,
      ttlMs: effectiveTtlMs,
      expiresAt,
      remainingMs,
      isExpired,
      volatilityRegime,
      antiTop: { passed: true, rangePositionPct: 50, extensionFromExtremePct: 0, reason: 'Sin señal BTC activa' },
      authorized: false,
      reason: 'Esperando velas 15m de BTC Líder para detectar barrida de liquidez.',
    };
  }

  const btcLast = btcCandles[btcCandles.length - 1];
  const btcPrev = btcCandles.slice(-21, -1);
  const btcSwingHigh = Math.max(...btcPrev.map((c) => c.high));
  const btcSwingLow = Math.min(...btcPrev.map((c) => c.low));
  const btcSmaVol = btcPrev.reduce((s, c) => s + c.volume, 0) / Math.max(1, btcPrev.length);

  const btcSweep = detectSweepAndInducement({
    symbol: 'BTC-PERP',
    candle: btcLast,
    swingLow: btcSwingLow,
    swingHigh: btcSwingHigh,
    smaVol20: btcSmaVol,
    atrPct: btcAtrPct,
    nearestMacroPoolDistPct: 99,
  });

  // Also detect SFP on previous BTC candle if current candle confirmed the reversal
  const btcPrev1 = btcCandles[btcCandles.length - 2];
  const btcPrevWindow = btcCandles.slice(-12, -2);
  const btcLocalLow = btcPrevWindow.length ? Math.min(...btcPrevWindow.map((c) => c.low)) : btcSwingLow;
  const btcLocalHigh = btcPrevWindow.length ? Math.max(...btcPrevWindow.map((c) => c.high)) : btcSwingHigh;
  const btcSfpLong = btcPrev1.low < btcLocalLow && btcLast.close > btcLocalLow && btcLast.close >= btcLast.open;
  const btcSfpShort = btcPrev1.high > btcLocalHigh && btcLast.close < btcLocalHigh && btcLast.close <= btcLast.open;

  const leaderSweepType: 'SSL_LONG' | 'BSL_SHORT' | 'NONE' =
    btcSweep.type !== 'NONE'
      ? btcSweep.type
      : btcSfpLong
      ? 'SSL_LONG'
      : btcSfpShort
      ? 'BSL_SHORT'
      : 'NONE';

  const side: 'LONG' | 'SHORT' | 'NONE' =
    leaderSweepType === 'SSL_LONG' ? 'LONG' : leaderSweepType === 'BSL_SHORT' ? 'SHORT' : 'NONE';

  // Estimate relative Beta between high-beta target (e.g. ZEC-PERP) and BTC leader
  const btcReturnPct = btcPrev1.close > 0 ? ((btcLast.close - btcPrev1.close) / btcPrev1.close) * 100 : 0;
  const tgtLast = targetCandles[targetCandles.length - 1];
  const tgtPrev1 = targetCandles[targetCandles.length - 2];
  const tgtReturnPct =
    tgtLast && tgtPrev1 && tgtPrev1.close > 0
      ? ((tgtLast.close - tgtPrev1.close) / tgtPrev1.close) * 100
      : 0;
  const betaRatio = Number(
    Math.min(4.0, Math.max(1.0, Math.abs(btcReturnPct) > 0.05 ? Math.abs(tgtReturnPct / btcReturnPct) : 1.45)).toFixed(2)
  );
  const targetLagPct = Number((btcReturnPct * betaRatio - tgtReturnPct).toFixed(2));

  const antiTop = evaluateAntiTopFilter({
    side: side === 'SHORT' ? 'SHORT' : 'LONG',
    candles: targetCandles,
    currentPrice: targetPrice,
    rsi15m: targetRsi15m,
  });

  const signalId = `btc_${leaderSweepType}_${targetSymbol}_${Math.floor(issuedAt / effectiveTtlMs)}`;

  if (side === 'NONE') {
    return {
      signalId,
      leaderSymbol: 'BTC-PERP',
      targetSymbol,
      side: 'NONE',
      leaderSweepType: 'NONE',
      betaRatio,
      targetLagPct,
      issuedAt,
      ttlMs: effectiveTtlMs,
      expiresAt,
      remainingMs,
      isExpired: false,
      volatilityRegime,
      antiTop,
      authorized: false,
      reason: `BTC Líder sin barrida SSL/BSL activa · ${volatilityRegime.regime}`,
    };
  }

  if (isExpired) {
    return {
      signalId,
      leaderSymbol: 'BTC-PERP',
      targetSymbol,
      side,
      leaderSweepType,
      betaRatio,
      targetLagPct,
      issuedAt,
      ttlMs: effectiveTtlMs,
      expiresAt,
      remainingMs: 0,
      isExpired: true,
      volatilityRegime,
      antiTop,
      authorized: false,
      reason: `EXPIRED_TTL: Señal ${leaderSweepType} de BTC hacia ${targetSymbol} caducó (> ${(effectiveTtlMs / 1000).toFixed(0)}s).`,
    };
  }

  if (!volatilityRegime.entryAuthorized) {
    return {
      signalId,
      leaderSymbol: 'BTC-PERP',
      targetSymbol,
      side,
      leaderSweepType,
      betaRatio,
      targetLagPct,
      issuedAt,
      ttlMs: effectiveTtlMs,
      expiresAt,
      remainingMs,
      isExpired: false,
      volatilityRegime,
      antiTop,
      authorized: false,
      reason: volatilityRegime.reason,
    };
  }

  if (!antiTop.passed) {
    return {
      signalId,
      leaderSymbol: 'BTC-PERP',
      targetSymbol,
      side,
      leaderSweepType,
      betaRatio,
      targetLagPct,
      issuedAt,
      ttlMs: effectiveTtlMs,
      expiresAt,
      remainingMs,
      isExpired: false,
      volatilityRegime,
      antiTop,
      authorized: false,
      reason: antiTop.reason,
    };
  }

  return {
    signalId,
    leaderSymbol: 'BTC-PERP',
    targetSymbol,
    side,
    leaderSweepType,
    betaRatio,
    targetLagPct,
    issuedAt,
    ttlMs: effectiveTtlMs,
    expiresAt,
    remainingMs,
    isExpired: false,
    volatilityRegime,
    antiTop,
    authorized: true,
    reason: `DISPARADOR BTC LÍDER (${leaderSweepType}) -> ALTA BETA ${targetSymbol} (Beta ${betaRatio}x) · TTL ${(remainingMs / 1000).toFixed(1)}s · ${volatilityRegime.regime} · ${antiTop.reason}`,
  };
}

/**
 * Generates a Hyperliquid-compliant 128-bit hex Client Order ID (cloid): "0x" + 32 hex chars.
 * Guarantees deterministic anti-duplicity across retries and endpoint failovers.
 */
export function buildDeterministicCloid(seed: string): `0x${string}` {
  let h1 = 0x811c9dc5;
  let h2 = 0xdeadbeef;
  let h3 = 0x9e3779b9;
  let h4 = 0x243f6a88;
  for (let i = 0; i < seed.length; i++) {
    const ch = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ (ch * 31), 0xc2b2ae35) >>> 0;
    h4 = Math.imul(h4 ^ (ch + 17), 0x27d4eb2f) >>> 0;
  }
  const hex =
    h1.toString(16).padStart(8, '0') +
    h2.toString(16).padStart(8, '0') +
    h3.toString(16).padStart(8, '0') +
    h4.toString(16).padStart(8, '0');
  return `0x${hex}`;
}
