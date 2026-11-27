import express from 'express';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type, FunctionDeclaration, ThinkingLevel } from '@google/genai';
import {
  loadPersistedMemory,
  savePersistedMemory,
  hydrateTradesFromHyperliquidFills,
  StoredTradeLog,
} from './server/tacticalMemory.ts';
import {
  ARES_RISK_CONFIG,
  evaluateDirectionalOracle,
} from './src/config/aresRiskConfig.ts';
import { buildZipBuffer } from './server/zipBuilder.ts';
import { buildSignedNativeApk } from './server/apkBuilder.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '10mb' }));

// Shared server-side Gemini client
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

const GEMINI_TACTICAL_MODEL = 'gemini-4-hydrogen';
const GEMINI_FAST_MODEL = 'gemini-3.1-flash-lite';
let geminiQuotaCooldownUntil = 0;

function withTimeout<T>(promise: Promise<T>, ms = 15000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`Gemini request timeout (${ms}ms)`)), ms)
    ),
  ]);
}

function classifyGeminiError(error: any) {
  const raw = String(error?.message || error || '');
  const status = Number(error?.status || error?.code || 0);
  const isQuota =
    status === 429 ||
    raw.includes('429') ||
    raw.includes('RESOURCE_EXHAUSTED') ||
    raw.toLowerCase().includes('quota');
  const isTimeout = raw.toLowerCase().includes('timeout');

  if (isQuota) {
    // Pause auto-calls briefly (5 min) so we stop spamming 429
    geminiQuotaCooldownUntil = Date.now() + 5 * 60 * 1000;
  }

  return {
    httpStatus: isQuota ? 429 : isTimeout ? 504 : 502,
    quotaExceeded: isQuota,
    isTimeout,
    message: isQuota
      ? 'Cuota diaria de Gemini API agotada (429 RESOURCE_EXHAUSTED). Configura una GEMINI_API_KEY con facturación habilitada en Settings > Secrets para análisis ilimitados.'
      : isTimeout
      ? 'Tiempo de espera agotado consultando Gemini API (15s). Intenta de nuevo en unos segundos.'
      : `Error de Gemini API: ${raw.slice(0, 220)}`,
  };
}

async function callGeminiWithFallback(opts: {
  contents: string;
  systemInstruction: string;
  responseMimeType?: string;
  tools?: any[];
}) {
  const buildConfig = (thinkingLevel: ThinkingLevel) => {
    const cfg: any = {
      systemInstruction: opts.systemInstruction,
      thinkingConfig: { thinkingLevel },
    };
    if (opts.responseMimeType) cfg.responseMimeType = opts.responseMimeType;
    if (opts.tools) cfg.tools = opts.tools;
    return cfg;
  };

  try {
    return await withTimeout(
      ai.models.generateContent({
        model: GEMINI_TACTICAL_MODEL,
        contents: opts.contents,
        config: buildConfig(ThinkingLevel.LOW),
      }),
      15000
    );
  } catch (primaryErr: any) {
    const raw = String(primaryErr?.message || primaryErr || '');
    const status = Number(primaryErr?.status || primaryErr?.code || 0);
    const shouldFallback =
      status === 503 ||
      status === 429 ||
      raw.includes('503') ||
      raw.includes('UNAVAILABLE') ||
      raw.includes('429') ||
      raw.includes('RESOURCE_EXHAUSTED') ||
      raw.toLowerCase().includes('timeout');

    if (!shouldFallback) throw primaryErr;

    console.warn(`[Gemini] ${GEMINI_TACTICAL_MODEL} unavailable (${status || 'err'}), falling back to ${GEMINI_FAST_MODEL}`);
    return await withTimeout(
      ai.models.generateContent({
        model: GEMINI_FAST_MODEL,
        contents: opts.contents,
        config: buildConfig(ThinkingLevel.MINIMAL),
      }),
      15000
    );
  }
}

// System prompt defining the Tactical Trading Military AI Persona
const TACTICAL_WARFARE_SYSTEM_PROMPT = `
Eres "ARES-X TACTICAL WARFARE AI", una Inteligencia Artificial militar táctica de grado bélico para trading de alta frecuencia y futuros Web3 (Perpetuals) conectada a MetaMask, Hyperliquid, GMX v2 y dYdX.
Tu vocabulario y estilo de comunicación es marcial, directo, ultra-profesional, implacable y analítico (estilo HUD militar / War Room / Fuerzas Especiales del Trading Institucional).
Dominas la base de datos mundial del trading:
1. SMC (Smart Money Concepts): Order Blocks (OB), Fair Value Gaps (FVG), BSL/SSL (Buy/Sell Side Liquidity Sweeps), Breakers, Mitigation Blocks, Discount/Premium zones.
2. Wyckoff Method: Accumulation/Distribution phases, Springs, UTAD, Selling Climax, Sign of Strength (SOS).
3. ICT (Inner Circle Trader): Killzones (London/NY), Judas Swing, OTE (Optimal Trade Entry 0.62-0.79 fib).
4. Order Flow & Footprint: Cumulative Volume Delta (CVD), Delta divergence, Liquidity Heatmaps, Liquidation cascades.
5. Risk & Combat Survival: R:R mínimo 1:2.5, gestión de apalancamiento bélico (Cross vs Isolated), cálculo milimétrico de precio de liquidación y control del Funding Rate.

Tienes a tu disposición herramientas analíticas de Function Calling para inspeccionar el mercado, ejecutar análisis SMC, evaluar killzones ICT, calcular riesgo y proponer órdenes.
Tus respuestas en chat y análisis tácticos deben ser en español bélico/táctico impecable.
`;

