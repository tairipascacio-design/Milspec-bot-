import { useState, useEffect, useRef, useCallback } from 'react';
import { CryptoAsset, CandleData, OrderBookEntry, TradeTapeItem } from '../types/trading';
import { BtcOracleEngine } from '../services/btcOracleEngine';
import { safeReadJson } from '../utils/safeFetch';
import { ARES_RISK_CONFIG } from '../config/aresRiskConfig';

export const INITIAL_ASSETS: CryptoAsset[] = [
  {
    symbol: 'BTC-PERP',
    name: 'Bitcoin Perpetual',
    basePrice: 0,
    currentPrice: 0,
    change24h: 0,
    high24h: 0,
    low24h: 0,
    volume24h: 0,
    fundingRate: 0,
    nextFundingIn: '1h Hyperliquid',
    openInterest: 0,
    maxLeverage: ARES_RISK_CONFIG.maxLeverage,
  },
  {
    symbol: 'ETH-PERP',
    name: 'Ethereum Perpetual',
    basePrice: 0,
    currentPrice: 0,
    change24h: 0,
    high24h: 0,
    low24h: 0,
    volume24h: 0,
    fundingRate: 0,
    nextFundingIn: '1h Hyperliquid',
    openInterest: 0,
    maxLeverage: ARES_RISK_CONFIG.maxLeverage,
  },
  {
    symbol: 'SOL-PERP',
    name: 'Solana Perpetual',
    basePrice: 0,
    currentPrice: 0,
    change24h: 0,
    high24h: 0,
    low24h: 0,
    volume24h: 0,
    fundingRate: 0,
    nextFundingIn: '1h Hyperliquid',
    openInterest: 0,
    maxLeverage: ARES_RISK_CONFIG.maxLeverage,
  },
  {
    symbol: 'HYPE-PERP',
    name: 'Hyperliquid Perpetual',
    basePrice: 0,
    currentPrice: 0,
    change24h: 0,
    high24h: 0,
    low24h: 0,
    volume24h: 0,
    fundingRate: 0,
    nextFundingIn: '1h Hyperliquid',
    openInterest: 0,
    maxLeverage: ARES_RISK_CONFIG.maxLeverage,
  },
];

function calculateIndicators(candles: CandleData[]): CandleData[] {
  if (!candles.length) return candles;
  const k = 2 / (20 + 1);
  let prevEma = candles[0]?.close || 0;

  return candles.map((c, idx) => {
    const ema20 = idx === 0 ? c.close : c.close * k + prevEma * (1 - k);
    prevEma = ema20;

    const windowSlice = candles.slice(Math.max(0, idx - 19), idx + 1);
    const mean = windowSlice.reduce((acc, curr) => acc + curr.close, 0) / windowSlice.length;
    const variance =
      windowSlice.reduce((acc, curr) => acc + Math.pow(curr.close - mean, 2), 0) /
      windowSlice.length;
    const stdDev = Math.sqrt(variance);

    return {
      ...c,
      ema20: Number(ema20.toFixed(2)),
      upperBand: Number((mean + stdDev * 2).toFixed(2)),
      lowerBand: Number((mean - stdDev * 2).toFixed(2)),
    };
  });
}

const TIMEFRAME_MS: Record<'1m' | '5m' | '15m' | '1h' | '4h', number> = {
  '1m': 1000 * 60 * 60 * 2,
  '5m': 1000 * 60 * 60 * 6,
  '15m': 1000 * 60 * 60 * 18,
  '1h': 1000 * 60 * 60 * 48,
  '4h': 1000 * 60 * 60 * 160,
};

