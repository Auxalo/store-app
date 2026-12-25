"use client";

import { create } from "zustand";
import type { CartExchange } from "./cart";

/**
 * An exchange (plan §8.7) started on a sale's page: the counter takes it once its cart has loaded
 * from the device (like a repeated bill, src/stores/repeat-bill.ts), and from then on it is part of
 * the cart. Kept in memory only.
 */
export interface ExchangeRequest {
  exchange: CartExchange;
  customerId: string | null;
  customerName: string;
}

interface ExchangeState {
  request: ExchangeRequest | null;
  ask: (request: ExchangeRequest) => void;
  /** The request, once (it is cleared). */
  take: () => ExchangeRequest | null;
}

export const useExchangeRequest = create<ExchangeState>((set, get) => ({
  request: null,
  ask: (request) => set({ request }),
  take: () => {
    const { request } = get();
    if (request) set({ request: null });
    return request;
  },
}));