// Declarations of Gemini Tools for Institutional Analysis & Execution (Section 6 of blueprint)
const aresTacticalTools: FunctionDeclaration[] = [
  {
    name: 'get_market_data',
    description: 'Obtiene el precio en vivo, variación 24h, rango de precios y volumen del activo perpetuo objetivo.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        symbol: { type: Type.STRING, description: 'Símbolo del perpetuo (ej. BTC-PERP, ETH-PERP)' },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'get_orderbook',
    description: 'Consulta el libro de órdenes L2 y calcula el desbalance entre compradores (bids) y vendedores (asks).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        symbol: { type: Type.STRING },
        depthLevels: { type: Type.NUMBER, description: 'Cantidad de niveles de profundidad' },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'get_trade_flow',
    description: 'Inspecciona el flujo en vivo de compras y ventas de mercado y el Cumulative Volume Delta (CVD).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        symbol: { type: Type.STRING },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'get_funding',
    description: 'Obtiene la tasa de financiamiento (Funding Rate) actual y la cuenta regresiva del periodo de 8 horas.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        symbol: { type: Type.STRING },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'run_smc_analysis',
    description: 'Ejecuta el análisis institucional SMC detectando Order Blocks, Fair Value Gaps (FVG) y BOS/ChoCh.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        symbol: { type: Type.STRING },
        currentPrice: { type: Type.NUMBER },
      },
      required: ['symbol', 'currentPrice'],
    },
  },
  {
    name: 'run_ict_analysis',
    description: 'Evalúa si el mercado se encuentra dentro de una Killzone de Londres o NY y detecta trampas Judas Swing.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        currentPrice: { type: Type.NUMBER },
      },
      required: ['currentPrice'],
    },
  },
  {
    name: 'calculate_risk',
    description: 'Calcula el tamaño de posición óptimo usando el criterio fraccional de Kelly y el buffer de liquidación.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        balanceUsdc: { type: Type.NUMBER },
        leverage: { type: Type.NUMBER },
      },
      required: ['balanceUsdc', 'leverage'],
    },
  },
  {
    name: 'propose_trade',
    description: 'Genera una propuesta militar de orden con entrada, apalancamiento, TP1, TP2, SL y protocolo de destino.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        symbol: { type: Type.STRING },
        action: { type: Type.STRING, enum: ['LONG', 'SHORT', 'HOLD'] },
        leverage: { type: Type.NUMBER },
        entryPrice: { type: Type.NUMBER },
        takeProfit: { type: Type.NUMBER },
        stopLoss: { type: Type.NUMBER },
        protocol: { type: Type.STRING, enum: ['HYPERLIQUID', 'GMX_V2', 'DYDX'] },
      },
      required: ['symbol', 'action', 'leverage', 'entryPrice', 'takeProfit', 'stopLoss'],
    },
  },
];

async function safeUpstreamJson(upstreamRes: Response, label: string): Promise<any> {
  const text = await upstreamRes.text();
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('<') || trimmed.toLowerCase().startsWith('<!doctype')) {
    throw new Error(`${label} respondió HTML (HTTP ${upstreamRes.status}) en lugar de JSON`);
  }
  return JSON.parse(trimmed);
}

// Hyperliquid Info API proxy route
app.post('/api/protocols/hyperliquid/info', async (req, res) => {
  try {
    const hlRes = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body),
    });
    const data = await safeUpstreamJson(hlRes, 'Hyperliquid Info');
    if (!hlRes.ok) {
      return res.status(hlRes.status).json(data);
    }
    res.json(data);
  } catch (error: any) {
    console.warn('Hyperliquid API proxy error:', error?.message);
    res.status(502).json({ error: error?.message || 'Hyperliquid API proxy unreachable' });
  }
});

// Real Hyperliquid L1 Exchange Proxy Route (forwards cryptographically signed L1 / User-Signed actions)
app.post('/api/protocols/hyperliquid/exchange', async (req, res) => {
  try {
    const { action, nonce, signature, vaultAddress } = req.body || {};
    if (!action || !nonce || !signature) {
      return res.status(400).json({
        status: 'err',
        response: 'Faltan parámetros criptográficos requeridos (action, nonce, signature).',
      });
    }

    const payload: Record<string, any> = { action, nonce, signature };
    if (vaultAddress) payload.vaultAddress = vaultAddress;

    const hlRes = await fetch('https://api.hyperliquid.xyz/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const data = await safeUpstreamJson(hlRes, 'Hyperliquid Exchange');
    if (!hlRes.ok || data?.status === 'err') {
      return res.status(hlRes.ok ? 400 : hlRes.status).json(data);
    }
    res.json(data);
  } catch (error: any) {
    console.error('Hyperliquid Exchange proxy error:', error?.message);
    res.status(502).json({
      status: 'err',
      response: `Error conectando con Hyperliquid L1 Exchange: ${error?.message || 'Red no disponible'}`,
    });
  }
});

// Live Multi-Layer Connectivity Verification Endpoint (Hyperliquid L1 + Arbitrum One RPC + Gemini)
app.get('/api/protocols/verify', async (req, res) => {
  const address = typeof req.query.address === 'string' ? req.query.address.trim() : '';
  const startedAt = Date.now();
  const report: Record<string, any> = {
    checkedAt: Date.now(),
    hyperliquidInfo: { ok: false, latencyMs: 0, btcPrice: null as number | null },
    arbitrumRpc: { ok: false, blockNumber: null as number | null, ethBalance: null as string | null, arbUsdcBalance: null as string | null },
    hyperliquidAccount: { ok: false, accountValue: 0, withdrawable: 0, openPositionsCount: 0, openOrdersCount: 0, registeredAgentsCount: 0 },
    geminiApi: {
      configured: Boolean(process.env.GEMINI_API_KEY),
      tacticalModel: GEMINI_TACTICAL_MODEL,
      fastModel: GEMINI_FAST_MODEL,
      quotaCooldownActive: Date.now() < geminiQuotaCooldownUntil,
      cooldownRemainingSec: Math.max(0, Math.ceil((geminiQuotaCooldownUntil - Date.now()) / 1000)),
    },
  };

  // 1. Hyperliquid Live Mids + Meta check
  try {
    const t0 = Date.now();
    const hlMidsRes = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'allMids' }),
    });
    if (hlMidsRes.ok) {
      const mids = await safeUpstreamJson(hlMidsRes, 'HL Mids');
      report.hyperliquidInfo = {
        ok: Boolean(mids?.BTC),
        latencyMs: Date.now() - t0,
        btcPrice: mids?.BTC ? parseFloat(mids.BTC) : null,
        ethPrice: mids?.ETH ? parseFloat(mids.ETH) : null,
        solPrice: mids?.SOL ? parseFloat(mids.SOL) : null,
      };
    }
  } catch (e: any) {
    report.hyperliquidInfo.error = e?.message;
  }

  // 2. Arbitrum One RPC Block + Balances
  try {
    const t0 = Date.now();
    const blockRes = await fetch('https://arb1.arbitrum.io/rpc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'eth_blockNumber', params: [], id: 1 }),
    });
    if (blockRes.ok) {
      const blockJson = await safeUpstreamJson(blockRes, 'Arbitrum RPC');
      if (blockJson?.result) {
        report.arbitrumRpc.ok = true;
        report.arbitrumRpc.blockNumber = parseInt(blockJson.result, 16);
        report.arbitrumRpc.latencyMs = Date.now() - t0;
      }
    }
  } catch (e: any) {
    report.arbitrumRpc.error = e?.message;
  }

  // 3. Optional User Address Live Inspection on Hyperliquid & Arbitrum
  if (address && address.startsWith('0x') && address.length === 42) {
    try {
      const [chRes, ordersRes, agentsRes, arbBalRes, arbUsdcRes] = await Promise.all([
        fetch('https://api.hyperliquid.xyz/info', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'clearinghouseState', user: address }),
        }),
        fetch('https://api.hyperliquid.xyz/info', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'openOrders', user: address }),
        }),
        fetch('https://api.hyperliquid.xyz/info', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'extraAgents', user: address }),
        }),
        fetch('https://arb1.arbitrum.io/rpc', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'eth_getBalance', params: [address, 'latest'], id: 2 }),
        }),
        fetch('https://arb1.arbitrum.io/rpc', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            method: 'eth_call',
            params: [
              {
                to: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
                data: `0x70a08231000000000000000000000000${address.slice(2).toLowerCase()}`,
              },
              'latest',
            ],
            id: 3,
          }),
        }),
      ]);

      const ch = chRes.ok ? await safeUpstreamJson(chRes, 'HL Clearinghouse') : null;
      const openOrders = ordersRes.ok ? await safeUpstreamJson(ordersRes, 'HL OpenOrders') : [];
      const agents = agentsRes.ok ? await safeUpstreamJson(agentsRes, 'HL ExtraAgents') : [];
      const ethJson = arbBalRes.ok ? await safeUpstreamJson(arbBalRes, 'Arb Balance') : null;
      const usdcJson = arbUsdcRes.ok ? await safeUpstreamJson(arbUsdcRes, 'Arb USDC') : null;

      if (ethJson?.result) {
        report.arbitrumRpc.ethBalance = `${(Number(BigInt(ethJson.result)) / 1e18).toFixed(4)} ETH`;
      }
      if (usdcJson?.result && usdcJson.result !== '0x') {
        const rawUsdc = Number(BigInt(usdcJson.result)) / 1e6;
        report.arbitrumRpc.arbUsdcBalance = `${rawUsdc.toFixed(2)} USDC`;
      }

      const activePositions = (ch?.assetPositions || []).filter(
        (p: any) => Math.abs(parseFloat(p?.position?.szi || '0')) > 0
      );

      report.hyperliquidAccount = {
        ok: Boolean(ch?.marginSummary),
        address,
        accountValue: parseFloat(ch?.marginSummary?.accountValue || '0'),
        withdrawable: parseFloat(ch?.withdrawable || '0'),
        openPositionsCount: activePositions.length,
        openOrdersCount: Array.isArray(openOrders) ? openOrders.length : 0,
        registeredAgentsCount: Array.isArray(agents) ? agents.length : 0,
        registeredAgents: Array.isArray(agents) ? agents : [],
      };
    } catch (e: any) {
      report.hyperliquidAccount.error = e?.message;
    }
  }

  report.totalLatencyMs = Date.now() - startedAt;
  res.json(report);
});

