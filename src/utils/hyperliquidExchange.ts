import { encode } from '@msgpack/msgpack';
import { keccak256, parseSignature, hexToBytes, concatBytes } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { OrderSide, MarginMode } from '../types/trading';
import { safeReadJson } from './safeFetch';
import { ARES_RISK_CONFIG, buildDeterministicCloid } from '../config/aresRiskConfig';

interface HlAssetMeta {
  index: number;
  name: string;
  szDecimals: number;
  maxLeverage: number;
}

let cachedMeta: Map<string, HlAssetMeta> | null = null;
let cachedMetaAt = 0;
const inFlightCloids = new Set<string>();
const recentSubmittedCloids = new Map<string, number>();

function registerCloidAntiDuplicity(cloid: string): void {
  const now = Date.now();
  for (const [key, ts] of recentSubmittedCloids.entries()) {
    if (now - ts > 45_000) recentSubmittedCloids.delete(key);
  }
  if (inFlightCloids.has(cloid) || recentSubmittedCloids.has(cloid)) {
    throw new Error(`ANTI-DUPLICIDAD (cloid ${cloid.slice(0, 12)}...): Orden duplicada bloqueada.`);
  }
  inFlightCloids.add(cloid);
}

function releaseCloidAntiDuplicity(cloid: string, submitted: boolean): void {
  inFlightCloids.delete(cloid);
  if (submitted) {
    recentSubmittedCloids.set(cloid, Date.now());
  }
}

export function floatToWire(x: number): string {
  const rounded = x.toFixed(8);
  let trimmed = rounded;
  if (trimmed.includes('.')) {
    trimmed = trimmed.replace(/\.?0+$/, '');
  }
  if (trimmed === '-0' || trimmed === '') return '0';
  return trimmed;
}

export function formatHyperliquidPrice(price: number, szDecimals: number): string {
  if (!Number.isFinite(price) || price <= 0) return '0';
  const maxDecimals = Math.max(0, 6 - szDecimals);
  const sigStr = Number(price.toPrecision(5)).toFixed(maxDecimals);
  return floatToWire(parseFloat(sigStr));
}

export function formatHyperliquidSize(size: number, szDecimals: number): string {
  if (!Number.isFinite(size) || size <= 0) return '0';
  const factor = Math.pow(10, szDecimals);
  const floored = Math.floor(size * factor) / factor;
  return floatToWire(floored);
}

export async function getHyperliquidUniverse(): Promise<Map<string, HlAssetMeta>> {
  if (cachedMeta && Date.now() - cachedMetaAt < 60_000) {
    return cachedMeta;
  }
  const res = await fetch('/api/protocols/hyperliquid/info', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'meta' }),
  });
  const data = await safeReadJson(res, 'Hyperliquid Meta');
  if (!res.ok) {
    throw new Error(data?.error || 'No se pudo obtener metadata real de mercados en Hyperliquid L1.');
  }
  const map = new Map<string, HlAssetMeta>();
  const universe = Array.isArray(data?.universe) ? data.universe : [];
  universe.forEach((item: any, idx: number) => {
    if (item?.name) {
      map.set(item.name, {
        index: idx,
        name: item.name,
        szDecimals: Number(item.szDecimals ?? 4),
        maxLeverage: Number(item.maxLeverage ?? 50),
      });
    }
  });
  cachedMeta = map;
  cachedMetaAt = Date.now();
  return map;
}

