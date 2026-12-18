"use client";

import { create } from "zustand";
import type { RepeatLine } from "@/lib/repeat-bill";

/**
 * "আগের মতো দিন" (repeat a bill, plan §8.7): the customer or sale screen asks for it and opens the
 * counter, which takes the request once its cart has loaded from the device (so it never races the
 * cart's own load) and adds the lines at today's prices. Kept in memory only: a reload forgets it.
 */
export interface RepeatRequest {
  /** The sale repeated (for the message). */
  saleId: string;
  invoiceNo: string;
  customerId: string | null;
  customerName: string;
  lines: RepeatLine[];
  /** Lines that could not be added (deleted, hidden, replaced products), by name. */
  skipped: string[];
}

interface RepeatState {
  request: RepeatRequest | null;
  ask: (request: RepeatRequest) => void;
  /** The request, once (it is cleared). */
  take: () => RepeatRequest | null;
}

export const useRepeatBill = create<RepeatState>((set, get) => ({
  request: null,
  ask: (request) => set({ request }),
  take: () => {
    const { request } = get();
    if (request) set({ request: null });
    return request;
  },
}));
