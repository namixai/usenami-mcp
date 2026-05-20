#!/usr/bin/env node
/**
 * Usenami MCP Server
 *
 * Gives AI agents (Claude Desktop, Cursor, MCP-aware clients) direct access
 * to Usenami's multi-venue perp funding rates, cross-venue spreads, oracle
 * family disclosure, and RWA perpetual coverage via x402 micropayments on
 * Base mainnet.
 *
 * Tier model:
 *   Free (no wallet needed):
 *     - usenami_venues_list   — supported venues catalog
 *     - usenami_venues_health — venue freshness snapshot
 *   Paid ($0.001 USDC per call via x402, requires X402_PRIVATE_KEY):
 *     - usenami_funding_current      — per-venue funding rates
 *     - usenami_perp_funding_spread  — cross-venue funding spread for a ticker
 *     - usenami_perp_oracle_families — oracle price-source family map
 *     - usenami_rwa_perp_coverage    — RWA perpetual coverage on HIP-3 DEXes
 *
 * Setup (Claude Desktop / claude_desktop_config.json):
 *   {
 *     "mcpServers": {
 *       "usenami": {
 *         "command": "npx",
 *         "args": ["-y", "@usenami/mcp-server"],
 *         "env": {
 *           "X402_PRIVATE_KEY": "0x..."
 *         }
 *       }
 *     }
 *   }
 *
 * The X402_PRIVATE_KEY must be an EVM private key of a wallet funded with
 * USDC on Base mainnet. The wallet pays $0.001 per call to the seller
 * (`0x1538726707212F4dB3EB67cEc0910422A310475c`) via the Coinbase CDP
 * Facilitator. No gas (ETH) needed — the facilitator covers it.
 *
 * Listing: https://agentic.market/services/api-usenami-io
 * API base: https://api.usenami.io
 * Source:   https://github.com/namixai/usenami-mcp
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const API_BASE = process.env.USENAMI_API_BASE || "https://api.usenami.io";
const PRIVATE_KEY = (process.env.X402_PRIVATE_KEY || "").trim();
const HAS_KEY = PRIVATE_KEY.startsWith("0x") && PRIVATE_KEY.length === 66;

const FETCH_TIMEOUT_MS = 30_000;

// ── Shared annotations ──
const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true as const,
  destructiveHint: false as const,
  idempotentHint: true as const,
  openWorldHint: true as const,
};

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function wrapResult(data: unknown): ToolResult {
  const json = JSON.stringify(data, null, 2);
  return {
    content: [{ type: "text" as const, text: json }],
    structuredContent: data as Record<string, unknown>,
  };
}

function wrapError(message: string): ToolResult {
  const payload = { error: true, message };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: true,
  };
}

// ── Free-tier fetch (no payment) ──
async function fetchFree(path: string): Promise<unknown> {
  const url = `${API_BASE}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Free endpoint failed: HTTP ${res.status} on ${path}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// ── Paid-tier fetch (x402-fetch payment flow) ──
// Lazy-imported so free tools work even without viem/x402-fetch loadable.
async function fetchPaid(path: string): Promise<unknown> {
  if (!HAS_KEY) {
    throw new Error(
      "X402_PRIVATE_KEY not set or malformed. " +
        "Add to your MCP config env: { \"X402_PRIVATE_KEY\": \"0x...\" }. " +
        "The wallet must hold USDC on Base mainnet (~$0.01 covers ~10 calls). " +
        "Listing: https://agentic.market/services/api-usenami-io",
    );
  }

  const { createWalletClient, http } = await import("viem");
  const { base } = await import("viem/chains");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { wrapFetchWithPayment } = await import("x402-fetch");

  const account = privateKeyToAccount(PRIVATE_KEY as `0x${string}`);
  const walletClient = createWalletClient({
    account,
    chain: base,
    transport: http(),
  });
  const payFetch = wrapFetchWithPayment(fetch, walletClient as never);

  const url = `${API_BASE}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await payFetch(url, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Paid endpoint failed: HTTP ${res.status} on ${path}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// ── Server factory ──
function createServer(): McpServer {
  const s = new McpServer({
    name: "usenami",
    version: "0.1.0",
    description:
      "Usenami — multi-venue perp funding & RWA spread API. 4 paid endpoints at $0.001 USDC each on Base mainnet (x402) plus 2 free liveness endpoints. Differentiated from CoinGecko/CMC by perp-first focus + RWA on Hyperliquid HIP-3 DEXes (stocks, metals, forex, commodities, pre-IPO synthetics).",
  });
  registerTools(s);
  return s;
}

function registerTools(server: McpServer): void {
  // ═════════════════════════════════════════════════════════════════════
  // FREE TOOLS (no wallet required)
  // ═════════════════════════════════════════════════════════════════════

  server.registerTool(
    "usenami_venues_list",
    {
      title: "List Supported Venues",
      description:
        "Returns the catalog of perpetual futures venues Usenami tracks. " +
        "Includes CEX (Binance, Bybit, OKX, etc.) and DEX (Hyperliquid, dYdX, " +
        "HIP-3 sub-venues for RWA, etc.). Free endpoint, no payment required.",
      inputSchema: {},
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async () => {
      try {
        const data = await fetchFree("/v1/venues/list");
        return wrapResult(data);
      } catch (err: unknown) {
        return wrapError(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "usenami_venues_health",
    {
      title: "Get Venue Health Snapshot",
      description:
        "Returns last-update timestamps and freshness status for each tracked venue. " +
        "Use this to verify that data is current before paying for a snapshot. " +
        "Free endpoint, no payment required.",
      inputSchema: {},
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async () => {
      try {
        const data = await fetchFree("/v1/venues/health");
        return wrapResult(data);
      } catch (err: unknown) {
        return wrapError(err instanceof Error ? err.message : String(err));
      }
    },
  );

  // ═════════════════════════════════════════════════════════════════════
  // PAID TOOLS ($0.001 USDC each via x402)
  // ═════════════════════════════════════════════════════════════════════

  server.registerTool(
    "usenami_funding_current",
    {
      title: "Current Funding Rates (per venue)",
      description:
        "Returns current funding rates per venue for a given perp symbol, or " +
        "all symbols if `symbol` is omitted. Covers 30+ CEX + DEX venues. " +
        "Cost: $0.001 USDC per call (x402 on Base mainnet).",
      inputSchema: {
        symbol: z
          .string()
          .optional()
          .describe(
            "Optional perp symbol filter (e.g. 'BTC-PERP', 'ETH-PERP'). " +
              "Omit for all symbols across all venues.",
          ),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ symbol }) => {
      try {
        const qs = symbol ? `?symbol=${encodeURIComponent(symbol)}` : "";
        const data = await fetchPaid(`/v1/funding/current${qs}`);
        return wrapResult(data);
      } catch (err: unknown) {
        return wrapError(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "usenami_perp_funding_spread",
    {
      title: "Cross-Venue Funding Spread for a Ticker",
      description:
        "Returns the cross-venue funding-rate spread snapshot for a base ticker. " +
        "Identifies the long-side (lowest rate) and short-side (highest rate) " +
        "venues and reports the spread in basis points — the directional " +
        "edge for a funding-rate arbitrage. Cost: $0.001 USDC per call.",
      inputSchema: {
        ticker: z
          .string()
          .min(1)
          .max(20)
          .regex(/^[a-zA-Z0-9]+$/, "Ticker must be alphanumeric")
          .describe("Base ticker (e.g. 'BTC', 'ETH'). Required."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ ticker }) => {
      try {
        const data = await fetchPaid(
          `/v1/perp/funding-spread?ticker=${encodeURIComponent(ticker)}`,
        );
        return wrapResult(data);
      } catch (err: unknown) {
        return wrapError(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "usenami_perp_oracle_families",
    {
      title: "Oracle Price-Source Family Map",
      description:
        "Returns the oracle family classification for 30+ perp venues — useful " +
        "for basis-risk awareness in cross-venue strategies. Venues sharing a " +
        "price source (e.g. 'cex_aggregated', 'pyth_stork') tend to move " +
        "together and offer no genuine arbitrage edge. Cost: $0.001 USDC.",
      inputSchema: {},
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async () => {
      try {
        const data = await fetchPaid("/v1/perp/oracle-families");
        return wrapResult(data);
      } catch (err: unknown) {
        return wrapError(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "usenami_rwa_perp_coverage",
    {
      title: "RWA Perpetual Coverage (HIP-3 DEXes)",
      description:
        "Returns real-world asset perpetual coverage on Hyperliquid HIP-3 DEXes " +
        "(6 sub-venues: cash, flx, km, vntl, xyz, hyna). Asset classes: stocks, " +
        "metals, forex, commodities, indices, pre-IPO synthetics. Optionally " +
        "filter by `asset_class`. Cost: $0.001 USDC per call.",
      inputSchema: {
        asset_class: z
          .enum([
            "metal",
            "stock",
            "forex",
            "commodity",
            "index",
            "pre_ipo",
          ])
          .optional()
          .describe(
            "Optional asset class filter. Case-insensitive. " +
              "Omit to return all classes.",
          ),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ asset_class }) => {
      try {
        const qs = asset_class
          ? `?asset_class=${encodeURIComponent(asset_class)}`
          : "";
        const data = await fetchPaid(`/v1/rwa/perp-coverage${qs}`);
        return wrapResult(data);
      } catch (err: unknown) {
        return wrapError(err instanceof Error ? err.message : String(err));
      }
    },
  );
}

// ── stdio entry point ──
async function main(): Promise<void> {
  const tier = HAS_KEY ? "PAID (X402_PRIVATE_KEY detected)" : "FREE-ONLY (no key)";
  process.stderr.write(
    `[usenami-mcp] starting in ${tier} mode — listing: https://agentic.market/services/api-usenami-io\n`,
  );
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err: unknown) => {
  process.stderr.write(
    `[usenami-mcp] fatal: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