function hashL1Action(action: Record<string, any>, nonce: number, vaultAddress?: `0x${string}`): `0x${string}` {
  const packed = encode(action);
  const nonceBuf = new ArrayBuffer(8);
  new DataView(nonceBuf).setBigUint64(0, BigInt(nonce), false);
  const nonceBytes = new Uint8Array(nonceBuf);

  const vaultBytes = vaultAddress
    ? concatBytes([new Uint8Array([0x01]), hexToBytes(vaultAddress)])
    : new Uint8Array([0x00]);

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

export function createAgentKeypair(): { address: string; privateKey: `0x${string}` } {
  const pk = generatePrivateKey();
  const account = privateKeyToAccount(pk);
  return {
    address: account.address,
    privateKey: pk,
  };
}

export function deriveAgentAddressFromKey(privateKey: string): string {
  const normalized = (privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`) as `0x${string}`;
  const account = privateKeyToAccount(normalized);
  return account.address;
}

export const HyperliquidExchangeService = {
  /**
   * Real MetaMask EIP-712 ApproveAgent authorization on Hyperliquid L1 (signed on Arbitrum chainId 42161)
   */
  async approveAgentWithMetaMask(params: {
    userAddress: string;
    agentAddress: string;
    agentName?: string;
    provider: any;
  }): Promise<{ ok: boolean; message: string; raw?: any }> {
    const { userAddress, agentAddress, agentName = 'ARES-X', provider } = params;
    if (!provider) {
      return {
        ok: false,
        message:
          'MetaMask no está disponible en esta pestaña. Abre la app en pestaña directa con MetaMask o importa tu API Key de app.hyperliquid.xyz/API.',
      };
    }

    const currentChainHex = await provider.request({ method: 'eth_chainId' });
    if (parseInt(currentChainHex, 16) !== 42161) {
      await provider.request({
        method: 'wallet_switchEthereumChain',
        params: [{ chainId: '0xa4b1' }],
      });
    }

    const nonce = Date.now();
    const typedData = {
      domain: {
        name: 'HyperliquidSignTransaction',
        version: '1',
        chainId: 42161,
        verifyingContract: '0x0000000000000000000000000000000000000000',
      },
      types: {
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' },
        ],
        'HyperliquidTransaction:ApproveAgent': [
          { name: 'hyperliquidChain', type: 'string' },
          { name: 'agentAddress', type: 'address' },
          { name: 'agentName', type: 'string' },
          { name: 'nonce', type: 'uint64' },
        ],
      },
      primaryType: 'HyperliquidTransaction:ApproveAgent',
      message: {
        hyperliquidChain: 'Mainnet',
        agentAddress: agentAddress.toLowerCase(),
        agentName,
        nonce,
      },
    };

    const sigHex: `0x${string}` = await provider.request({
      method: 'eth_signTypedData_v4',
      params: [userAddress, JSON.stringify(typedData)],
    });

    const parsedSig = parseSignature(sigHex);
    const action = {
      type: 'approveAgent',
      hyperliquidChain: 'Mainnet',
      signatureChainId: '0xa4b1',
      agentAddress: agentAddress.toLowerCase(),
      agentName,
      nonce,
    };

    const res = await fetch('/api/protocols/hyperliquid/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action,
        nonce,
        signature: {
          r: parsedSig.r,
          s: parsedSig.s,
          v: Number(parsedSig.v ?? 27),
        },
      }),
    });

    const data = await safeReadJson(res, 'Hyperliquid ApproveAgent');
    if (!res.ok || data?.status === 'err') {
      return {
        ok: false,
        message: typeof data?.response === 'string' ? data.response : data?.error || JSON.stringify(data),
        raw: data,
      };
    }

    return {
      ok: true,
      message: `Agent Wallet ${agentAddress.slice(0, 10)}... aprobada on-chain en Hyperliquid L1.`,
      raw: data,
    };
  },

  /**
   * Cancel an open resting/trigger order directly on Hyperliquid L1
   */
  async cancelOrder(params: {
    coin: string;
    oid: number;
    agentPrivateKey: string;
  }): Promise<{ ok: boolean; message: string }> {
    const pk = (params.agentPrivateKey.startsWith('0x')
      ? params.agentPrivateKey
      : `0x${params.agentPrivateKey}`) as `0x${string}`;
    const coin = params.coin.replace('-PERP', '').toUpperCase();
    const universe = await getHyperliquidUniverse();
    const meta = universe.get(coin);
    if (!meta) {
      throw new Error(`Activo ${coin} no encontrado en Hyperliquid.`);
    }

    const nonce = Date.now();
    const cancelAction = {
      type: 'cancel',
      cancels: [{ a: meta.index, o: params.oid }],
    };
    const signature = await signL1Action(pk, cancelAction, nonce);
    const res = await fetch('/api/protocols/hyperliquid/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: cancelAction, nonce, signature }),
    });
    const data = await safeReadJson(res, 'Hyperliquid Cancel');
    if (!res.ok || data?.status === 'err') {
      throw new Error(typeof data?.response === 'string' ? data.response : JSON.stringify(data));
    }
    return {
      ok: true,
      message: `Orden OID ${params.oid} (${coin}) cancelada on-chain en Hyperliquid L1.`,
    };
  },

  /**
   * Place or update a real on-chain reduceOnly Stop-Loss trigger order (used for Auto Break-Even & Trailing Shield)
   */
  async placeStopLossTrigger(params: {
    coin: string;
    positionSide: OrderSide;
    coinSize: number;
    stopPrice: number;
    agentPrivateKey: string;
    cancelOrderOids?: number[];
  }): Promise<{ ok: boolean; oid?: number; stopPrice: number; message: string }> {
    const pk = (params.agentPrivateKey.startsWith('0x')
      ? params.agentPrivateKey
      : `0x${params.agentPrivateKey}`) as `0x${string}`;
    const coin = params.coin.replace('-PERP', '').toUpperCase();
    const universe = await getHyperliquidUniverse();
    const meta = universe.get(coin);
    if (!meta) {
      throw new Error(`Activo ${coin} no encontrado en Hyperliquid.`);
    }

    // Cancel stale SL trigger orders if provided so only the tighter Break-Even shield stays active
    if (params.cancelOrderOids && params.cancelOrderOids.length > 0) {
      try {
        const cancelNonce = Date.now();
        const cancelAction = {
          type: 'cancel',
          cancels: params.cancelOrderOids.map((oid) => ({ a: meta.index, o: oid })),
        };
        const cancelSig = await signL1Action(pk, cancelAction, cancelNonce);
        await fetch('/api/protocols/hyperliquid/exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: cancelAction, nonce: cancelNonce, signature: cancelSig }),
        });
      } catch {
        // Non-fatal if prior order was already filled/canceled
      }
    }

    const exitBuy = params.positionSide === 'SHORT';
    const slWire = formatHyperliquidPrice(params.stopPrice, meta.szDecimals);
    const slExecPx = formatHyperliquidPrice(
      exitBuy ? params.stopPrice * 1.02 : params.stopPrice * 0.98,
      meta.szDecimals
    );
    const sizeWire = formatHyperliquidSize(Math.abs(params.coinSize), meta.szDecimals);
    if (parseFloat(sizeWire) <= 0 || parseFloat(slWire) <= 0) {
      throw new Error(`Parámetros inválidos para trigger Break-Even en ${coin}.`);
    }

    const nonce = Date.now() + 15;
    const slAction = {
      type: 'order',
      orders: [
        {
          a: meta.index,
          b: exitBuy,
          p: slExecPx,
          s: sizeWire,
          r: true,
          t: { trigger: { isMarket: true, triggerPx: slWire, tpsl: 'sl' } },
        },
      ],
      grouping: 'na',
    };
    const signature = await signL1Action(pk, slAction, nonce);
    const res = await fetch('/api/protocols/hyperliquid/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: slAction, nonce, signature }),
    });
    const data = await safeReadJson(res, 'Hyperliquid Break-Even Trigger');
    if (!res.ok || data?.status === 'err') {
      const errMsg = typeof data?.response === 'string' ? data.response : JSON.stringify(data);
      throw new Error(`Error activando Break-Even on-chain en ${coin}: ${errMsg}`);
    }
    const firstStatus = data?.response?.data?.statuses?.[0];
    if (firstStatus?.error) {
      throw new Error(`Hyperliquid SL Trigger: ${firstStatus.error}`);
    }
    const oid = firstStatus?.resting?.oid || firstStatus?.filled?.oid;
    return {
      ok: true,
      oid,
      stopPrice: parseFloat(slWire),
      message: `Seguro Break-Even on-chain (${coin}) activado en $${slWire}${oid ? ` (OID ${oid})` : ''}.`,
    };
  },

  /**
   * Real L1 Native Post-Only (Alo Maker) or Emergency IOC ReduceOnly Order
   * + Deterministic 128-bit cloid Anti-Duplicity + TTL Guard + On-Chain TP/SL Brackets
   */
  async placeOrder(params: {
    symbol: string;
    side: OrderSide;
    marginUsdc: number;
    leverage: number;
    marginMode: MarginMode;
    price: number;
    takeProfit?: number;
    stopLoss?: number;
    reduceOnly?: boolean;
    exactCoinSize?: number;
    postOnly?: boolean;
    cloid?: string;
    signalExpiresAt?: number;
    bestBid?: number;
    bestAsk?: number;
    agentPrivateKey: string;
  }): Promise<{
    success: boolean;
    txHash: string;
    protocolResponse: string;
    filledAvgPx?: number;
    filledTotalSz?: number;
    oid?: number;
    cloid?: string;
    executionMode?: 'POST_ONLY_MAKER' | 'IOC_REDUCE_ONLY' | 'IOC';
    raw?: any;
  }> {
    const {
      symbol,
      side,
      marginUsdc,
      leverage,
      marginMode,
      price,
      takeProfit,
      stopLoss,
      reduceOnly = false,
      exactCoinSize,
      postOnly = !reduceOnly && ARES_RISK_CONFIG.makerPostOnly,
      cloid: providedCloid,
      signalExpiresAt,
      bestBid,
      bestAsk,
      agentPrivateKey,
    } = params;

    if (signalExpiresAt && Date.now() > signalExpiresAt) {
      throw new Error('EXPIRED_TTL: Señal descartada por caducidad fuera de la ventana TTL (5-10s).');
    }

    const pk = (agentPrivateKey.startsWith('0x')
      ? agentPrivateKey
      : `0x${agentPrivateKey}`) as `0x${string}`;

    const coin = symbol.replace('-PERP', '').toUpperCase();
    const bucket = Math.floor(Date.now() / 5000);
    const cloid = (
      providedCloid && /^0x[0-9a-fA-F]{32}$/.test(providedCloid)
        ? providedCloid.toLowerCase()
        : buildDeterministicCloid(`${coin}:${side}:${reduceOnly ? 'RO' : 'ENT'}:${bucket}`)
    ) as `0x${string}`;

    registerCloidAntiDuplicity(cloid);

    let submitted = false;
    try {
      const universe = await getHyperliquidUniverse();
      const meta = universe.get(coin);
      if (!meta) {
        throw new Error(`Activo ${coin} no encontrado en el universo Hyperliquid L1.`);
      }

      const safeLeverage = Math.max(1, Math.min(meta.maxLeverage, Math.round(leverage)));

      if (!reduceOnly) {
        const levNonce = Date.now();
        const levAction = {
          type: 'updateLeverage',
          asset: meta.index,
          isCross: marginMode === 'CROSS',
          leverage: safeLeverage,
        };
        const levSig = await signL1Action(pk, levAction, levNonce);
        await fetch('/api/protocols/hyperliquid/exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: levAction, nonce: levNonce, signature: levSig }),
        });
      }

      const isBuy = side === 'LONG';
      let targetLimitRaw = price;

      if (postOnly && !reduceOnly) {
        // Fetch live L2 top-of-book if not provided so Post-Only (Alo) rests cleanly as Maker
        let liveBid = bestBid || 0;
        let liveAsk = bestAsk || 0;
        if (liveBid <= 0 || liveAsk <= 0) {
          try {
            const bookRes = await fetch('/api/protocols/hyperliquid/info', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ type: 'l2Book', coin }),
            });
            if (bookRes.ok) {
              const book = await safeReadJson(bookRes, 'HL Maker L2');
              liveBid = parseFloat(book?.levels?.[0]?.[0]?.px || '0') || 0;
              liveAsk = parseFloat(book?.levels?.[1]?.[0]?.px || '0') || 0;
            }
          } catch {
            // Fallback to mid offset below
          }
        }
        targetLimitRaw = isBuy
          ? liveBid > 0
            ? Math.min(liveBid, price)
            : price * 0.9996
          : liveAsk > 0
          ? Math.max(liveAsk, price)
          : price * 1.0004;
      } else {
        targetLimitRaw = isBuy ? price * 1.015 : price * 0.985;
      }

      const limitPx = formatHyperliquidPrice(targetLimitRaw, meta.szDecimals);
      const rawSz =
        exactCoinSize !== undefined ? Math.abs(exactCoinSize) : (marginUsdc * safeLeverage) / price;
      const sz = formatHyperliquidSize(rawSz, meta.szDecimals);

      if (parseFloat(sz) <= 0) {
        throw new Error(
          `Tamaño calculado (${rawSz.toFixed(6)} ${coin}) inferior al mínimo permitido por Hyperliquid.`
        );
      }

      const tif = postOnly && !reduceOnly ? 'Alo' : 'Ioc';
      const nonce = Date.now() + 1;
      const orderAction = {
        type: 'order',
        orders: [
          {
            a: meta.index,
            b: isBuy,
            p: limitPx,
            s: sz,
            r: reduceOnly,
            t: { limit: { tif } },
            c: cloid,
          },
        ],
        grouping: 'na',
      };

      const signature = await signL1Action(pk, orderAction, nonce);
      const res = await fetch('/api/protocols/hyperliquid/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: orderAction, nonce, signature }),
      });

      const data = await safeReadJson(res, 'Hyperliquid Exchange Order');
      if (!res.ok || data?.status === 'err') {
        const errMsg =
          typeof data?.response === 'string' ? data.response : data?.error || JSON.stringify(data);
        throw new Error(`Hyperliquid L1 rechazó la orden: ${errMsg}`);
      }

      const firstStatus = data?.response?.data?.statuses?.[0];
      if (firstStatus?.error) {
        throw new Error(`Hyperliquid L1 (${tif}): ${firstStatus.error}`);
      }

      submitted = true;

      const filled = firstStatus?.filled;
      const resting = firstStatus?.resting;
      const oid = filled?.oid || resting?.oid;
      const avgPx = filled?.avgPx ? parseFloat(filled.avgPx) : parseFloat(limitPx);
      const totalSz = filled?.totalSz ? parseFloat(filled.totalSz) : parseFloat(sz);

      // Attach on-chain TP/SL triggers on fills (or immediately for protective brackets)
      let tpslBadge = '';
      if (!reduceOnly && (filled || resting) && (takeProfit || stopLoss)) {
        try {
          const triggerOrders: any[] = [];
          const exitBuy = !isBuy;
          const sizeWire = formatHyperliquidSize(totalSz, meta.szDecimals);

          if (takeProfit && Number.isFinite(takeProfit) && takeProfit > 0) {
            const tpWire = formatHyperliquidPrice(takeProfit, meta.szDecimals);
            const tpExecPx = formatHyperliquidPrice(
              exitBuy ? takeProfit * 1.015 : takeProfit * 0.985,
              meta.szDecimals
            );
            triggerOrders.push({
              a: meta.index,
              b: exitBuy,
              p: tpExecPx,
              s: sizeWire,
              r: true,
              t: { trigger: { isMarket: true, triggerPx: tpWire, tpsl: 'tp' } },
            });
          }

          if (stopLoss && Number.isFinite(stopLoss) && stopLoss > 0) {
            const slWire = formatHyperliquidPrice(stopLoss, meta.szDecimals);
            const slExecPx = formatHyperliquidPrice(
              exitBuy ? stopLoss * 1.02 : stopLoss * 0.98,
              meta.szDecimals
            );
            triggerOrders.push({
              a: meta.index,
              b: exitBuy,
              p: slExecPx,
              s: sizeWire,
              r: true,
              t: { trigger: { isMarket: true, triggerPx: slWire, tpsl: 'sl' } },
            });
          }

          if (triggerOrders.length > 0 && filled) {
            const tpslNonce = Date.now() + 25;
            const tpslAction = {
              type: 'order',
              orders: triggerOrders,
              grouping: 'normalTpsl',
            };
            const tpslSig = await signL1Action(pk, tpslAction, tpslNonce);
            const tpslRes = await fetch('/api/protocols/hyperliquid/exchange', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: tpslAction, nonce: tpslNonce, signature: tpslSig }),
            });
            if (tpslRes.ok) {
              tpslBadge = ' + TP/SL On-Chain Activo';
            }
          }
        } catch {
          // Non-fatal if trigger sub-order couldn't be attached
        }
      }

      const executionMode =
        postOnly && !reduceOnly ? 'POST_ONLY_MAKER' : reduceOnly ? 'IOC_REDUCE_ONLY' : 'IOC';

      return {
        success: true,
        txHash: oid ? `hl-oid-${oid}` : `hl-${cloid.slice(2, 12)}`,
        oid,
        cloid,
        executionMode,
        filledAvgPx: avgPx,
        filledTotalSz: totalSz,
        protocolResponse: resting
          ? `[Hyperliquid L1 POST-ONLY MAKER] ${coin} ${isBuy ? 'BUY' : 'SELL'} ${totalSz} @ $${limitPx} (OID ${oid} · cloid ${cloid.slice(0, 10)}...)`
          : filled
          ? `[Hyperliquid L1 FILL ${tif}] ${coin} ${isBuy ? 'BUY' : 'SELL'} ${totalSz} @ $${avgPx} (OID ${oid} · cloid ${cloid.slice(0, 10)}...)${tpslBadge}`
          : `[Hyperliquid L1 ORDER ${tif}] ${coin} enviada (OID ${oid || nonce} · cloid ${cloid.slice(0, 10)}...)`,
        raw: data,
      };
    } finally {
      releaseCloidAntiDuplicity(cloid, submitted);
    }
  },
};
