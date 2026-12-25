import { describe, expect, it } from "vitest";
import { COMMANDS } from "@/commands/definitions";
import bn from "@/i18n/messages/bn.json";
import en from "@/i18n/messages/en.json";
import { opKey } from "../op-key";

describe("the sync screen's names for what could not be sent", () => {
  it.each([
    ["bn", bn.sync.ops],
    ["en", en.sync.ops],
  ])("every command has one in %s", (_lang, ops) => {
    const missing = Object.keys(COMMANDS).filter(
      (type) => !(ops as Record<string, string>)[opKey(type)],
    );
    expect(missing).toEqual([]);
  });
});
