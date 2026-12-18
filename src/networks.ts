import { base, baseSepolia } from "viem/chains";
import type { Chain } from "viem";

export type NetworkName = "base" | "base-sepolia";

export interface Network { chain: Chain; caip2: `${string}:${string}`; rpcUrl: string; baseUrl: string }

export const NETWORKS: Record<NetworkName, Network> = {
  base: { chain: base, caip2: "eip155:8453", rpcUrl: "https://mainnet.base.org", baseUrl: "https://api.inference.boundless.network" },
  "base-sepolia": { chain: baseSepolia, caip2: "eip155:84532", rpcUrl: "https://sepolia.base.org", baseUrl: "https://api.staging.inference.boundless.network" },
};

export const TOPUP_MIN_USD = 5;
export const TOPUP_MAX_USD = 100;