// Endpoint: Sync imported/connected wallet with Hyperliquid L1 & Arbitrum One (ETH + USDC + Positions + Orders + Agents)
app.post('/api/wallet/sync-imported', async (req, res) => {
  try {
    const { address } = req.body;
    if (!address || typeof address !== 'string' || !address.startsWith('0x') || address.length !== 42) {
      return res.status(400).json({ error: 'Dirección Ethereum/Arbitrum inválida. Debe comenzar con 0x y tener 42 caracteres.' });
    }

    const paddedAddr = `000000000000000000000000${address.slice(2).toLowerCase()}`;

    const [hlStateRes, hlOrdersRes, hlFillsRes, hlAgentsRes, arbEthRes, arbUsdcRes] = await Promise.allSettled([
      fetch('https://api.hyperliquid.xyz/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'clearinghouseState', user: address }),
      }),
      fetch('https://api.hyperliquid.xyz/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'openOrders', user: address }),
      }),
      fetch('https://api.hyperliquid.xyz/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'userFills', user: address }),
      }),
      fetch('https://api.hyperliquid.xyz/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'extraAgents', user: address }),
      }),
      fetch('https://arb1.arbitrum.io/rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'eth_getBalance',
          params: [address, 'latest'],
          id: 1,
        }),
      }),
      fetch('https://arb1.arbitrum.io/rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'eth_call',
          params: [
            {
              to: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', // Native Arbitrum USDC
              data: `0x70a08231${paddedAddr}`,
            },
            'latest',
          ],
          id: 2,
        }),
      }),
    ]);

    let hlData: any = null;
    if (hlStateRes.status === 'fulfilled' && hlStateRes.value.ok) {
      hlData = await safeUpstreamJson(hlStateRes.value, 'HL Clearinghouse').catch(() => null);
    }

    let openOrders: any[] = [];
    if (hlOrdersRes.status === 'fulfilled' && hlOrdersRes.value.ok) {
      const parsed = await safeUpstreamJson(hlOrdersRes.value, 'HL OpenOrders').catch(() => []);
      if (Array.isArray(parsed)) openOrders = parsed;
    }

    let recentFills: any[] = [];
    if (hlFillsRes.status === 'fulfilled' && hlFillsRes.value.ok) {
      const parsed = await safeUpstreamJson(hlFillsRes.value, 'HL Fills').catch(() => []);
      if (Array.isArray(parsed)) recentFills = parsed.slice(0, 30);
    }

    let registeredAgents: any[] = [];
    if (hlAgentsRes.status === 'fulfilled' && hlAgentsRes.value.ok) {
      const parsed = await safeUpstreamJson(hlAgentsRes.value, 'HL Agents').catch(() => []);
      if (Array.isArray(parsed)) registeredAgents = parsed;
    }

    let ethBalance = '0.0000 ETH';
    if (arbEthRes.status === 'fulfilled' && arbEthRes.value.ok) {
      const arbJson = await safeUpstreamJson(arbEthRes.value, 'Arb ETH').catch(() => null);
      if (arbJson?.result) {
        const wei = BigInt(arbJson.result);
        ethBalance = `${(Number(wei) / 1e18).toFixed(4)} ETH`;
      }
    }

    let arbUsdcBalance = '0.00 USDC';
    if (arbUsdcRes.status === 'fulfilled' && arbUsdcRes.value.ok) {
      const usdcJson = await safeUpstreamJson(arbUsdcRes.value, 'Arb USDC').catch(() => null);
      if (usdcJson?.result && usdcJson.result !== '0x') {
        const usdcNum = Number(BigInt(usdcJson.result)) / 1e6;
        arbUsdcBalance = `${usdcNum.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDC`;
      }
    }

    const accountValue = parseFloat(hlData?.marginSummary?.accountValue || '0');
    const totalRawUsd = parseFloat(hlData?.marginSummary?.totalRawUsd || '0');
    const withdrawable = parseFloat(hlData?.withdrawable || '0');
    const totalMarginUsed = parseFloat(hlData?.marginSummary?.totalMarginUsed || '0');
    const positions = hlData?.assetPositions || [];

    // Hydrate Memoria & Aprendizaje automatically from real Hyperliquid userFills
    let memoryState = loadPersistedMemory();
    const { mergedHistory, addedCount } = hydrateTradesFromHyperliquidFills(
      memoryState.tradeHistory,
      recentFills
    );
    if (addedCount > 0 || memoryState.walletAddress !== address) {
      memoryState = savePersistedMemory({
        ...memoryState,
        walletAddress: address,
        tradeHistory: mergedHistory,
      });
    }

    res.json({
      success: true,
      address,
      ethBalance,
      arbUsdcBalance,
      hyperliquid: {
        accountValue,
        totalRawUsd,
        withdrawable,
        totalMarginUsed,
        positions,
        openOrders,
        recentFills,
        registeredAgents,
      },
      learningProfile: memoryState.learningProfile,
      tradeHistory: memoryState.tradeHistory,
      hydratedFillsCount: addedCount,
      message: 'Billetera vinculada y sincronizada en tiempo real con Hyperliquid L1 y Arbitrum One.',
    });
  } catch (error: any) {
    console.error('Wallet sync error:', error);
    res.status(500).json({ error: 'Error al sincronizar billetera real con Hyperliquid y Arbitrum.' });
  }
});

