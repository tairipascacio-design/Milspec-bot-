import WebSocket, { WebSocketServer } from 'ws';
import type { Server as HttpServer } from 'http';
import type { Response as ExpressResponse } from 'express';
import { encode } from '@msgpack/msgpack';
import { keccak256, parseSignature, hexToBytes, concatBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  ARES_RISK_CONFIG,
  Candle,
  VolatilityRegimeResult,
  BtcLeaderSweepTrigger,
  buildDeterministicCloid,
  clampSignalTtlMs,
  computePositionSizing,
  detectVolatilityRegime,
  evaluateBtcLeaderToHighBetaTrigger,
  evaluateDirectionalOracle,
  evaluateEscudoVerdePlus,
} from '../src/config/aresRiskConfig.ts';
import {
  HL_WS_ENDPOINTS,
  getTransportRedundancyTelemetry,
  postHyperliquidExchange,
  postHyperliquidInfo,
  recordWsHealth,
  registerWsPostSender,
} from './hyperliquidTransport.ts';
import { loadPersistedMemory, savePersistedMemory } from './tacticalMemory.ts';

interface BookSnapshot {
  bestBid: number;
  bestAsk: number;
  bids: Array<{ price: number; amount: number; total: number }>;
  asks: Array<{ price: number; amount: number; total: number }>;
  imbalance: number;
  updatedAt: number;
}

interface CloudArmedSession {
  armed: boolean;
  userAddress: string | null;
  agentAddress: string | null;
  // Kept strictly in volatile server RAM, never persisted to disk or exposed in HTTP responses
  agentPrivateKey: `0x${string}` | null;
  ttlMs: number;
  makerPostOnly: boolean;
  targetCoins: string[];
  armedAt: number | null;
}

interface CloudExecutionEvent {
  id: string;
  timestamp: number;
  symbol: string;
  side: 'LONG' | 'SHORT';
  cloid: string;
  mode: 'POST_ONLY_MAKER' | 'IOC_REDUCE_ONLY';
  price: number;
  marginUsdc: number;
  leverage: number;
  routeUsed: string;
  status: 'RESTING_MAKER' | 'FILLED' | 'REJECTED' | 'EXPIRED_TTL';
  message: string;
}

function floatToWire(x: number): string {
  const rounded = x.toFixed(8);
  let trimmed = rounded;
  if (trimmed.includes('.')) trimmed = trimmed.replace(/\.?0+$/, '');
  if (trimmed === '-0' || trimmed === '') return '0';
  return trimmed;
}

function formatHlPrice(price: number, szDecimals: number): string {
  if (!Number.isFinite(price) || price <= 0) return '0';
  const maxDecimals = Math.max(0, 6 - szDecimals);
  const sigStr = Number(price.toPrecision(5)).toFixed(maxDecimals);
  return floatToWire(parseFloat(sigStr));
}

function formatHlSize(size: number, szDecimals: number): string {
  if (!Number.isFinite(size) || size <= 0) return '0';
  const factor = Math.pow(10, szDecimals);
  const floored = Math.floor(size * factor) / factor;
  return floatToWire(floored);
}

function calculateRsi14(candles: Candle[]): number {
  if (candles.length < 15) return 50;
  const changes: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    changes.push(candles[i].close - candles[i - 1].close);
  }
  let avgGain = changes.slice(0, 14).reduce((a, b) => a + (b > 0 ? b : 0), 0) / 14;
  let avgLoss = changes.slice(0, 14).reduce((a, b) => a + (b < 0 ? Math.abs(b) : 0), 0) / 14;
  for (let i = 14; i < changes.length; i++) {
    const c = changes[i];
    avgGain = (avgGain * 13 + (c > 0 ? c : 0)) / 14;
    avgLoss = (avgLoss * 13 + (c < 0 ? Math.abs(c) : 0)) / 14;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return Number((100 - 100 / (1 + rs)).toFixed(2));
}

function hashL1Action(action: Record<string, any>, nonce: number): `0x${string}` {
  const packed = encode(action);
  const nonceBuf = new ArrayBuffer(8);
  new DataView(nonceBuf).setBigUint64(0, BigInt(nonce), false);
  const nonceBytes = new Uint8Array(nonceBuf);
  const vaultBytes = new Uint8Array([0x00]);
  return keccak256(concatBytes([packed, nonceBytes, vaultBytes]));
}