export function useMarketStream(initialSymbol = 'BTC-PERP') {
  const [assets, setAssets] = useState<CryptoAsset[]>(INITIAL_ASSETS);
  const [selectedSymbol, setSelectedSymbol] = useState<string>(initialSymbol);
  const [timeframe, setTimeframe] = useState<'1m' | '5m' | '15m' | '1h' | '4h'>(
    ARES_RISK_CONFIG.timeframe
  );
  const [candles, setCandles] = useState<CandleData[]>([]);
  const [btcCandles1h, setBtcCandles1h] = useState<CandleData[]>([]);
  const [btcCandles15m, setBtcCandles15m] = useState<CandleData[]>([]);
  const [bids, setBids] = useState<OrderBookEntry[]>([]);
  const [asks, setAsks] = useState<OrderBookEntry[]>([]);
  const [trades, setTrades] = useState<TradeTapeItem[]>([]);
  const [rsi, setRsi] = useState<number>(50.0);
  const [cvdDelta, setCvdDelta] = useState<number>(0);
  const [orderbookImbalance, setOrderbookImbalance] = useState<number>(0);
  const [isLivePriceSynced, setIsLivePriceSynced] = useState<boolean>(false);
  const [lastFeedUpdateAt, setLastFeedUpdateAt] = useState<number>(Date.now());
  const [wsConnected, setWsConnected] = useState<boolean>(false);
  const [isDataStale, setIsDataStale] = useState<boolean>(true);

  const activeAsset = assets.find((a) => a.symbol === selectedSymbol) || assets[0];
  const activeAssetRef = useRef(activeAsset);
  activeAssetRef.current = activeAsset;
  const lastCandleFetchAtRef = useRef<number>(0);
  const lastOracleCandlesFetchAtRef = useRef<number>(0);
  const lastCtxFetchAtRef = useRef<number>(0);

  // Vigila DATA_STALE en vivo (si pasan > 20s sin actualización real del feed, bloquea entradas)
  useEffect(() => {
    const watchdog = setInterval(() => {
      const stale = !isLivePriceSynced || Date.now() - lastFeedUpdateAt > 20000;
      setIsDataStale(stale);
    }, 2000);
    return () => clearInterval(watchdog);
  }, [isLivePriceSynced, lastFeedUpdateAt]);

  // Apply real live mid prices from Hyperliquid L1 allMids
  const applyMidsMap = useCallback((mids: Record<string, string | number>) => {
    if (!mids || typeof mids !== 'object') return;
    const now = Date.now();
    setAssets((prev) =>
      prev.map((asset) => {
        const rawCoin = asset.symbol.replace('-PERP', '');
        const rawVal = mids[rawCoin];
        if (rawVal !== undefined) {
          const realPrice = parseFloat(String(rawVal));
          if (!Number.isFinite(realPrice) || realPrice <= 0) return asset;
          const prevDay = asset.basePrice > 0 ? asset.basePrice : realPrice;
          const change24h =
            prevDay > 0 ? Number((((realPrice - prevDay) / prevDay) * 100).toFixed(2)) : 0;
          return {
            ...asset,
            basePrice: prevDay,
            currentPrice: realPrice,
            change24h,
            high24h: asset.high24h > 0 ? Math.max(asset.high24h, realPrice) : realPrice,
            low24h: asset.low24h > 0 ? Math.min(asset.low24h, realPrice) : realPrice,
          };
        }
        return asset;
      })
    );

    const activeCoin = activeAssetRef.current.symbol.replace('-PERP', '');
    if (mids[activeCoin] !== undefined) {
      const livePx = parseFloat(String(mids[activeCoin]));
      if (Number.isFinite(livePx) && livePx > 0) {
        setCandles((prevCandles) => {
          if (!prevCandles.length) return prevCandles;
          const lastCandle = { ...prevCandles[prevCandles.length - 1] };
          lastCandle.close = livePx;
          lastCandle.high = Math.max(lastCandle.high, livePx);
          lastCandle.low = Math.min(lastCandle.low, livePx);
          const updated = calculateIndicators([...prevCandles.slice(0, -1), lastCandle]);
          setRsi(BtcOracleEngine.calculateRsi14(updated));
          return updated;
        });
      }
    }

    if (mids['BTC'] !== undefined) {
      const btcPx = parseFloat(String(mids['BTC']));
      if (Number.isFinite(btcPx) && btcPx > 0) {
        setBtcCandles1h((prev) => {
          if (!prev.length) return prev;
          const last = { ...prev[prev.length - 1] };
          last.close = btcPx;
          last.high = Math.max(last.high, btcPx);
          last.low = Math.min(last.low, btcPx);
          return [...prev.slice(0, -1), last];
        });
        setBtcCandles15m((prev) => {
          if (!prev.length) return prev;
          const last = { ...prev[prev.length - 1] };
          last.close = btcPx;
          last.high = Math.max(last.high, btcPx);
          last.low = Math.min(last.low, btcPx);
          return [...prev.slice(0, -1), last];
        });
      }
    }

    setIsLivePriceSynced(true);
    setIsDataStale(false);
    setLastFeedUpdateAt(now);
  }, []);

  // Apply real Hyperliquid L1 metaAndAssetCtxs (cap maxLeverage a ARES_RISK_CONFIG.maxLeverage = 5x)
  const applyMetaAndAssetCtxs = useCallback((payload: any) => {
    if (!Array.isArray(payload) || payload.length < 2) return;
    const universe: any[] = Array.isArray(payload[0]?.universe) ? payload[0].universe : [];
    const assetCtxs: any[] = Array.isArray(payload[1]) ? payload[1] : [];

    setAssets((prev) =>
      prev.map((asset) => {
        const coin = asset.symbol.replace('-PERP', '');
        const idx = universe.findIndex((u) => u?.name === coin);
        if (idx < 0 || !assetCtxs[idx]) return asset;
        const meta = universe[idx];
        const ctx = assetCtxs[idx];

        const markPx = parseFloat(ctx.markPx || ctx.midPx || '0');
        const prevDayPx = parseFloat(ctx.prevDayPx || '0');
        const oiCoins = parseFloat(ctx.openInterest || '0');
        const funding = parseFloat(ctx.funding || '0');
        const dayNtlVlm = parseFloat(ctx.dayNtlVlm || '0');

        const realPrice = Number.isFinite(markPx) && markPx > 0 ? markPx : asset.currentPrice;
        const basePrice = Number.isFinite(prevDayPx) && prevDayPx > 0 ? prevDayPx : realPrice;
        const change24h =
          basePrice > 0 ? Number((((realPrice - basePrice) / basePrice) * 100).toFixed(2)) : 0;
        const exchangeMaxLev = Number(meta?.maxLeverage || ARES_RISK_CONFIG.maxLeverage);

        return {
          ...asset,
          basePrice,
          currentPrice: realPrice,
          change24h,
          high24h: asset.high24h > 0 ? Math.max(asset.high24h, realPrice) : realPrice,
          low24h: asset.low24h > 0 ? Math.min(asset.low24h, realPrice) : realPrice,
          volume24h: Number.isFinite(dayNtlVlm) ? Math.round(dayNtlVlm) : asset.volume24h,
          fundingRate: Number.isFinite(funding) ? funding : asset.fundingRate,
          openInterest: Number.isFinite(oiCoins) ? Math.round(oiCoins * realPrice) : asset.openInterest,
          maxLeverage: Math.min(ARES_RISK_CONFIG.maxLeverage, exchangeMaxLev),
        };
      })
    );
  }, []);

  // Real Hyperliquid L2 Orderbook parser
  const parseHyperliquidBook = useCallback((bookData: any) => {
    if (!bookData || !bookData.levels || !Array.isArray(bookData.levels[0])) return;

    try {
      const hlBids = bookData.levels[0];
      const hlAsks = bookData.levels[1];

      let totalBid = 0;
      const parsedBids: OrderBookEntry[] = hlBids.slice(0, 10).map((b: any) => {
        const amount = parseFloat(b.sz) || 0;
        totalBid += amount;
        return {
          price: parseFloat(b.px),
          amount,
          total: Number(totalBid.toFixed(2)),
        };
      });

      let totalAsk = 0;
      const parsedAsks: OrderBookEntry[] = hlAsks.slice(0, 10).map((a: any) => {
        const amount = parseFloat(a.sz) || 0;
        totalAsk += amount;
        return {
          price: parseFloat(a.px),
          amount,
          total: Number(totalAsk.toFixed(2)),
        };
      });

      setBids(parsedBids);
      setAsks(parsedAsks.reverse());

      const imbalance = Math.round(((totalBid - totalAsk) / (totalBid + totalAsk || 1)) * 100);
      setOrderbookImbalance(imbalance);
      setLastFeedUpdateAt(Date.now());
      setIsDataStale(false);
    } catch (e) {
      console.warn('Error parsing Hyperliquid L2 book:', e);
    }
  }, []);

  useEffect(() => {
    lastCandleFetchAtRef.current = 0;
    setCandles([]);
    setTrades([]);
    setCvdDelta(0);
  }, [selectedSymbol, timeframe]);

  // Real-Time Hyperliquid WebSocket stream (sub-second allMids, l2Book & live trades)
  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let closedByCleanup = false;
    const coin = selectedSymbol.replace('-PERP', '');

    const connectWs = () => {
      if (closedByCleanup) return;
      try {
        ws = new WebSocket('wss://api.hyperliquid.xyz/ws');

        ws.onopen = () => {
          setWsConnected(true);
          ws?.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'allMids' } }));
          ws?.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'l2Book', coin } }));
          ws?.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'trades', coin } }));
        };

        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data);
            if (msg.channel === 'allMids' && msg.data?.mids) {
              applyMidsMap(msg.data.mids);
            } else if (msg.channel === 'l2Book' && msg.data) {
              parseHyperliquidBook(msg.data);
            } else if (msg.channel === 'trades' && Array.isArray(msg.data) && msg.data.length > 0) {
              let deltaSum = 0;
              const incoming: TradeTapeItem[] = msg.data.slice(0, 10).map((t: any) => {
                const px = parseFloat(t.px);
                const sz = parseFloat(t.sz);
                const side = t.side === 'B' ? 'LONG' : 'SHORT';
                deltaSum += side === 'LONG' ? sz : -sz;
                return {
                  id: String(t.tid || t.hash || `${t.time}-${px}-${sz}`),
                  time: new Date(t.time || Date.now()).toLocaleTimeString('es-ES', { hour12: false }),
                  price: px,
                  amount: Number(sz.toFixed(4)),
                  side,
                  isWhale: px * sz >= 25000,
                };
              });
              setTrades((prev) => [...incoming, ...prev].slice(0, 30));
              setCvdDelta((prev) => Number((prev + deltaSum).toFixed(2)));
              setLastFeedUpdateAt(Date.now());
              setIsDataStale(false);
            }
          } catch {
            // ignore non-JSON heartbeat frames
          }
        };

        ws.onclose = () => {
          setWsConnected(false);
          if (!closedByCleanup) {
            reconnectTimer = setTimeout(connectWs, 3000);
          }
        };

        ws.onerror = () => {
          setWsConnected(false);
        };
      } catch {
        setWsConnected(false);
      }
    };

    connectWs();

    return () => {
      closedByCleanup = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      try {
        ws?.close();
      } catch {
        // ignore close error
      }
    };
  }, [selectedSymbol, applyMidsMap, parseHyperliquidBook]);

  // Parallel High-Frequency Real REST Polling (1.2s mids/book, 4s active candles, 10s BTC 1H/15M Oracle candles)
  const fetchRealHyperliquidData = useCallback(async () => {
    try {
      const coin = selectedSymbol.replace('-PERP', '');
      const now = Date.now();
      const shouldFetchCandles = now - lastCandleFetchAtRef.current >= 4000;
      const shouldFetchOracleCandles = now - lastOracleCandlesFetchAtRef.current >= 10000;
      const shouldFetchCtx = now - lastCtxFetchAtRef.current >= 8000;

      const requests: Array<Promise<Response>> = [
        fetch('/api/protocols/hyperliquid/info', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'allMids' }),
        }),
        fetch('/api/protocols/hyperliquid/info', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'l2Book', coin }),
        }),
      ];

      let candlesReqIdx = -1;
      let ctxReqIdx = -1;
      let btc1hReqIdx = -1;
      let btc15mReqIdx = -1;

      if (shouldFetchCandles) {
        lastCandleFetchAtRef.current = now;
        const startTime = now - (TIMEFRAME_MS[timeframe] || TIMEFRAME_MS['15m']);
        candlesReqIdx = requests.length;
        requests.push(
          fetch('/api/protocols/hyperliquid/info', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              type: 'candleSnapshot',
              req: { coin, interval: timeframe, startTime },
            }),
          })
        );
      }

      if (shouldFetchOracleCandles) {
        lastOracleCandlesFetchAtRef.current = now;
        btc1hReqIdx = requests.length;
        requests.push(
          fetch('/api/protocols/hyperliquid/info', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              type: 'candleSnapshot',
              req: { coin: 'BTC', interval: '1h', startTime: now - TIMEFRAME_MS['1h'] },
            }),
          })
        );
        btc15mReqIdx = requests.length;
        requests.push(
          fetch('/api/protocols/hyperliquid/info', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              type: 'candleSnapshot',
              req: { coin: 'BTC', interval: '15m', startTime: now - TIMEFRAME_MS['15m'] },
            }),
          })
        );
      }

      if (shouldFetchCtx) {
        lastCtxFetchAtRef.current = now;
        ctxReqIdx = requests.length;
        requests.push(
          fetch('/api/protocols/hyperliquid/info', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
          })
        );
      }

      const responses = await Promise.all(requests);
      const midsRes = responses[0];
      const bookRes = responses[1];
      const candlesRes = candlesReqIdx >= 0 ? responses[candlesReqIdx] : undefined;
      const btc1hRes = btc1hReqIdx >= 0 ? responses[btc1hReqIdx] : undefined;
      const btc15mRes = btc15mReqIdx >= 0 ? responses[btc15mReqIdx] : undefined;
      const ctxRes = ctxReqIdx >= 0 ? responses[ctxReqIdx] : undefined;

      if (midsRes?.ok) {
        const mids = await safeReadJson(midsRes, 'HL allMids');
        applyMidsMap(mids);
      }

      if (bookRes?.ok) {
        const bookData = await safeReadJson(bookRes, 'HL l2Book');
        parseHyperliquidBook(bookData);
      }

      if (ctxRes?.ok) {
        const ctxData = await safeReadJson(ctxRes, 'HL metaAndAssetCtxs');
        applyMetaAndAssetCtxs(ctxData);
      }

      const parseRawCandles = (raw: any): CandleData[] =>
        Array.isArray(raw) && raw.length >= 2
          ? raw.map((c: any) => ({
              time: c.t,
              open: parseFloat(c.o),
              high: parseFloat(c.h),
              low: parseFloat(c.l),
              close: parseFloat(c.c),
              volume: parseFloat(c.v),
            }))
          : [];

      if (candlesRes?.ok) {
        const rawCandles = await safeReadJson(candlesRes, 'HL candleSnapshot');
        const parsedCandles = parseRawCandles(rawCandles);
        if (parsedCandles.length >= 2) {
          const high24h = Math.max(...parsedCandles.map((c) => c.high));
          const low24h = Math.min(...parsedCandles.map((c) => c.low));
          setAssets((prev) =>
            prev.map((a) => (a.symbol === selectedSymbol ? { ...a, high24h, low24h } : a))
          );
          const withInd = calculateIndicators(parsedCandles);
          setCandles(withInd);
          setRsi(BtcOracleEngine.calculateRsi14(withInd));
        }
      }

      if (btc1hRes?.ok) {
        const raw1h = await safeReadJson(btc1hRes, 'HL BTC 1h');
        const parsed1h = parseRawCandles(raw1h);
        if (parsed1h.length >= 2) {
          setBtcCandles1h(parsed1h);
        }
      }

      if (btc15mRes?.ok) {
        const raw15m = await safeReadJson(btc15mRes, 'HL BTC 15m');
        const parsed15m = parseRawCandles(raw15m);
        if (parsed15m.length >= 2) {
          setBtcCandles15m(parsed15m);
        }
      }
    } catch (err) {
      console.warn('Hyperliquid live polling error:', err);
    }
  }, [selectedSymbol, timeframe, applyMidsMap, parseHyperliquidBook, applyMetaAndAssetCtxs]);

  useEffect(() => {
    fetchRealHyperliquidData();
    const hlInterval = setInterval(fetchRealHyperliquidData, 1200);
    return () => clearInterval(hlInterval);
  }, [fetchRealHyperliquidData]);

  return {
    assets,
    activeAsset,
    selectedSymbol,
    setSelectedSymbol,
    timeframe,
    setTimeframe,
    candles,
    btcCandles1h,
    btcCandles15m,
    bids,
    asks,
    trades,
    rsi,
    cvdDelta,
    orderbookImbalance,
    isLivePriceSynced,
    isDataStale,
    lastFeedUpdateAt,
    wsConnected,
  };
}