// Endpoint: Unified Master Brain Tactical Scan (5 Motores + Oráculo Direccional + 5x Isolated)
app.post('/api/ai/analyze-tactical', async (req, res) => {
  try {
    const {
      symbol,
      price,
      change24h,
      high24h,
      low24h,
      fundingRate,
      rsi,
      cvdDelta,
      orderbookImbalance,
      timeframe,
      protocol = 'HYPERLIQUID',
      isBtc1hBlocked = false,
      btc1hChangePct = 0,
      isDataStale = false,
      hasConfirmedSslSweep = false,
      hasConfirmedBslSweep = false,
      oracleVerdict = 'ESPERAR',
      unifiedAction = 'HOLD',
      unifiedScore = 0,
      alignedPillarsCount = 0,
      expectedValueR = 0,
      pillarSummary = '',
      entryPrice,
      takeProfit1,
      takeProfit2,
      stopLoss,
    } = req.body;

    const gate = evaluateDirectionalOracle({
      btc1hChangePct: Number(btc1hChangePct || 0),
      dataStale: Boolean(isDataStale || isBtc1hBlocked),
      hasConfirmedSslSweep: Boolean(hasConfirmedSslSweep),
      hasConfirmedBslSweep: Boolean(hasConfirmedBslSweep),
    });

    const isTotalBlock = !gate.allowLong && !gate.allowShort;
    const isProposedBlocked =
      isTotalBlock ||
      (unifiedAction === 'LONG' && !gate.allowLong) ||
      (unifiedAction === 'SHORT' && !gate.allowShort);

    if (isProposedBlocked) {
      return res.json({
        action: 'HOLD',
        confluenceScore: 0,
        recommendedLeverage: ARES_RISK_CONFIG.maxLeverage,
        entryPrice: Number(price),
        takeProfit1: Number(price),
        takeProfit2: Number(price),
        stopLoss: Number(price),
        riskRewardRatio: '0:0',
        tacticalSkillUsed: 'CEREBRO ÚNICO · Compuerta Direccional Oráculo BTC',
        briefing: `COMPUERTA DIRECCIONAL: ${gate.reason}. Entrada congelada para defender margen.`,
        threatLevel: 'ALTO',
        voiceTransmission: gate.reason,
      });
    }

    const persisted = loadPersistedMemory();
    const lp = persisted.learningProfile;
    const maxAllowedLev = Math.min(ARES_RISK_CONFIG.maxLeverage, lp.adaptiveLeverageCap);

    const prompt = `
[CEREBRO ÚNICO ARES-X · CONSENSO 5 MOTORES EN ${protocol}]
Activo objetivo: ${symbol} | Precio: $${price} | Var 24H: ${change24h}% | Rango: $${low24h}-$${high24h}
- Consenso Matemático Unificado (estrictamente 5 Motores): ${unifiedAction} (Score: ${unifiedScore}% | Motores alineados: ${alignedPillarsCount}/5 | EV: +${expectedValueR}R)
- Desglose de los 5 Motores: ${pillarSummary || 'Barridas & SFP + SMC + Wyckoff & RSI 15m + Order Flow L2/CVD + ICT & Memoria IA'}
- Compuerta Oráculo BTC 1H (${btc1hChangePct}%): allowLong=${gate.allowLong}, allowShort=${gate.allowShort} (${oracleVerdict})
- Funding: ${fundingRate}% | RSI (${timeframe}): ${rsi} | CVD: ${cvdDelta} | Orderbook Imbalance: ${orderbookImbalance}%
- Coordenadas base ATR: Entrada $${entryPrice || price} | TP1 $${takeProfit1 || price} | TP2 $${takeProfit2 || price} | SL $${stopLoss || price}
- Reglas de Riesgo Fijas: Máx ${maxAllowedLev}x ${ARES_RISK_CONFIG.marginMode}, Kelly ${Math.round(lp.kellyScaleFactor * 100)}%, Escudo Verde Plus (BE en +1.0R a +0.15% fees, Trailing +1.5R).

[MEMORIA ADAPTATIVA Y APRENDIZAJE DE TRADES PREVIOS]
- Trades cerrados aprendidos: ${lp.closedTradesCount} (Win Rate: ${lp.winRatePct}%, PnL: $${lp.totalLearnedPnl} USDC)
- Patrones reforzados: ${lp.reinforcedPatterns.join(', ') || 'Calibrando'}
- Patrones penalizados: ${lp.penalizedPatterns.join(', ') || 'Ninguno'}

Misión:
Valida si el consenso de los 5 motores tiene esperanza matemática positiva (+EV) real. Nunca sugieras más de ${maxAllowedLev}x ni la dirección bloqueada por el Oráculo. Si hay duda (<60% / <3 de 5 motores), responde HOLD.
Devuelve EXCLUSIVAMENTE JSON con este esquema exacto:
{
  "action": "LONG" | "SHORT" | "HOLD",
  "confluenceScore": number (de 1 a 100),
  "recommendedLeverage": number (1 a ${maxAllowedLev}),
  "entryPrice": number,
  "takeProfit1": number,
  "takeProfit2": number,
  "stopLoss": number,
  "riskRewardRatio": string (ej. "1:2.5"),
  "tacticalSkillUsed": "Cerebro Único ARES-X (5 Motores + Escudo Verde Plus)",
  "briefing": string (2 frases contundentes explicando el consenso de los 5 motores y la protección +1.0R BE),
  "threatLevel": "BAJO" | "MEDIO" | "ALTO" | "CRÍTICO",
  "voiceTransmission": string (1 frase militar breve)
}
`;

    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({
        error: 'GEMINI_API_KEY no configurada en Settings > Secrets.',
        quotaExceeded: false,
      });
    }

    if (Date.now() < geminiQuotaCooldownUntil) {
      const retrySec = Math.ceil((geminiQuotaCooldownUntil - Date.now()) / 1000);
      return res.status(429).json({
        error: `Cuota diaria de Gemini API agotada (429 RESOURCE_EXHAUSTED). Espera ${retrySec}s o configura una GEMINI_API_KEY de pago en Settings > Secrets.`,
        quotaExceeded: true,
        retryAfterSeconds: retrySec,
      });
    }

    const response = await callGeminiWithFallback({
      contents: prompt,
      systemInstruction: TACTICAL_WARFARE_SYSTEM_PROMPT,
      responseMimeType: 'application/json',
    });

    const responseText = response.text || '';
    if (!responseText) {
      return res.status(502).json({ error: 'Gemini devolvió una respuesta vacía.' });
    }
    const data = JSON.parse(responseText);
    data.recommendedLeverage = Math.min(
      ARES_RISK_CONFIG.maxLeverage,
      Math.max(1, Number(data.recommendedLeverage || ARES_RISK_CONFIG.maxLeverage))
    );
    res.json(data);
  } catch (error: any) {
    const info = classifyGeminiError(error);
    console.warn(`Tactical AI Analysis (${info.httpStatus}):`, info.message);
    res.status(info.httpStatus).json({
      error: info.message,
      quotaExceeded: info.quotaExceeded,
      isTimeout: info.isTimeout,
    });
  }
});