async function signL1Action(
  agentPrivateKey: `0x${string}`,
  action: Record<string, any>,
  nonce: number
): Promise<{ r: `0x${string}`; s: `0x${string}`; v: number }> {
  const account = privateKeyToAccount(agentPrivateKey);
  const connectionId = hashL1Action(action, nonce);
  const rawSig = await account.signTypedData({
    domain: {
      name: 'Exchange',
      version: '1',
      chainId: 1337,
      verifyingContract: '0x0000000000000000000000000000000000000000',
    },
    types: {
      Agent: [
        { name: 'source', type: 'string' },
        { name: 'connectionId', type: 'bytes32' },
      ],
    },
    primaryType: 'Agent',
    message: {
      source: 'a',
      connectionId,
    },
  });
  const parsed = parseSignature(rawSig);
  return {
    r: parsed.r,
    s: parsed.s,
    v: Number(parsed.v ?? 27),
  };
}

class CloudSweepEngine {
  private ws: WebSocket | null = null;
  private wsIndex = 0;
  private wsConnected = false;
  private wsEndpointActive = HL_WS_ENDPOINTS[0] || 'wss://api.hyperliquid.xyz/ws';
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private evalTimer: ReturnType<typeof setInterval> | null = null;
  private ctxRefreshTimer: ReturnType<typeof setInterval> | null = null;
  private pendingPostRequests = new Map<
    number,
    { resolve: (data: any) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private nextPostId = 1;

  // Market State populated via persistent WebSocket
  private mids: Record<string, number> = {};
  private lastWsUpdateAt = 0;
  private books = new Map<string, BookSnapshot>();
  private candles15m = new Map<string, Array<Candle & { time: number }>>();
  private btcCandles1h: Array<Candle & { time: number }> = [];
  private universeMeta = new Map<string, { index: number; szDecimals: number; maxLeverage: number }>();
  private assetCtxs: Record<string, { prevDayPx: number; funding: number; openInterest: number; dayNtlVlm: number }> = {};

  // Active BTC Leader Signal Registry with strict 5-10s TTL tracking
  private activeLeaderSignals = new Map<string, { sweepKey: string; issuedAt: number }>();
  private latestTriggers = new Map<string, BtcLeaderSweepTrigger>();
  private volatilityByCoin = new Map<string, VolatilityRegimeResult>();
  private lastBroadcastAt = 0;

  // Anti-duplicity cloid registry & cooldown
  private inFlightCloids = new Set<string>();
  private recentCloids = new Map<string, number>();
  private lastCloudOrderAt = 0;
  private executionLogs: CloudExecutionEvent[] = [];

  // Volatile RAM Armed Session (no key persistence to disk!)
  private armedSession: CloudArmedSession = {
    armed: false,
    userAddress: null,
    agentAddress: null,
    agentPrivateKey: null,
    ttlMs: ARES_RISK_CONFIG.signalTtlDefaultMs,
    makerPostOnly: true,
    targetCoins: [...ARES_RISK_CONFIG.highBetaCoins],
    armedAt: null,
  };

  // Connected Browser Subscribers (SSE + Local WS)
  private sseClients = new Set<ExpressResponse>();
  private localWss: WebSocketServer | null = null;
  private localWsClients = new Set<WebSocket>();

  public start(): void {
    this.seedInitialMarketData().catch((err) =>
      console.warn('[CLOUD ENGINE] Initial seed notice:', err?.message)
    );
    this.connectHyperliquidWs();

    // Evaluate BTC-Leader -> High-Beta triggers & TTL countdowns every 1s
    this.evalTimer = setInterval(() => {
      this.evaluateAllSignals().catch(() => {});
    }, 1000);

    // Slow 45s meta & assetCtxs background refresh (no 1.2s REST polling)
    this.ctxRefreshTimer = setInterval(() => {
      this.refreshMetaAndCtxs().catch(() => {});
    }, 45_000);
  }

  public attachWebSocketServer(httpServer: HttpServer): void {
    if (this.localWss) return;
    this.localWss = new WebSocketServer({ server: httpServer, path: '/ws/ares-cloud' });
    this.localWss.on('connection', (client) => {
      this.localWsClients.add(client);
      try {
        client.send(JSON.stringify({ type: 'cloud_snapshot', data: this.getPublicSnapshot() }));
      } catch {
        // ignore send failure
      }
      client.on('close', () => {
        this.localWsClients.delete(client);
      });
      client.on('error', () => {
        this.localWsClients.delete(client);
      });
    });
  }

  public subscribeSse(res: ExpressResponse): void {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    this.sseClients.add(res);
    try {
      res.write(`event: snapshot\ndata: ${JSON.stringify(this.getPublicSnapshot())}\n\n`);
    } catch {
      this.sseClients.delete(res);
    }
    res.on('close', () => {
      this.sseClients.delete(res);
    });
  }

  public armCloudEngine(params: {
    userAddress: string;
    agentPrivateKey: string;
    ttlMs?: number;
    makerPostOnly?: boolean;
    targetCoins?: string[];
  }) {
    const cleanAddr = params.userAddress.trim();
    const rawPk = params.agentPrivateKey.trim();
    const normalizedPk = (rawPk.startsWith('0x') ? rawPk : `0x${rawPk}`) as `0x${string}`;
    if (!/^0x[0-9a-fA-F]{40}$/.test(cleanAddr)) {
      throw new Error('Dirección wallet inválida (0x...).');
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(normalizedPk)) {
      throw new Error('Agent Private Key inválida para firma EIP-712.');
    }

    const account = privateKeyToAccount(normalizedPk);
    const allowedTargets = (params.targetCoins && params.targetCoins.length
      ? params.targetCoins
      : [...ARES_RISK_CONFIG.highBetaCoins]
    )
      .map((c) => c.replace('-PERP', '').toUpperCase())
      .filter((c) => (ARES_RISK_CONFIG.whitelist as readonly string[]).includes(c));

    this.armedSession = {
      armed: true,
      userAddress: cleanAddr,
      agentAddress: account.address,
      agentPrivateKey: normalizedPk,
      ttlMs: clampSignalTtlMs(params.ttlMs),
      makerPostOnly: params.makerPostOnly ?? true,
      targetCoins: allowedTargets.length ? allowedTargets : ['ZEC', 'SOL', 'HYPE'],
      armedAt: Date.now(),
    };

    this.broadcast('cloud_snapshot', this.getPublicSnapshot());
    return this.getArmedPublicState();
  }

  public disarmCloudEngine() {
    this.armedSession = {
      ...this.armedSession,
      armed: false,
      agentPrivateKey: null,
      armedAt: null,
    };
    this.broadcast('cloud_snapshot', this.getPublicSnapshot());
    return this.getArmedPublicState();
  }

  public getArmedPublicState() {
    return {
      armed: this.armedSession.armed,
      userAddress: this.armedSession.userAddress,
      agentAddress: this.armedSession.agentAddress,
      ttlMs: this.armedSession.ttlMs,
      makerPostOnly: this.armedSession.makerPostOnly,
      targetCoins: this.armedSession.targetCoins,
      armedAt: this.armedSession.armedAt,
    };
  }

  public getPublicSnapshot() {
    const btc1h = this.btcCandles1h;
    const btc15m = this.candles15m.get('BTC') || [];
    const btcPrice = this.mids['BTC'] || (btc15m.length ? btc15m[btc15m.length - 1].close : 0);

    const last1h = btc1h[btc1h.length - 1];
    const btc1hChangePct =
      last1h && last1h.open > 0
        ? Number((((btcPrice - last1h.open) / last1h.open) * 100).toFixed(2))
        : 0;

    const booksObj: Record<string, BookSnapshot> = {};
    for (const [coin, b] of this.books.entries()) {
      booksObj[coin] = b;
    }

    const triggersObj: Record<string, BtcLeaderSweepTrigger> = {};
    for (const [coin, t] of this.latestTriggers.entries()) {
      triggersObj[coin] = t;
    }

    const volObj: Record<string, VolatilityRegimeResult> = {};
    for (const [coin, v] of this.volatilityByCoin.entries()) {
      volObj[coin] = v;
    }

    const candlesSummary: Record<string, Array<Candle & { time: number }>> = {};
    for (const coin of ARES_RISK_CONFIG.whitelist) {
      candlesSummary[coin] = (this.candles15m.get(coin) || []).slice(-60);
    }

    return {
      timestamp: Date.now(),
      wsConnected: this.wsConnected,
      wsEndpoint: this.wsEndpointActive,
      lastWsUpdateAt: this.lastWsUpdateAt,
      dataStale: !this.wsConnected || Date.now() - this.lastWsUpdateAt > 20_000,
      mids: this.mids,
      btcPrice,
      btc1hChangePct,
      assetCtxs: this.assetCtxs,
      books: booksObj,
      btcCandles1h: btc1h.slice(-48),
      candles15m: candlesSummary,
      volatilityByCoin: volObj,
      triggersByCoin: triggersObj,
      armedState: this.getArmedPublicState(),
      executionLogs: this.executionLogs.slice(0, 20),
      transport: getTransportRedundancyTelemetry(),
    };
  }

  private async refreshMetaAndCtxs() {
    const payload = await postHyperliquidInfo({ type: 'metaAndAssetCtxs' });
    if (!Array.isArray(payload) || payload.length < 2) return;
    const universe: any[] = Array.isArray(payload[0]?.universe) ? payload[0].universe : [];
    const ctxs: any[] = Array.isArray(payload[1]) ? payload[1] : [];

    universe.forEach((u, idx) => {
      if (!u?.name) return;
      this.universeMeta.set(u.name, {
        index: idx,
        szDecimals: Number(u.szDecimals ?? 4),
        maxLeverage: Number(u.maxLeverage ?? 50),
      });
      const c = ctxs[idx];
      if (c) {
        const markPx = parseFloat(c.markPx || c.midPx || '0');
        if (Number.isFinite(markPx) && markPx > 0 && !this.mids[u.name]) {
          this.mids[u.name] = markPx;
        }
        this.assetCtxs[u.name] = {
          prevDayPx: parseFloat(c.prevDayPx || '0') || markPx,
          funding: parseFloat(c.funding || '0') || 0,
          openInterest: (parseFloat(c.openInterest || '0') || 0) * markPx,
          dayNtlVlm: parseFloat(c.dayNtlVlm || '0') || 0,
        };
      }
    });
  }

  private async seedInitialMarketData() {
    await this.refreshMetaAndCtxs();
    const now = Date.now();
    const reqs: Array<Promise<void>> = [];

    reqs.push(
      postHyperliquidInfo({
        type: 'candleSnapshot',
        req: { coin: 'BTC', interval: '1h', startTime: now - 1000 * 60 * 60 * 48 },
      }).then((raw) => {
        if (Array.isArray(raw)) {
          this.btcCandles1h = raw.map((c: any) => ({
            time: c.t,
            open: parseFloat(c.o),
            high: parseFloat(c.h),
            low: parseFloat(c.l),
            close: parseFloat(c.c),
            volume: parseFloat(c.v),
          }));
        }
      })
    );

    for (const coin of ARES_RISK_CONFIG.whitelist) {
      reqs.push(
        postHyperliquidInfo({
          type: 'candleSnapshot',
          req: { coin, interval: '15m', startTime: now - 1000 * 60 * 60 * 18 },
        }).then((raw) => {
          if (Array.isArray(raw)) {
            this.candles15m.set(
              coin,
              raw.map((c: any) => ({
                time: c.t,
                open: parseFloat(c.o),
                high: parseFloat(c.h),
                low: parseFloat(c.l),
                close: parseFloat(c.c),
                volume: parseFloat(c.v),
              }))
            );
          }
        })
      );
    }

    await Promise.allSettled(reqs);
    this.lastWsUpdateAt = Date.now();
  }

  private connectHyperliquidWs() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }

    const url = HL_WS_ENDPOINTS[this.wsIndex % HL_WS_ENDPOINTS.length] || 'wss://api.hyperliquid.xyz/ws';
    this.wsEndpointActive = url;
    const t0 = Date.now();

    try {
      const socket = new WebSocket(url);
      this.ws = socket;

      socket.on('open', () => {
        this.wsConnected = true;
        this.lastWsUpdateAt = Date.now();
        recordWsHealth(url, true, Date.now() - t0);

        registerWsPostSender((requestType, payload) => this.sendWsPost(requestType, payload));

        socket.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'allMids' } }));
        for (const coin of ARES_RISK_CONFIG.whitelist) {
          socket.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'l2Book', coin } }));
          socket.send(
            JSON.stringify({ method: 'subscribe', subscription: { type: 'candle', coin, interval: '15m' } })
          );
        }
        socket.send(
          JSON.stringify({ method: 'subscribe', subscription: { type: 'candle', coin: 'BTC', interval: '1h' } })
        );
        socket.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'trades', coin: 'BTC' } }));
        socket.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'trades', coin: 'ZEC' } }));

        // Keepalive ping every 20s per Hyperliquid WS spec
        this.pingTimer = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            try {
              socket.send(JSON.stringify({ method: 'ping' }));
            } catch {
              // ignore
            }
          }
        }, 20_000);
      });

      socket.on('message', (rawBuf) => {
        try {
          const msg = JSON.parse(rawBuf.toString('utf8'));
          this.handleWsMessage(msg);
        } catch {
          // ignore non-JSON frames
        }
      });

      socket.on('close', () => {
        this.wsConnected = false;
        registerWsPostSender(null);
        this.rejectPendingPosts('WebSocket desconectado');
        if (this.pingTimer) {
          clearInterval(this.pingTimer);
          this.pingTimer = null;
        }
        this.wsIndex = (this.wsIndex + 1) % Math.max(1, HL_WS_ENDPOINTS.length);
        this.reconnectTimer = setTimeout(() => this.connectHyperliquidWs(), 2000);
      });

      socket.on('error', (err) => {
        this.wsConnected = false;
        recordWsHealth(url, false, Date.now() - t0, err?.message);
      });
    } catch (err: any) {
      this.wsConnected = false;
      recordWsHealth(url, false, Date.now() - t0, err?.message);
      this.wsIndex = (this.wsIndex + 1) % Math.max(1, HL_WS_ENDPOINTS.length);
      this.reconnectTimer = setTimeout(() => this.connectHyperliquidWs(), 3000);
    }
  }

  private rejectPendingPosts(reason: string) {
    for (const [id, pending] of this.pendingPostRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.pendingPostRequests.delete(id);
    }
  }

  private sendWsPost(requestType: 'info' | 'action', payload: Record<string, any>): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('Hyperliquid WebSocket no conectado'));
        return;
      }
      const id = this.nextPostId++;
      const timer = setTimeout(() => {
        this.pendingPostRequests.delete(id);
        reject(new Error('Timeout en WebSocket post RPC'));
      }, 3800);

      this.pendingPostRequests.set(id, { resolve, reject, timer });

      const frame =
        requestType === 'info'
          ? { method: 'post', id, request: { type: 'info', payload } }
          : { method: 'post', id, request: { type: 'action', payload } };

      try {
        this.ws.send(JSON.stringify(frame));
      } catch (err: any) {
        clearTimeout(timer);
        this.pendingPostRequests.delete(id);
        reject(err);
      }
    });
  }

  private handleWsMessage(msg: any) {
    if (msg?.channel === 'post' && msg?.data?.id !== undefined) {
      const pending = this.pendingPostRequests.get(Number(msg.data.id));
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingPostRequests.delete(Number(msg.data.id));
        const body = msg.data?.response?.payload;
        pending.resolve(body);
      }
      return;
    }

    if (msg?.channel === 'allMids' && msg?.data?.mids) {
      const rawMids = msg.data.mids;
      for (const coin of ARES_RISK_CONFIG.whitelist) {
        const px = parseFloat(String(rawMids[coin] || '0'));
        if (Number.isFinite(px) && px > 0) {
          this.mids[coin] = px;
          const arr = this.candles15m.get(coin);
          if (arr && arr.length) {
            const last = arr[arr.length - 1];
            last.close = px;
            last.high = Math.max(last.high, px);
            last.low = Math.min(last.low, px);
          }
        }
      }
      if (this.mids['BTC'] && this.btcCandles1h.length) {
        const last1h = this.btcCandles1h[this.btcCandles1h.length - 1];
        last1h.close = this.mids['BTC'];
        last1h.high = Math.max(last1h.high, this.mids['BTC']);
        last1h.low = Math.min(last1h.low, this.mids['BTC']);
      }
      this.lastWsUpdateAt = Date.now();
      this.throttledBroadcast();
      return;
    }

    if (msg?.channel === 'l2Book' && msg?.data?.coin && Array.isArray(msg?.data?.levels)) {
      const coin = String(msg.data.coin).toUpperCase();
      const rawBids = msg.data.levels[0] || [];
      const rawAsks = msg.data.levels[1] || [];
      let totalBid = 0;
      const bids = rawBids.slice(0, 10).map((b: any) => {
        const amount = parseFloat(b.sz) || 0;
        totalBid += amount;
        return { price: parseFloat(b.px) || 0, amount, total: Number(totalBid.toFixed(2)) };
      });
      let totalAsk = 0;
      const asks = rawAsks.slice(0, 10).map((a: any) => {
        const amount = parseFloat(a.sz) || 0;
        totalAsk += amount;
        return { price: parseFloat(a.px) || 0, amount, total: Number(totalAsk.toFixed(2)) };
      });
      const bestBid = bids[0]?.price || 0;
      const bestAsk = asks[0]?.price || 0;
      const imbalance = Math.round(((totalBid - totalAsk) / (totalBid + totalAsk || 1)) * 100);
      this.books.set(coin, {
        bestBid,
        bestAsk,
        bids,
        asks: [...asks].reverse(),
        imbalance,
        updatedAt: Date.now(),
      });
      this.lastWsUpdateAt = Date.now();
      return;
    }

    if (msg?.channel === 'candle' && msg?.data) {
      const c = msg.data;
      const coin = String(c.s || '').toUpperCase();
      const interval = String(c.i || '');
      const parsed: Candle & { time: number } = {
        time: Number(c.t),
        open: parseFloat(c.o),
        high: parseFloat(c.h),
        low: parseFloat(c.l),
        close: parseFloat(c.c),
        volume: parseFloat(c.v),
      };
      if (!coin || !Number.isFinite(parsed.close)) return;

      if (coin === 'BTC' && interval === '1h') {
        this.upsertCandle(this.btcCandles1h, parsed, 80);
      } else if (interval === '15m') {
        const arr = this.candles15m.get(coin) || [];
        this.upsertCandle(arr, parsed, 80);
        this.candles15m.set(coin, arr);
      }
      this.lastWsUpdateAt = Date.now();
    }
  }

  private upsertCandle(arr: Array<Candle & { time: number }>, candle: Candle & { time: number }, maxLen: number) {
    if (!arr.length) {
      arr.push(candle);
      return;
    }
    const last = arr[arr.length - 1];
    if (last.time === candle.time) {
      arr[arr.length - 1] = candle;
    } else if (candle.time > last.time) {
      arr.push(candle);
      if (arr.length > maxLen) arr.shift();
    }
  }

  private throttledBroadcast() {
    const now = Date.now();
    if (now - this.lastBroadcastAt < 650) return;
    this.lastBroadcastAt = now;
    this.broadcast('cloud_snapshot', this.getPublicSnapshot());
  }

  private broadcast(eventName: string, payload: any) {
    const sseLine = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(sseLine);
      } catch {
        this.sseClients.delete(res);
      }
    }

    const wsFrame = JSON.stringify({ type: eventName, data: payload });
    for (const client of this.localWsClients) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(wsFrame);
        } catch {
          this.localWsClients.delete(client);
        }
      }
    }
  }

  private async evaluateAllSignals() {
    const now = Date.now();
    const btcCandles = this.candles15m.get('BTC') || [];
    const btcPrice = this.mids['BTC'] || (btcCandles.length ? btcCandles[btcCandles.length - 1].close : 0);
    if (!btcCandles.length || btcPrice <= 0) return;

    const btcVol = detectVolatilityRegime({
      candles: btcCandles,
      currentPrice: btcPrice,
      symbol: 'BTC-PERP',
    });
    this.volatilityByCoin.set('BTC', btcVol);

    const btcAtrPct = btcVol.atrPct / 100 || 0.01;

    for (const coin of ARES_RISK_CONFIG.highBetaCoins) {
      const targetSymbol = `${coin}-PERP`;
      const targetCandles = this.candles15m.get(coin) || [];
      const targetPrice = this.mids[coin] || (targetCandles.length ? targetCandles[targetCandles.length - 1].close : 0);
      if (targetCandles.length < 15 || targetPrice <= 0) continue;

      const targetVol = detectVolatilityRegime({
        candles: targetCandles,
        currentPrice: targetPrice,
        symbol: targetSymbol,
      });
      this.volatilityByCoin.set(coin, targetVol);

      const targetRsi = calculateRsi14(targetCandles);

      // Stamp issuedAt ONLY when a new BTC sweep event begins so TTL (5-10s) counts down accurately
      const probe = evaluateBtcLeaderToHighBetaTrigger({
        btcCandles,
        btcPrice,
        btcAtrPct,
        targetSymbol,
        targetCandles,
        targetPrice,
        targetRsi15m: targetRsi,
        issuedAt: now,
        ttlMs: this.armedSession.ttlMs,
        now,
      });

      const candleTime = btcCandles[btcCandles.length - 1]?.time || 0;
      const sweepKey = `${probe.leaderSweepType}:${candleTime}`;
      let tracked = this.activeLeaderSignals.get(coin);

      if (probe.leaderSweepType !== 'NONE') {
        if (!tracked || tracked.sweepKey !== sweepKey) {
          tracked = { sweepKey, issuedAt: now };
          this.activeLeaderSignals.set(coin, tracked);
        }
      } else {
        this.activeLeaderSignals.delete(coin);
      }

      const issuedAt = tracked ? tracked.issuedAt : now;
      const evaluated = evaluateBtcLeaderToHighBetaTrigger({
        btcCandles,
        btcPrice,
        btcAtrPct,
        targetSymbol,
        targetCandles,
        targetPrice,
        targetRsi15m: targetRsi,
        issuedAt,
        ttlMs: this.armedSession.ttlMs,
        now,
      });

      this.latestTriggers.set(coin, evaluated);

      // If Cloud 24/7 Execution is ARMED and signal is fresh + authorized, execute native Post-Only + cloid!
      if (
        this.armedSession.armed &&
        this.armedSession.agentPrivateKey &&
        this.armedSession.userAddress &&
        this.armedSession.targetCoins.includes(coin) &&
        evaluated.authorized &&
        (evaluated.side === 'LONG' || evaluated.side === 'SHORT')
      ) {
        await this.tryCloudPostOnlyExecution(coin, evaluated);
      }
    }
  }

  private async tryCloudPostOnlyExecution(coin: string, trigger: BtcLeaderSweepTrigger) {
    const now = Date.now();
    if (now - this.lastCloudOrderAt < 25_000) return;
    if (now > trigger.expiresAt) return;
    if (!this.armedSession.agentPrivateKey || !this.armedSession.userAddress) return;
    if (trigger.side !== 'LONG' && trigger.side !== 'SHORT') return;

    const cloid = buildDeterministicCloid(`${trigger.signalId}:${coin}:${trigger.side}`);
    if (this.inFlightCloids.has(cloid) || this.recentCloids.has(cloid)) return;

    const targetSymbol = `${coin}-PERP`;
    const last1h = this.btcCandles1h[this.btcCandles1h.length - 1];
    const btcPrice = this.mids['BTC'] || 0;
    const btc1hPct = last1h && last1h.open > 0 ? ((btcPrice - last1h.open) / last1h.open) * 100 : 0;
    const dataStale = !this.wsConnected || now - this.lastWsUpdateAt > 20_000;

    const oracleGate = evaluateDirectionalOracle({
      btc1hChangePct: btc1hPct,
      dataStale,
      hasConfirmedSslSweep: trigger.leaderSweepType === 'SSL_LONG',
      hasConfirmedBslSweep: trigger.leaderSweepType === 'BSL_SHORT',
    });

    if (
      (trigger.side === 'LONG' && !oracleGate.allowLong) ||
      (trigger.side === 'SHORT' && !oracleGate.allowShort)
    ) {
      return;
    }

    this.inFlightCloids.add(cloid);
    this.lastCloudOrderAt = now;

    try {
      const chState = await postHyperliquidInfo({
        type: 'clearinghouseState',
        user: this.armedSession.userAddress,
      });
      const existingPos = (chState?.assetPositions || []).some(
        (p: any) =>
          String(p?.position?.coin || '').toUpperCase() === coin &&
          Math.abs(parseFloat(p?.position?.szi || '0')) > 0
      );
      if (existingPos) return;

      const equityUsd = parseFloat(chState?.withdrawable || chState?.marginSummary?.accountValue || '0') || 0;
      const price = this.mids[coin] || 0;
      if (equityUsd < 5 || price <= 0) return;

      const slDist = Math.min(price * 0.025, Math.max(price * 0.01, price * (trigger.volatilityRegime.atrPct / 100) * 0.8));
      const stopLossPrice = trigger.side === 'LONG' ? price - slDist : price + slDist;
      const persisted = loadPersistedMemory();

      const sizing = computePositionSizing({
        equityUsd,
        entryPrice: price,
        stopLossPrice,
        learnedTrades: persisted.learningProfile.closedTradesCount,
        calibratedKellyPct: persisted.learningProfile.kellyScaleFactor,
      });

      if (!sizing.allowed) return;

      // Double-check TTL window right before signing
      if (Date.now() > trigger.expiresAt) {
        this.recordCloudExecLog({
          id: `exp_${Date.now()}`,
          timestamp: Date.now(),
          symbol: targetSymbol,
          side: trigger.side,
          cloid,
          mode: 'POST_ONLY_MAKER',
          price,
          marginUsdc: sizing.marginUsd,
          leverage: sizing.leverage,
          routeUsed: 'TTL_GUARD',
          status: 'EXPIRED_TTL',
          message: `Señal descartada antes de firmar por expiración TTL (${(trigger.ttlMs / 1000).toFixed(0)}s).`,
        });
        return;
      }

      const meta = this.universeMeta.get(coin);
      if (!meta) return;

      const book = this.books.get(coin);
      const isBuy = trigger.side === 'LONG';
      const makerPriceRaw = isBuy
        ? book?.bestBid && book.bestBid > 0
          ? Math.min(book.bestBid, price)
          : price * 0.9996
        : book?.bestAsk && book.bestAsk > 0
        ? Math.max(book.bestAsk, price)
        : price * 1.0004;

      const limitPx = formatHlPrice(makerPriceRaw, meta.szDecimals);
      const sz = formatHlSize((sizing.marginUsd * sizing.leverage) / price, meta.szDecimals);
      if (parseFloat(sz) <= 0) return;

      const pk = this.armedSession.agentPrivateKey;
      const levNonce = Date.now();
      const levAction = {
        type: 'updateLeverage',
        asset: meta.index,
        isCross: false,
        leverage: sizing.leverage,
      };
      const levSig = await signL1Action(pk, levAction, levNonce);
      await postHyperliquidExchange({ action: levAction, nonce: levNonce, signature: levSig });

      const orderNonce = Date.now() + 2;
      const orderAction = {
        type: 'order',
        orders: [
          {
            a: meta.index,
            b: isBuy,
            p: limitPx,
            s: sz,
            r: false,
            t: { limit: { tif: 'Alo' } },
            c: cloid,
          },
        ],
        grouping: 'na',
      };
      const orderSig = await signL1Action(pk, orderAction, orderNonce);
      const execRes = await postHyperliquidExchange({
        action: orderAction,
        nonce: orderNonce,
        signature: orderSig,
      });

      this.recentCloids.set(cloid, Date.now());
      const st = execRes.data?.response?.data?.statuses?.[0];

      if (st?.error || execRes.statusCode >= 400) {
        this.recordCloudExecLog({
          id: `rej_${Date.now()}`,
          timestamp: Date.now(),
          symbol: targetSymbol,
          side: trigger.side,
          cloid,
          mode: 'POST_ONLY_MAKER',
          price: parseFloat(limitPx),
          marginUsdc: sizing.marginUsd,
          leverage: sizing.leverage,
          routeUsed: execRes.routeUsed,
          status: 'REJECTED',
          message: st?.error || JSON.stringify(execRes.data),
        });
        return;
      }

      const restingOid = st?.resting?.oid;
      const filledOid = st?.filled?.oid;
      const fillPx = st?.filled?.avgPx ? parseFloat(st.filled.avgPx) : parseFloat(limitPx);

      this.recordCloudExecLog({
        id: `cld_${Date.now()}`,
        timestamp: Date.now(),
        symbol: targetSymbol,
        side: trigger.side,
        cloid,
        mode: 'POST_ONLY_MAKER',
        price: fillPx,
        marginUsdc: sizing.marginUsd,
        leverage: sizing.leverage,
        routeUsed: execRes.routeUsed,
        status: filledOid ? 'FILLED' : 'RESTING_MAKER',
        message: `BTC Líder (${trigger.leaderSweepType}) -> ${targetSymbol} Post-Only Maker OID ${filledOid || restingOid || 'OK'} vía ${execRes.routeUsed}`,
      });

      // Persist open trade to tactical memory
      const mem = loadPersistedMemory();
      const takeProfit = Number(
        (trigger.side === 'LONG' ? fillPx + slDist * 2.5 : fillPx - slDist * 2.5).toFixed(2)
      );
      mem.tradeHistory = [
        {
          id: `cloud_${cloid.slice(2, 12)}`,
          timestamp: Date.now(),
          symbol: targetSymbol,
          side: trigger.side,
          entryPrice: fillPx,
          margin: sizing.marginUsd,
          leverage: sizing.leverage,
          takeProfit,
          stopLoss: Number(stopLossPrice.toFixed(2)),
          status: 'OPEN',
          strategyUsed: `Cloud 24/7 BTC Líder -> ${coin} (Post-Only Alo)`,
          reason: trigger.reason,
          protocol: 'HYPERLIQUID',
          txHash: `hl-oid-${filledOid || restingOid || cloid.slice(2, 10)}`,
          source: 'AUTONOMOUS_AI',
          sweepType: `BTC_LEADER_${trigger.leaderSweepType}`,
        },
        ...mem.tradeHistory.slice(0, 199),
      ];
      savePersistedMemory(mem);
    } catch (err: any) {
      this.recordCloudExecLog({
        id: `err_${Date.now()}`,
        timestamp: Date.now(),
        symbol: targetSymbol,
        side: trigger.side,
        cloid,
        mode: 'POST_ONLY_MAKER',
        price: this.mids[coin] || 0,
        marginUsdc: 0,
        leverage: ARES_RISK_CONFIG.maxLeverage,
        routeUsed: 'CLOUD_ERROR',
        status: 'REJECTED',
        message: err?.message || 'Error en ejecución cloud Post-Only',
      });
    } finally {
      this.inFlightCloids.delete(cloid);
    }
  }

  private recordCloudExecLog(ev: CloudExecutionEvent) {
    this.executionLogs = [ev, ...this.executionLogs.slice(0, 39)];
    this.broadcast('cloud_execution', ev);
  }
}

export const cloudSweepEngine = new CloudSweepEngine();
