import { DEFAULT_TIME_ZONE } from "./constants";

/** The time zones a shop can pick: the clock its receipts, reports and "today" follow. */
export const TIME_ZONES = [
  { id: "Asia/Dhaka", nameEn: "Bangladesh (Dhaka)", nameBn: "বাংলাদেশ (ঢাকা)" },
  { id: "Asia/Kolkata", nameEn: "India (Kolkata)", nameBn: "ভারত (কলকাতা)" },
  { id: "Europe/Rome", nameEn: "Italy (Rome)", nameBn: "ইতালি (রোম)" },
] as const;

/** The shop's time zone is one synced shop setting. */
export const TIME_ZONE_SETTING_KEY = "store.timeZone";

export const isTimeZone = (value: unknown): value is string =>
  TIME_ZONES.some((z) => z.id === value);

/** A saved value as a time zone; anything unknown or missing is the default (Dhaka). */
export const timeZoneOf = (value: unknown): string =>
  isTimeZone(value) ? value : DEFAULT_TIME_ZONE;