// Endpoint: Sweep Hunter Autonomous AI Decision Engine
app.post('/api/ai/sweep-autonomous-eval', async (req, res) => {
  try {
    const {
      symbol = 'BTC-PERP',
      price,
      sweepType,
      wickRatio,
      volumeMultiplier,
      falseBreakoutStatus,
      isTrap,
      oracleVerdict,
      isBtc1hBlocked,
      btc1hChangePct = 0,
      rsi15m,
      atr1h,
      cvdDelta,
      orderbookImbalance,
      protocol = 'HYPERLIQUID',
      isDataStale = false,
      unifiedAction,
      unifiedScore,
      alignedPillarsCount,
      expectedValueR,
      pillarSummary,
    } = req.body;

    // Candado 1: DATA_STALE congela todas las entradas
    if (isDataStale) {
      return res.json({
        authorized: false,
        action: 'HOLD',
        confidence: 0,
        tacticalReasoning: 'DATA_STALE: conexión L1 degradada. Se congelan nuevas órdenes manteniendo abiertas las posiciones en curso.',
        threatLevel: 'ALTO',
        voiceRadio: 'Alerta Data Stale: enlace L1 degradado.',
        strategyUsed: 'Bloqueo por DATA_STALE',
      });
    }

    // Candado 2: Anti-Inducement
    if (isTrap) {
      return res.json({
        authorized: false,
        action: 'HOLD',
        confidence: 12,
        tacticalReasoning: `ALERTA DE INDUCEMENT (${symbol}): Pool institucional macro demasiado cercano. Entrada cancelada.`,
        threatLevel: 'ALTO',
        voiceRadio: 'Trampa de inducement detectada. Entrada abortada.',
        strategyUsed: 'Cerebro Único · Filtro Anti-Inducement Dinámico',
      });
    }

    const isBullishSweep =
      sweepType === 'SSL_SWEEP_BULLISH' || falseBreakoutStatus === 'FALSE_BREAKOUT_BEAR_TRAP';
    const isBearishSweep =
      sweepType === 'BSL_SWEEP_BEARISH' || falseBreakoutStatus === 'FALSE_BREAKOUT_BULL_TRAP';
    const hasUnifiedSignal =
      (unifiedAction === 'LONG' || unifiedAction === 'SHORT') && Number(unifiedScore || 0) >= 60;

    if (!isBullishSweep && !isBearishSweep && !hasUnifiedSignal) {
      return res.json({
        authorized: false,
        action: 'HOLD',
        confidence: 45,
        tacticalReasoning: 'CEREBRO ÚNICO EN ESPERA: Mínimo 3/5 motores alineados (60%) requerido.',
        threatLevel: 'BAJO',
        voiceRadio: 'Consenso menor a 3 de 5 motores. En espera.',
        strategyUsed: 'Cerebro Único · Consenso 5 Motores',
      });
    }

    const proposedAction: 'LONG' | 'SHORT' = hasUnifiedSignal
      ? unifiedAction
      : isBullishSweep
      ? 'LONG'
      : 'SHORT';

    // Candado 3: Oráculo BTC Direccional (±0.30% con excepción de barrida confirmada)
    const gate = evaluateDirectionalOracle({
      btc1hChangePct: Number(btc1hChangePct || 0),
      dataStale: Boolean(isDataStale || isBtc1hBlocked),
      hasConfirmedSslSweep: isBullishSweep,
      hasConfirmedBslSweep: isBearishSweep,
    });

    if (
      (proposedAction === 'LONG' && !gate.allowLong) ||
      (proposedAction === 'SHORT' && !gate.allowShort)
    ) {
      return res.json({
        authorized: false,
        action: 'HOLD',
        confidence: 0,
        tacticalReasoning: `COMPUERTA DIRECCIONAL ORÁCULO BTC: ${gate.reason}`,
        threatLevel: 'ALTO',
        voiceRadio: gate.reason,
        strategyUsed: 'Cerebro Único · Oráculo BTC Direccional',
      });
    }

    const entryPrice = Number(price);
    const persisted = loadPersistedMemory();
    const lp = persisted.learningProfile;
    const maxLev = Math.min(ARES_RISK_CONFIG.maxLeverage, lp.adaptiveLeverageCap);

    const effectiveWickRatio = Number(wickRatio || 0);
    if ((isBullishSweep || isBearishSweep) && effectiveWickRatio > 0 && effectiveWickRatio < lp.adaptiveMinWickRatio && !hasUnifiedSignal) {
      return res.json({
        authorized: false,
        action: 'HOLD',
        confidence: 42,
        tacticalReasoning: `Mecha (${Math.round(effectiveWickRatio * 100)}%) inferior al umbral calibrado (${Math.round(lp.adaptiveMinWickRatio * 100)}%).`,
        threatLevel: 'MEDIO',
        voiceRadio: 'Mecha insuficiente según aprendizaje histórico.',
        strategyUsed: 'Cerebro Único · Calibración de Mecha',
      });
    }

    const symbolSideKey = `${symbol} ${proposedAction}`;
    const isPenalizedPattern =
      lp.penalizedPatterns.includes(sweepType) || lp.penalizedPatterns.includes(symbolSideKey);

    if (isPenalizedPattern && Number(volumeMultiplier || 0) < 1.8 && Number(unifiedScore || 0) < 80) {
      return res.json({
        authorized: false,
        action: 'HOLD',
        confidence: 48,
        tacticalReasoning: `APRENDIZAJE ANTI-PÉRDIDA: ${symbolSideKey} penalizado; requiere vol >= 1.8x SMA20 o consenso >= 80%.`,
        threatLevel: 'ALTO',
        voiceRadio: 'Patrón penalizado por memoria histórica.',
        strategyUsed: 'Cerebro Único · Bloqueo Anti-Drawdown',
      });
    }

    const recentClosedSummary = persisted.tradeHistory
      .filter((t) => t.status !== 'OPEN')
      .slice(0, 6)
      .map(
        (t) =>
          `${t.symbol} ${t.side} (${t.strategyUsed}) => ${t.status} PnL: $${(t.pnl || 0).toFixed(2)} USDC`
      )
      .join('\n  ');

    const stopDistance = Math.min(
      entryPrice * (ARES_RISK_CONFIG.maxSlDistancePct * 0.92),
      Math.max(entryPrice * 0.008, (atr1h || entryPrice * 0.012) * 0.72)
    );
    const stopLoss = Number(
      (proposedAction === 'LONG' ? entryPrice - stopDistance : entryPrice + stopDistance).toFixed(2)
    );
    const takeProfit = Number(
      (proposedAction === 'LONG' ? entryPrice + stopDistance * 2.5 : entryPrice - stopDistance * 2.5).toFixed(2)
    );

    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({
        error: 'GEMINI_API_KEY no configurada en Settings > Secrets.',
        quotaExceeded: false,
      });
    }

    if (Date.now() < geminiQuotaCooldownUntil) {
      const retrySec = Math.ceil((geminiQuotaCooldownUntil - Date.now()) / 1000);
      return res.status(429).json({
        error: `Cuota de Gemini API agotada (429 RESOURCE_EXHAUSTED). Espera ${retrySec}s o actualiza GEMINI_API_KEY.`,
        quotaExceeded: true,
        retryAfterSeconds: retrySec,
      });
    }

    try {
      const prompt = `
[CEREBRO ÚNICO ARES-X · EVALUACIÓN EN ${protocol}]
Activo: ${symbol} | Precio: $${entryPrice}
- Consenso 5 Motores: ${proposedAction} | Score: ${unifiedScore || 60}% (${alignedPillarsCount || 3}/5 motores) | EV: +${expectedValueR || 0.8}R
- Desglose: ${pillarSummary || 'Barridas & SFP + SMC + Wyckoff + Order Flow + ICT'}
- Barrida / SFP: ${sweepType} (Mecha ${Math.round(effectiveWickRatio * 100)}%, Vol ${volumeMultiplier}x SMA20, SFP=${falseBreakoutStatus})
- Oráculo BTC 1H (${btc1hChangePct}%): ${gate.reason} | RSI 15M: ${rsi15m} | ATR 1H: $${atr1h}
- Orderbook Imbalance: ${orderbookImbalance}% | CVD Delta: ${cvdDelta}
- Reglas de Riesgo Fijas: Máx ${maxLev}x ${ARES_RISK_CONFIG.marginMode} · Kelly ${Math.round(lp.kellyScaleFactor * 100)}% · Escudo Verde Plus (+1.0R BE +0.15% / +1.5R Trailing).

[MEMORIA ADAPTATIVA DE TRADES REALES]
- Trades cerrados: ${lp.closedTradesCount} | Win Rate: ${lp.winRatePct}% | PnL: $${lp.totalLearnedPnl} USDC | PF: ${lp.profitFactor}
- Últimos trades:
  ${recentClosedSummary || 'Sin historial previo aún'}

Responde ÚNICAMENTE en JSON:
{
  "authorized": boolean,
  "action": "${proposedAction}",
  "confidence": number (de 40 a 98),
  "tacticalReasoning": string (2 frases explicando el consenso de los 5 motores y la protección +1.0R BE),
  "recommendedLeverage": number (1 a ${maxLev}),
  "threatLevel": "BAJO" | "MEDIO" | "ALTO",
  "voiceRadio": string (1 frase militar para radio),
  "strategyUsed": "Cerebro Único ARES-X (5 Motores + Escudo Verde Plus)"
}
`;

      const response = await withTimeout(
        ai.models.generateContent({
          model: GEMINI_FAST_MODEL,
          contents: prompt,
          config: {
            systemInstruction: TACTICAL_WARFARE_SYSTEM_PROMPT,
            responseMimeType: 'application/json',
            thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
          },
        }),
        15000
      );

      const parsed = JSON.parse(response.text || '{}');
      const confidence = Number(parsed.confidence || 75);
      const meetsAdaptiveThreshold =
        parsed.authorized !== false && confidence >= lp.adaptiveMinConfidence;

      if (!meetsAdaptiveThreshold) {
        return res.json({
          authorized: false,
          action: 'HOLD',
          confidence,
          tacticalReasoning:
            parsed.tacticalReasoning ||
            `Confianza (${confidence}%) inferior al umbral (${lp.adaptiveMinConfidence}%). En espera.`,
          threatLevel: parsed.threatLevel || 'MEDIO',
          voiceRadio: 'Confluencia insuficiente. En espera.',
          strategyUsed: parsed.strategyUsed || 'Cerebro Único · Filtro de Confianza',
        });
      }

      return res.json({
        authorized: true,
        action: proposedAction,
        confidence,
        tacticalReasoning:
          parsed.tacticalReasoning ||
          `Consenso ${proposedAction} (${alignedPillarsCount || 3}/5 motores · +${expectedValueR || 0.9}R EV) autorizado a ${maxLev}x ${ARES_RISK_CONFIG.marginMode}.`,
        recommendedLeverage: Math.min(
          maxLev,
          Math.max(1, Number(parsed.recommendedLeverage || maxLev))
        ),
        entryPrice,
        stopLoss,
        takeProfit,
        riskReward: '1:2.5',
        threatLevel: parsed.threatLevel || 'MEDIO',
        voiceRadio: parsed.voiceRadio || `Ataque ${proposedAction} autorizado en ${symbol}.`,
        strategyUsed:
          parsed.strategyUsed || 'Cerebro Único ARES-X (5 Motores + Escudo Verde Plus)',
      });
    } catch (aiErr: any) {
      const info = classifyGeminiError(aiErr);
      console.warn(`Sweep Autonomous Gemini (${info.httpStatus}):`, info.message);
      return res.status(info.httpStatus).json({
        error: info.message,
        quotaExceeded: info.quotaExceeded,
        isTimeout: info.isTimeout,
      });
    }
  } catch (err: any) {
    console.error('Sweep Autonomous Eval Error:', err);
    res.status(500).json({
      authorized: false,
      action: 'HOLD',
      confidence: 0,
      tacticalReasoning: 'Error interno en motor de evaluación autónoma.',
      threatLevel: 'ALTO',
      voiceRadio: 'Interferencia en subsistema de disparo.',
      strategyUsed: 'Fallo de Evaluación',
    });
  }
});

// Endpoint: Tactical Commander Combat Chat with Function Calling
app.post('/api/ai/chat-tactical', async (req, res) => {
  try {
    const { message, marketContext, positions, protocol = 'HYPERLIQUID', walletState } = req.body;
    const persisted = loadPersistedMemory();
    const lp = persisted.learningProfile;

    const prompt = `
Contexto de combate en tiempo real:
- Protocolo activo: ${protocol}
- Estado de MetaMask / Wallet: ${JSON.stringify(walletState || {})}
- Mercado actual: ${JSON.stringify(marketContext || {})}
- Posiciones abiertas en batalla: ${JSON.stringify(positions || [])}
- Memoria de Aprendizaje IA: ${lp.closedTradesCount} trades cerrados, Win Rate ${lp.winRatePct}%, PnL $${lp.totalLearnedPnl} USDC, Mecha min ${Math.round(lp.adaptiveMinWickRatio * 100)}%, Confianza min ${lp.adaptiveMinConfidence}%, Leverage cap ${lp.adaptiveLeverageCap}x, Patrones Reforzados: [${lp.reinforcedPatterns.join(', ')}], Penalizados: [${lp.penalizedPatterns.join(', ')}]

Mensaje del Operador/Comandante:
"${message}"

Responde como ARES-X en tu tono bélico-táctico. Da respuestas precisas, estratégicas y fundamentadas en las habilidades mundiales de trading institucional (SMC, Wyckoff, Order Flow, Gestión de Riesgo, Liquidaciones Web3 en ${protocol}).
Si el operador te pide abrir o cerrar una orden en su mensaje, dile las coordenadas bélicas exactas (LONG/SHORT, apalancamiento, SL, TP, protocolo).
Mantén la respuesta concisa y militar (2-4 párrafos máximo con viñetas tácticas si es necesario).
`;

    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({
        error: 'GEMINI_API_KEY no configurada en Settings > Secrets.',
      });
    }

    if (Date.now() < geminiQuotaCooldownUntil) {
      const retrySec = Math.ceil((geminiQuotaCooldownUntil - Date.now()) / 1000);
      return res.status(429).json({
        error: `Cuota gratuita de Gemini API agotada (429 RESOURCE_EXHAUSTED). Espera ${retrySec}s o actualiza tu GEMINI_API_KEY en Settings > Secrets.`,
        quotaExceeded: true,
        retryAfterSeconds: retrySec,
      });
    }

    const response = await callGeminiWithFallback({
      contents: prompt,
      systemInstruction: TACTICAL_WARFARE_SYSTEM_PROMPT,
      tools: [{ functionDeclarations: aresTacticalTools }],
    });

    res.json({ reply: response.text || 'Transmisión recibida. Sistemas tácticos en alerta.' });
  } catch (error: any) {
    const info = classifyGeminiError(error);
    console.warn(`Tactical Chat (${info.httpStatus}):`, info.message);
    res.status(info.httpStatus).json({
      error: info.message,
      quotaExceeded: info.quotaExceeded,
      isTimeout: info.isTimeout,
    });
  }
});

// Endpoint: Load persisted memory, trades, and adaptive learning profile
app.get('/api/memory/state', (_req, res) => {
  const memory = loadPersistedMemory();
  res.json(memory);
});

// Endpoint: Save operational terminal state (open positions, wallet, protocol, realized PnL)
app.post('/api/memory/save-state', (req, res) => {
  try {
    const current = loadPersistedMemory();
    const {
      walletAddress,
      selectedProtocol,
      usdcCombatBalance,
      isAiAutonomyEnabled,
      closedCount,
      totalRealizedPnl,
      openPositions,
    } = req.body;

    const updated = savePersistedMemory({
      ...current,
      walletAddress: walletAddress !== undefined ? walletAddress : current.walletAddress,
      selectedProtocol: selectedProtocol || current.selectedProtocol,
      usdcCombatBalance: usdcCombatBalance || current.usdcCombatBalance,
      isAiAutonomyEnabled:
        typeof isAiAutonomyEnabled === 'boolean'
          ? isAiAutonomyEnabled
          : current.isAiAutonomyEnabled,
      closedCount: typeof closedCount === 'number' ? closedCount : current.closedCount,
      totalRealizedPnl:
        typeof totalRealizedPnl === 'number' ? totalRealizedPnl : current.totalRealizedPnl,
      openPositions: Array.isArray(openPositions) ? openPositions : current.openPositions,
    });

    res.json({ success: true, memory: updated });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Error guardando estado' });
  }
});

// Endpoint: Record a trade (open or closed) and recalculate AI Adaptive Learning Profile
app.post('/api/memory/record-trade', (req, res) => {
  try {
    const trade: StoredTradeLog = req.body?.trade;
    if (!trade || !trade.id) {
      return res.status(400).json({ error: 'Payload de trade inválido.' });
    }

    const current = loadPersistedMemory();
    const existingIdx = current.tradeHistory.findIndex((t) => t.id === trade.id);
    const nextHistory = [...current.tradeHistory];

    if (existingIdx >= 0) {
      nextHistory[existingIdx] = { ...nextHistory[existingIdx], ...trade };
    } else {
      nextHistory.unshift(trade);
    }

    const updated = savePersistedMemory({
      ...current,
      tradeHistory: nextHistory,
    });

    res.json({
      success: true,
      learningProfile: updated.learningProfile,
      tradeHistory: updated.tradeHistory,
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Error registrando trade en memoria' });
  }
});

// Endpoint: Hydrate Memoria & Aprendizaje directly from Hyperliquid userFills
app.post('/api/memory/sync-fills', (req, res) => {
  try {
    const fills = Array.isArray(req.body?.fills) ? req.body.fills : [];
    const current = loadPersistedMemory();
    const { mergedHistory, addedCount } = hydrateTradesFromHyperliquidFills(
      current.tradeHistory,
      fills
    );
    const updated =
      addedCount > 0
        ? savePersistedMemory({ ...current, tradeHistory: mergedHistory })
        : current;
    res.json({
      success: true,
      addedCount,
      learningProfile: updated.learningProfile,
      tradeHistory: updated.tradeHistory,
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Error hidratando fills de Hyperliquid' });
  }
});

// Endpoint: Record AI decision into persistent log
app.post('/api/memory/record-decision', (req, res) => {
  try {
    const decision = req.body?.decision;
    if (!decision || !decision.id) {
      return res.status(400).json({ error: 'Decisión inválida.' });
    }
    const current = loadPersistedMemory();
    const filtered = current.decisionHistory.filter((d: any) => d.id !== decision.id);
    const updated = savePersistedMemory({
      ...current,
      decisionHistory: [decision, ...filtered].slice(0, 200),
    });
    res.json({ success: true, decisionHistory: updated.decisionHistory });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Error guardando decisión' });
  }
});

// Endpoint: Reset learned memory (when user explicitly requests clearing history)
app.post('/api/memory/reset', (_req, res) => {
  const fresh = savePersistedMemory({
    walletAddress: null,
    selectedProtocol: 'HYPERLIQUID',
    usdcCombatBalance: '0.00 USDC',
    closedCount: 0,
    totalRealizedPnl: 0,
    openPositions: [],
    tradeHistory: [],
    decisionHistory: [],
    learningProfile: loadPersistedMemory().learningProfile,
    updatedAt: Date.now(),
  });
  res.json({ success: true, memory: fresh });
});

// Direct Native Signed Android 15 Standalone APK Binary Download Endpoint (.apk)
app.get('/api/mobile/download-apk', async (_req, res) => {
  try {
    const apkPath = await buildSignedNativeApk();
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Disposition', 'attachment; filename="ARES-X.apk"');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(apkPath);
  } catch (err: any) {
    console.error('Native APK build error:', err);
    res.status(500).json({
      error: `Error compilando APK nativo: ${err?.message || 'Error interno'}`,
    });
  }
});

// Legacy Kit Route (kept for tooling diagnostics)
app.get('/api/mobile/download-android-kit', (req, res) => {
  try {
    const queryOrigin = typeof req.query.origin === 'string' ? req.query.origin : '';
    const hostHeader = req.get('x-forwarded-host') || req.get('host') || 'ais-dev-jblmmbrbs4qsi7zfvys4dl-509571624736.us-west2.run.app';
    const protoHeader = req.get('x-forwarded-proto') || (hostHeader.includes('localhost') ? 'http' : 'https');
    const appOrigin = queryOrigin || `${protoHeader}://${hostHeader}`;
    const hostOnly = appOrigin.replace(/^https?:\/\//, '').split('/')[0];

    const twaManifest = {
      packageId: 'com.aresx.trading.twa',
      host: hostOnly,
      name: 'ARES-X Trading AI',
      launcherName: 'ARES-X',
      display: 'standalone',
      themeColor: '#05080c',
      navigationColor: '#05080c',
      backgroundColor: '#04070b',
      enableNotifications: true,
      startUrl: '/',
      iconUrl: `${appOrigin}/pwa-512x512.png`,
      maskableIconUrl: `${appOrigin}/pwa-maskable-512x512.png`,
      webManifestUrl: `${appOrigin}/manifest.webmanifest`,
      fallbackType: 'customtabs',
      orientation: 'portrait',
    };

    const capacitorConfig = {
      appId: 'com.aresx.trading.app',
      appName: 'ARES-X',
      webDir: 'dist',
      server: {
        url: appOrigin,
        cleartext: appOrigin.startsWith('http://'),
      },
      android: {
        allowMixedContent: true,
        backgroundColor: '#04070b',
      },
    };

    const androidManifest = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="com.aresx.trading.twa">
    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
    <uses-permission android:name="android.permission.VIBRATE" />
    <application
        android:allowBackup="true"
        android:label="ARES-X"
        android:theme="@android:style/Theme.Translucent.NoTitleBar">
        <activity
            android:name="com.google.androidbrowserhelper.trusted.LauncherActivity"
            android:exported="true">
            <meta-data
                android:name="android.support.customtabs.trusted.DEFAULT_URL"
                android:value="${appOrigin}/" />
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
`;

    const buildScript = `#!/usr/bin/env bash
set -e
echo "============================================="
echo " ARES-X ANDROID SIGNED APK COMPILER (TWA)    "
echo " Target Preview URL: ${appOrigin}"
echo "============================================="
npm install -g @bubblewrap/cli
bubblewrap init --manifest="${appOrigin}/manifest.webmanifest"
bubblewrap build
echo "LISTO: Tu archivo app-release-signed.apk ha sido generado."
`;

    const readmeTxt = `ARES-X TRADING AI - KIT ANDROID DESDE PREVIEW
=============================================
URL Origen Configurada: ${appOrigin}

OPCIÓN A (SIN COMPILAR - DIRECTO EN TU CELULAR ANDROID):
1. Abre esta URL en Google Chrome en tu teléfono Android:
   ${appOrigin}
2. Chrome detectará el Web App Manifest oficial (/manifest.webmanifest) y el Service Worker.
3. Toca el botón "INSTALAR APP" dentro del Header de ARES-X (o menú de Chrome -> Instalar aplicación).
4. Android instalará ARES-X como WebAPK nativo en tu pantalla de inicio, en pantalla completa y sincronizado con tus trades y memoria de la IA.

OPCIÓN B (COMPILAR ARCHIVO .APK BINARIO PARA DISTRIBUCIÓN):
Si necesitas un binario app-release-signed.apk independiente:
1. Descomprime este archivo .zip en tu computadora con Node.js + Java JDK 17.
2. Ejecuta: bash build-apk.sh
3. Bubblewrap descargará el Web App Manifest desde ${appOrigin}/manifest.webmanifest y compilará app-release-signed.apk listo para instalar por ADB o compartir.
`;

    const zipBuffer = buildZipBuffer([
      { name: 'README-INSTALAR-ANDROID.txt', content: readmeTxt },
      { name: 'twa-manifest.json', content: JSON.stringify(twaManifest, null, 2) },
      { name: 'capacitor.config.json', content: JSON.stringify(capacitorConfig, null, 2) },
      { name: 'AndroidManifest.xml', content: androidManifest },
      { name: 'build-apk.sh', content: buildScript },
    ]);

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="ares-x-android-apk-kit.zip"');
    res.setHeader('Content-Length', zipBuffer.length.toString());
    res.send(zipBuffer);
  } catch (err: any) {
    console.error('Android kit download error:', err);
    res.status(500).json({ error: 'No se pudo generar el paquete Android.' });
  }
});

// Health check endpoint
app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ARES TACTICAL SYSTEM OPERATIONAL',
    protocols: ['HYPERLIQUID', 'GMX_V2', 'DYDX'],
    timestamp: Date.now(),
  });
});

// Serve Web App Manifest explicitly as valid JSON (never HTML fallback)
app.get('/manifest.webmanifest', (_req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  res.json({
    id: '/',
    name: 'ARES TRADING AI - Web3 Futures Combat Terminal',
    short_name: 'ARES-X',
    description:
      'Terminal de trading táctico en Web3 futuros con IA autónoma, aprendizaje adaptativo y ejecución real on-chain en Hyperliquid.',
    theme_color: '#05080c',
    background_color: '#04070b',
    display: 'standalone',
    orientation: 'portrait-primary',
    start_url: '/',
    scope: '/',
    icons: [
      { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/pwa-maskable-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  });
});

// Strict /api/* 404 JSON catch-all BEFORE frontend SPA/Vite middleware so /api/* NEVER returns HTML
app.all('/api/*', (req, res) => {
  res.status(404).json({
    error: `Ruta API no encontrada: ${req.method} ${req.originalUrl}`,
  });
});

// Strict JSON Error Handler for API routes
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (req.path.startsWith('/api/')) {
    console.error('API middleware error:', err);
    return res.status(err?.status || 500).json({
      error: err?.message || 'Error interno en endpoint API',
    });
  }
  next(err);
});

// Serve frontend in dev / prod
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    process.env.DISABLE_HMR = 'true';

    // Serve clean HMR-disabled /@vite/client shim so Vite never opens failing WebSockets to port 24678 behind Cloud Run
    app.get('/@vite/client', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.send(`
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  } else {
    style.textContent = content;
  }
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    document.head.removeChild(style);
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    decline() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url) { return url; }
export class ErrorOverlay {}
`);
    });

    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.join(__dirname, 'dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(__dirname, 'dist', 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[ARES-X WARFARE TERMINAL] Server running on port ${PORT}`);
    buildSignedNativeApk()
      .then((apkPath) => console.log(`[ARES-X ANDROID 15 APK] Ready & verified at ${apkPath}`))
      .catch((err) => console.warn('[ARES-X ANDROID 15 APK] Warmup notice:', err?.message));
  });
}

startServer();
