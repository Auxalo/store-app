"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useLiveQuery } from "dexie-react-hooks";
import {
  CircleAlert,
  ClipboardCheck,
  Plus,
  RefreshCw,
  Search,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useProfile } from "@/auth/use-auth";
import { refusalCode } from "@/components/returns/void-reason";
import { BackLink } from "@/components/shared/back-link";
import { EmptyState } from "@/components/shared/empty-state";
import { useRefusalText } from "@/components/shared/refusal-text";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { freshCountSheet } from "@/data/count-fresh";
import { useCommand } from "@/data/hooks";
import { useDataMode } from "@/data/mode-store";
import type {
  CountFilter,
  CountServerInfo,
  CountSheetProduct,
} from "@/data/stock-count";
import { useCountBlock, useCountServerInfo } from "@/data/use-stock-count";
import { getLocalDb } from "@/db/local/db";
import { useExpiryText, useShopToday } from "@/hooks/use-batches";
import { usePackQty, useUnits } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { batchIdentity, batchIdFor } from "@/lib/batches";
import { expiryState, NO_EXPIRY, parseExpiry } from "@/lib/expiry";
import { newId } from "@/lib/ids";
import { levelsOf } from "@/lib/packs";
import { normalizeSearch } from "@/lib/search";
import { cn } from "@/lib/utils";
import { syncNow } from "@/sync/manager";
import {
  COUNT_MAX_LINES,
  type CountDraft,
  countFromLevels,
  countProgress,
  type FoundBatch,
  freshened,
  keepOf,
  levelsFromCount,
  sheetSearch,
  waitingProducts,
  withTyped,
} from "../core/count-draft";
import { saveCount } from "../core/count-save";
import { keepCountDraft, readCountDraft } from "./count-draft-store";
import { useChoices } from "./medicine-filters";

/** How many products are drawn at a time (a whole pharmacy is thousands). */
const STEP = 40;
/** A line changed again this soon is still the same count being typed, not a second look. */
const TYPING_MS = 2 * 60_000;
/** A draft older than this has its sheet read again when it is opened. */
const REREAD_MS = 60_000;
/** After the records could not be read for a typed line: when to try again. */
const RETRY_MS = 10_000;

/**
 * The full batch-wise stock count (plan §9.5): choose a rack, a company or everything, count each
 * batch in boxes, strips and tablets, and save. Only the difference from the records is written, so
 * what other counters sell meanwhile keeps its effect; a line nobody counted is left as it is.
 */
export function CountScreen() {
  const t = useTranslations("pharmacy.count");
  const tn = useTranslations("nav");
  const [draft, setDraft] = useState<CountDraft | null | undefined>(undefined);
  const info = useCountServerInfo();

  useEffect(() => {
    let cancelled = false;
    readCountDraft()
      .catch(() => null)
      .then((kept) => !cancelled && setDraft((now) => now ?? kept));
    return () => {
      cancelled = true;
    };
  }, []);
  useSentCounts(draft?.id ?? null);
  // Kept as it is typed (a little later, not on every key).
  useEffect(() => {
    if (draft === undefined) return;
    const timer = setTimeout(
      () => void keepCountDraft(draft).catch(() => undefined),
      draft ? 400 : 0,
    );
    return () => clearTimeout(timer);
  }, [draft]);

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      <BackLink href="/inventory" label={tn("inventory")} />
      <div>
        <h2 className="text-xl font-semibold">{t("title")}</h2>
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
      </div>
      <StaleDevices devices={info?.devices ?? []} />
      {draft === undefined ? (
        <Skeleton className="h-40 w-full" />
      ) : draft ? (
        <CountSheetForm draft={draft} info={info} onDraft={setDraft} />
      ) : (
        <>
          <CountStart onStart={setDraft} />
          <LatestCounts counts={info?.counts} />
        </>
      )}
    </div>
  );
}

/**
 * Only the server lists counts, so after a save the latest ones are asked for again: at once in
 * online mode, and in offline mode when the count has left this device's outbox.
 */
function useSentCounts(draftId: string | null) {
  const client = useQueryClient();
  const before = useRef(draftId);
  const waiting = useRef(false);
  // (A new object at every change of the outbox, so the effect below looks again each time.)
  const outbox = useLiveQuery(async () => ({
    left: await getLocalDb()
      .outbox.where("status")
      .anyOf("pending", "syncing")
      .count(),
  }));
  useEffect(() => {
    // A draft that ended or changed its id was saved (or stopped, which costs one more question).
    if (before.current && before.current !== draftId) waiting.current = true;
    before.current = draftId;
    if (!waiting.current || !outbox) return;
    let gone = false;
    void getLocalDb()
      .outbox.where("status")
      .anyOf("pending", "syncing")
      .count()
      .then((left) => {
        if (gone || left > 0) return;
        waiting.current = false;
        return client.invalidateQueries({ queryKey: ["data", "count-info"] });
      })
      .catch(() => undefined);
    return () => {
      gone = true;
    };
  }, [draftId, outbox, client]);
}

/** "এই ডিভাইসগুলোর বিক্রি এখনো আসেনি": other devices that have sent nothing for 30 minutes. */
function StaleDevices({ devices }: { devices: CountServerInfo["devices"] }) {
  const t = useTranslations("pharmacy.count");
  const f = useFormat();
  if (devices.length === 0) return null;
  return (
    <div
      className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
      data-testid="count-stale-devices"
    >
      <CircleAlert
        className="mt-0.5 size-4 shrink-0 text-amber-600"
        aria-hidden
      />
      <div>
        <p className="font-medium">{t("staleTitle")}</p>
        <ul className="list-disc ps-4">
          {devices.map((d) => {
            const name = d.name || d.code;
            return (
              <li key={d.deviceId}>
                {d.lastPushAt
                  ? t("staleLine", { name, at: f.dateTime(d.lastPushAt) })
                  : t("staleNever", { name })}
              </li>
            );
          })}
        </ul>
        <p className="mt-1 text-xs text-muted-foreground">{t("staleHint")}</p>
      </div>
    </div>
  );
}

/** Why the count cannot start or be saved now, with the way out. */
function BlockNotice() {
  const t = useTranslations("pharmacy.count");
  const block = useCountBlock();
  const [busy, setBusy] = useState(false);
  if (!block) return null;
  return (
    <div
      className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-sm"
      data-testid="count-block"
      data-block={block}
    >
      <span className="min-w-0 flex-1">{t(`block.${block}`)}</span>
      {block === "offline" ? null : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void syncNow()
              .catch(() => undefined)
              .finally(() => setBusy(false));
          }}
          data-testid="count-sync"
        >
          <RefreshCw className={cn(busy && "animate-spin")} aria-hidden />
          {t("syncNow")}
        </Button>
      )}
    </div>
  );
}

function CountStart({ onStart }: { onStart: (draft: CountDraft) => void }) {
  const t = useTranslations("pharmacy.count");
  const mode = useDataMode() === "online" ? "online" : "offline";
  const choices = useChoices();
  const refusal = useRefusalText();
  const block = useCountBlock();
  const [kind, setKind] = useState<CountFilter["kind"]>("shelf");
  const [shelf, setShelf] = useState("");
  // "c:<catalog id>" or "n:<name the shop typed>"
  const [company, setCompany] = useState("");
  const [busy, setBusy] = useState(false);

  const companies = [
    ...(choices?.companies ?? []).map((c) => ({
      id: `c:${c.id}`,
      name: c.name,
    })),
    ...(choices?.typedCompanies ?? []).map((name) => ({
      id: `n:${name}`,
      name,
    })),
  ].sort((a, b) => a.name.localeCompare(b.name));
  const filter: CountFilter | null =
    kind === "all"
      ? { kind }
      : kind === "shelf"
        ? shelf
          ? { kind, shelf }
          : null
        : company.startsWith("c:")
          ? { kind, companyId: company.slice(2) }
          : company
            ? { kind, company: company.slice(2) }
            : null;
  const scope =
    kind === "all"
      ? t("all")
      : kind === "shelf"
        ? shelf
        : (companies.find((c) => c.id === company)?.name ?? "");

  async function start() {
    if (!filter) return;
    setBusy(true);
    try {
      const sheet = await freshCountSheet(mode, filter);
      if (sheet.products.length === 0) {
        toast.error(t("empty"));
        return;
      }
      onStart({
        id: newId(),
        filter,
        scope: scope.slice(0, 120),
        startedAt: new Date().toISOString(),
        sheet,
        counted: {},
        found: [],
      });
    } catch (error) {
      toast.error(
        refusalCode(error).startsWith("COUNT_")
          ? refusal(error)
          : t("loadFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  const pick = (
    value: string,
    set: (v: string) => void,
    options: Array<{ id: string; name: string }>,
    placeholder: string,
    none: string,
    testId: string,
  ) =>
    choices && options.length === 0 ? (
      <p className="text-sm text-muted-foreground">{none}</p>
    ) : (
      <Select value={value} onValueChange={set}>
        <SelectTrigger
          className="w-full"
          aria-label={placeholder}
          data-testid={testId}
        >
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o.id} value={o.id}>
              {o.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );

  return (
    <section className="flex flex-col gap-3 rounded-xl border bg-card p-4">
      <h3 className="font-medium">{t("what")}</h3>
      <div className="grid grid-cols-3 gap-2">
        {(["shelf", "company", "all"] as const).map((k) => (
          <button
            key={k}
            type="button"
            aria-pressed={kind === k}
            onClick={() => setKind(k)}
            className={cn(
              "rounded-lg border p-2 text-sm",
              kind === k
                ? "border-primary bg-primary/10 font-medium"
                : "hover:bg-muted",
            )}
            data-testid={`count-kind-${k}`}
          >
            {t(k)}
          </button>
        ))}
      </div>
      {kind === "shelf"
        ? pick(
            shelf,
            setShelf,
            (choices?.shelves ?? []).map((s) => ({ id: s, name: s })),
            t("chooseShelf"),
            t("noShelves"),
            "count-shelf",
          )
        : kind === "company"
          ? pick(
              company,
              setCompany,
              companies,
              t("chooseCompany"),
              t("noCompanies"),
              "count-company",
            )
          : null}
      <BlockNotice />
      <Button
        onClick={() => void start()}
        disabled={busy || !filter || block !== null}
        data-testid="count-start"
      >
        <ClipboardCheck aria-hidden />
        {t("start")}
      </Button>
    </section>
  );
}

function LatestCounts({
  counts,
}: {
  counts: CountServerInfo["counts"] | undefined;
}) {
  const t = useTranslations("pharmacy.count");
  const f = useFormat();
  if (!counts) return null;
  return (
    <section>
      <h3 className="mb-2 text-sm font-medium">{t("latest")}</h3>
      {counts.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("noCounts")}</p>
      ) : (
        <ul className="divide-y rounded-xl border bg-card">
          {counts.map((c) => (
            <li key={c.id} className="p-3 text-sm" data-testid="count-row">
              <p className="flex justify-between gap-3">
                <span className="min-w-0 truncate font-medium">
                  {c.scope || t("title")}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {f.dateTime(c.at)}
                </span>
              </p>
              <p className="text-xs text-muted-foreground">
                {t("latestLine", {
                  lines: f.integer(c.lines),
                  changed: f.integer(c.changed),
                })}
                {c.note ? ` · ${c.note}` : ""}
              </p>
              {c.flags.length > 0 ? (
                <p className="mt-1 flex flex-wrap gap-1">
                  {c.flags.map((flag) => (
                    <Badge key={flag} variant="outline">
                      {t.has(`flags.${flag}` as never)
                        ? t(`flags.${flag}` as never)
                        : flag}
                    </Badge>
                  ))}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function CountSheetForm({
  draft,
  info,
  onDraft,
}: {
  draft: CountDraft;
  info: CountServerInfo | undefined;
  onDraft: (draft: CountDraft | null) => void;
}) {
  const t = useTranslations("pharmacy.count");
  const tc = useTranslations("common");
  const f = useFormat();
  const run = useCommand();
  const refusal = useRefusalText();
  const mode = useDataMode() === "online" ? "online" : "offline";
  const block = useCountBlock();
  const [query, setQuery] = useState("");
  // "Only what is left" keeps to what was left when it was ticked: a product must not vanish while
  // its boxes are being typed in.
  const [left, setLeft] = useState<ReadonlySet<string> | null>(null);
  const [shown, setShown] = useState(STEP);
  const [note, setNote] = useState("");
  const [asking, setAsking] = useState<"save" | "stop" | null>(null);
  const [saving, setSaving] = useState(false);
  // Boxes that hold something that is not a number: nothing is saved while there is one.
  const [bad, setBad] = useState<ReadonlySet<string>>(new Set());

  const recent = useMemo(
    () =>
      new Set(
        (info?.recentlyCounted ?? []).map(
          (r) => r.batchId ?? `pool:${r.productId}`,
        ),
      ),
    [info?.recentlyCounted],
  );
  const progress = countProgress(draft);
  const words = normalizeSearch(query).split(" ").filter(Boolean);
  const products = sheetSearch(
    draft.sheet.products,
    words,
    normalizeSearch,
  ).filter((p) => !left || left.has(p.productId));
  const saveNow = Math.min(progress.counted, COUNT_MAX_LINES);

  // The draft as it is now, for what finishes later (a reading of the records, a save).
  const latest = useRef(draft);
  latest.current = draft;
  const change = (next: CountDraft | null) => {
    if (next) latest.current = next;
    onDraft(next);
  };
  const typedAt = useRef(new Map<string, number>());
  const typed = (from: CountDraft, key: string, value: number | undefined) => {
    const now = Date.now();
    const more = now - (typedAt.current.get(key) ?? 0) < TYPING_MS;
    typedAt.current.set(key, now);
    return withTyped(from, key, value, now, more);
  };
  const setCounted = (key: string, value: number | undefined) =>
    change(typed(latest.current, key, value));

  /** The records as they are now: every product of the count, or those with a typed line waiting. */
  const read = async (of: CountDraft, whole: boolean) => {
    const readAt = Date.now();
    const ids = whole ? undefined : waitingProducts(of);
    const sheet = await freshCountSheet(
      mode,
      ids ? { kind: "products", ids } : of.filter,
      keepOf(of),
    );
    return (now: CountDraft) =>
      freshened(now, sheet, readAt, ids && new Set(ids));
  };
  const tell = (r: { gone: string[]; again: string[] }) => {
    if (r.gone.length > 0)
      toast.warning(t("goneToast", { names: r.gone.join(", ") }));
    if (r.again.length > 0)
      toast.warning(t("againToast", { names: r.again.join(", ") }));
  };
  // Readings under way when a save starts are dropped: the save reads what it needs itself.
  const epoch = useRef(0);
  const readBehind = async (whole: boolean) => {
    const mine = epoch.current;
    const apply = await read(latest.current, whole);
    if (mine !== epoch.current) return;
    const result = apply(latest.current);
    change(result.draft);
    tell(result);
  };
  const readRef = useRef(readBehind);
  readRef.current = readBehind;

  // A count taken up again later: what nobody counted yet is as the records are now.
  useEffect(() => {
    if (Date.now() - Date.parse(latest.current.startedAt) >= REREAD_MS)
      void readRef.current(true).catch(() => undefined);
    return () => {
      epoch.current++;
    };
  }, []);

  // A line just counted: what the records say of it at this moment (one reading at a time).
  const waiting = Object.keys(draft.waiting ?? {}).length > 0;
  const reading = useRef(false);
  const [tries, setTries] = useState({ n: 0, wait: 0 });
  useEffect(() => {
    if (!waiting || saving || reading.current) return;
    const timer = setTimeout(() => {
      reading.current = true;
      void readRef
        .current(false)
        .then(
          () => 0,
          () => RETRY_MS,
        )
        .then((wait) => {
          reading.current = false;
          setTries((now) => ({ n: now.n + 1, wait }));
        });
    }, tries.wait);
    return () => clearTimeout(timer);
  }, [waiting, saving, tries]);
  const markBad = (key: string, on: boolean) =>
    setBad((now) => {
      if (now.has(key) === on) return now;
      const next = new Set(now);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });

  async function save() {
    if (progress.counted === 0) return;
    setSaving(true);
    epoch.current++;
    try {
      const result = await saveCount(latest.current, note.trim(), {
        online: mode === "online",
        send: (input) => run("stock.count", input),
        keep: async (next) => {
          change(next);
          await keepCountDraft(next);
        },
        refresh: async (now, whole) => (await read(now, whole))(now),
      });
      change(result.draft);
      tell(result);
      if (result.saved > 0)
        toast.success(
          t("saved", { count: result.saved, n: f.integer(result.saved) }),
          result.draft ? { description: t("savedRest") } : undefined,
        );
      if (result.error) toast.error(refusal(result.error));
    } finally {
      setSaving(false);
      setAsking(null);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium">
          {draft.scope}{" "}
          <span className="font-normal text-muted-foreground">
            · {t("kept", { at: f.dateTime(draft.startedAt) })}
          </span>
        </p>
        <Button
          variant="ghost"
          size="sm"
          className="text-destructive"
          onClick={() => setAsking("stop")}
          data-testid="count-stop"
        >
          {t("stop")}
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-52 flex-1">
          <Search
            className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setShown(STEP);
            }}
            placeholder={t("search")}
            aria-label={t("search")}
            className="ps-8"
            data-testid="count-search"
          />
        </div>
        <label
          htmlFor="count-only-left"
          className="flex items-center gap-2 text-sm"
        >
          <Checkbox
            id="count-only-left"
            checked={left !== null}
            onCheckedChange={(v) =>
              setLeft(
                v === true
                  ? new Set(
                      draft.sheet.products
                        .filter((p) =>
                          p.lines.some(
                            (l) => draft.counted[l.key] === undefined,
                          ),
                        )
                        .map((p) => p.productId),
                    )
                  : null,
              )
            }
          />
          {t("onlyLeft")}
        </label>
      </div>

      {products.length === 0 ? (
        <EmptyState icon={ClipboardCheck} title={t("nothingFound")} />
      ) : (
        <ul className="flex flex-col gap-3">
          {products.slice(0, shown).map((p) => (
            <ProductCount
              key={p.productId}
              product={p}
              draft={draft}
              recent={recent}
              onCounted={setCounted}
              onBad={markBad}
              onFound={(batch, qty) => {
                const now = latest.current;
                // A batch the sheet has already is counted on its own line.
                const known =
                  p.lines.some((l) => l.key === batch.batchId) ||
                  now.found.some((b) => b.batchId === batch.batchId);
                change(
                  typed(
                    known ? now : { ...now, found: [...now.found, batch] },
                    batch.batchId,
                    qty,
                  ),
                );
              }}
              onUnfound={(batchId) => {
                const now = typed(latest.current, batchId, undefined);
                change({
                  ...now,
                  found: now.found.filter((b) => b.batchId !== batchId),
                });
              }}
            />
          ))}
        </ul>
      )}
      {products.length > shown ? (
        <Button
          variant="outline"
          onClick={() => setShown((n) => n + STEP)}
          data-testid="count-more"
        >
          {t("showMore", { n: f.integer(products.length - shown) })}
        </Button>
      ) : null}

      <div className="sticky bottom-[calc(3.5rem+env(safe-area-inset-bottom))] flex flex-col gap-2 rounded-xl border bg-card p-3 md:bottom-2">
        <BlockNotice />
        <div className="flex items-center justify-between gap-3">
          <div className="text-sm">
            <p className="font-medium" data-testid="count-progress">
              {t("progress", {
                counted: f.integer(progress.counted),
                lines: f.integer(progress.lines),
              })}
            </p>
            {progress.different > 0 ? (
              <p className="text-xs text-amber-700">
                {t("different", {
                  count: progress.different,
                  n: f.integer(progress.different),
                })}
              </p>
            ) : null}
          </div>
          <Button
            onClick={() => setAsking("save")}
            disabled={
              progress.counted === 0 ||
              bad.size > 0 ||
              saving ||
              (block !== null && block !== undefined)
            }
            data-testid="count-save"
          >
            {progress.counted > COUNT_MAX_LINES
              ? t("saveSome", { n: f.integer(COUNT_MAX_LINES) })
              : t("save")}
          </Button>
        </div>
      </div>

      <AlertDialog
        open={asking !== null}
        onOpenChange={(open) => !open && setAsking(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {asking === "stop" ? t("stopTitle") : t("confirmTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {asking === "stop"
                ? t("stopBody")
                : t("confirmBody", {
                    counted: f.integer(saveNow),
                    different: f.integer(progress.different),
                  })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {asking === "save" ? (
            <Input
              value={note}
              maxLength={200}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t("note")}
              aria-label={t("note")}
            />
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel>{tc("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={saving}
              onClick={(e) => {
                e.preventDefault();
                if (asking === "stop") {
                  setAsking(null);
                  epoch.current++;
                  change(null);
                } else void save();
              }}
              data-testid="count-confirm"
            >
              {asking === "stop" ? t("stopYes") : t("save")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function ProductCount({
  product: p,
  draft,
  recent,
  onCounted,
  onBad,
  onFound,
  onUnfound,
}: {
  product: CountSheetProduct;
  draft: CountDraft;
  recent: ReadonlySet<string>;
  onCounted: (key: string, value: number | undefined) => void;
  onBad: (key: string, on: boolean) => void;
  onFound: (batch: FoundBatch, qty: number) => void;
  onUnfound: (batchId: string) => void;
}) {
  const t = useTranslations("pharmacy.count");
  const tb = useTranslations("pharmacy.batches");
  const expiryText = useExpiryText();
  const today = useShopToday();
  const [finding, setFinding] = useState(false);
  const found = draft.found.filter(
    (b) =>
      b.productId === p.productId && !p.lines.some((l) => l.key === b.batchId),
  );
  const expiryClass = (expiry: string | null) => {
    const state = expiry ? expiryState(expiry, today) : "none";
    return cn(
      state === "near" && "text-amber-600",
      state === "expired" && "text-destructive",
    );
  };
  return (
    <li
      className="rounded-xl border bg-card p-3"
      data-testid="count-product"
      data-product-id={p.productId}
    >
      <p className="flex items-baseline justify-between gap-2">
        <span className="min-w-0 truncate font-medium">{p.name}</span>
        {p.shelf ? (
          <span className="shrink-0 text-xs text-muted-foreground">
            {p.shelf}
          </span>
        ) : null}
      </p>
      {p.lines.length === 0 && found.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t("noStock")}</p>
      ) : null}
      <ul className="divide-y">
        {p.lines.map((l) => (
          <li key={l.key} className="py-2" data-testid="count-line">
            <p className="flex flex-wrap items-center gap-1.5 text-xs">
              {p.trackBatch ? (
                l.batchId ? (
                  <>
                    <span className="font-mono font-medium">
                      {l.batchNo || tb("noBatchNo")}
                    </span>
                    <span className={expiryClass(l.expiry)}>
                      {expiryText(l.expiry)}
                    </span>
                    {l.status && l.status !== "active" ? (
                      <Badge variant="secondary">
                        {tb(`status.${l.status}`)}
                      </Badge>
                    ) : null}
                  </>
                ) : (
                  <span>{t("noBatchLine")}</span>
                )
              ) : null}
              {l.recounted || recent.has(l.key) ? (
                <Badge
                  variant="outline"
                  className="border-amber-500 text-amber-700"
                  data-testid="count-recounted"
                >
                  {t("recounted")}
                </Badge>
              ) : null}
              {draft.again?.includes(l.key) ? (
                <Badge variant="destructive" data-testid="count-again">
                  {t("again")}
                </Badge>
              ) : null}
            </p>
            <CountBoxes
              product={p}
              expected={l.expected}
              value={draft.counted[l.key]}
              onValue={(v) => onCounted(l.key, v)}
              onBad={(on) => onBad(l.key, on)}
            />
          </li>
        ))}
        {found.map((b) => (
          <li key={b.batchId} className="py-2" data-testid="count-found">
            <p className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="font-mono font-medium">
                {b.batchNo || tb("noBatchNo")}
              </span>
              <span className={expiryClass(b.expiry)}>
                {expiryText(b.expiry)}
              </span>
              <Badge variant="outline">{t("foundBadge")}</Badge>
              <button
                type="button"
                className="text-primary hover:underline"
                onClick={() => {
                  onBad(b.batchId, false);
                  onUnfound(b.batchId);
                }}
              >
                {t("clear")}
              </button>
            </p>
            <CountBoxes
              product={p}
              expected={0}
              value={draft.counted[b.batchId]}
              onValue={(v) => onCounted(b.batchId, v)}
              onBad={(on) => onBad(b.batchId, on)}
            />
          </li>
        ))}
      </ul>
      {p.trackBatch ? (
        finding ? (
          <FoundForm
            product={p}
            today={today}
            onAdd={(batch, qty) => {
              onFound(batch, qty);
              setFinding(false);
            }}
            onClose={() => setFinding(false)}
          />
        ) : (
          <button
            type="button"
            className="mt-1 flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            onClick={() => setFinding(true)}
            data-testid="count-add-found"
          >
            <Plus className="size-3.5" aria-hidden />
            {t("found")}
          </button>
        )
      ) : null}
    </li>
  );
}

/** One box per level (box, strip, tablet), added up. Empty: not counted, which is not zero. */
function LevelBoxes({
  product: p,
  texts,
  invalid,
  onText,
}: {
  product: Pick<CountSheetProduct, "unit" | "packs">;
  texts: Record<number, string>;
  invalid: boolean;
  onText: (base: number, text: string) => void;
}) {
  const t = useTranslations("pharmacy.count");
  const { name } = useUnits();
  return [...levelsOf(p)]
    .sort((a, b) => b.base - a.base)
    .map((l) => (
      <span key={l.base} className="flex items-center gap-1">
        <Input
          value={texts[l.base] ?? ""}
          inputMode="decimal"
          onFocus={(e) => e.target.select()}
          onChange={(e) => onText(l.base, e.target.value)}
          aria-label={t("countOf", { unit: name(l.unit) })}
          aria-invalid={invalid}
          className="h-9 w-16 text-center"
          data-testid="count-box"
          data-base={l.base}
        />
        <span className="text-xs text-muted-foreground">{name(l.unit)}</span>
      </span>
    ));
}

function CountBoxes({
  product: p,
  expected,
  value,
  onValue,
  onBad,
}: {
  product: CountSheetProduct;
  expected: number;
  value: number | undefined;
  onValue: (value: number | undefined) => void;
  onBad: (on: boolean) => void;
}) {
  const t = useTranslations("pharmacy.count");
  const packQty = usePackQty();
  const { decimals } = useUnits();
  const levels = levelsOf(p);
  const [texts, setTexts] = useState(() => levelsFromCount(levels, value));
  const [invalid, setInvalid] = useState(false);
  // What these boxes last said; anything else came from outside and is shown as it is.
  const said = useRef(value);
  useEffect(() => {
    if (value === said.current) return;
    said.current = value;
    setTexts(levelsFromCount(levelsOf(p), value));
    setInvalid(false);
  }, [value, p]);

  // Searched away with something wrong in it: that text is gone, so it no longer blocks the save.
  const forget = useRef(onBad);
  forget.current = onBad;
  useEffect(() => () => forget.current(false), []);

  const say = (next: Record<number, string>) => {
    const count = countFromLevels(levels, next, decimals(p.unit));
    const wrong = count === undefined;
    setTexts(next);
    setInvalid(wrong);
    onBad(wrong);
    said.current = count ?? undefined;
    if (said.current !== value) onValue(said.current);
  };
  const diff = value === undefined ? null : value - expected;
  return (
    <div className="mt-1 flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <LevelBoxes
          product={p}
          texts={texts}
          invalid={invalid}
          onText={(base, text) => say({ ...texts, [base]: text })}
        />
        {value === undefined && !invalid ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => say({ 1: "0" })}
            data-testid="count-zero"
          >
            {t("notThere")}
          </Button>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => say({})}
            data-testid="count-clear"
          >
            {t("clear")}
          </Button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        {t("records", { value: packQty(expected, p) })}
        {invalid ? (
          <span className="text-destructive"> · {t("invalid")}</span>
        ) : diff === null ? null : (
          <span
            className={cn(
              "font-medium",
              diff === 0 ? "text-emerald-600" : "text-amber-700",
            )}
            data-testid="count-diff"
          >
            {" · "}
            {diff === 0
              ? t("match")
              : diff > 0
                ? t("more", { value: packQty(diff, p) })
                : t("less", { value: packQty(-diff, p) })}
          </span>
        )}
      </p>
    </div>
  );
}

/** A batch on the shelf the records do not have: what is printed on it and how much there is. */
function FoundForm({
  product: p,
  today,
  onAdd,
  onClose,
}: {
  product: CountSheetProduct;
  today: string;
  onAdd: (batch: FoundBatch, qty: number) => void;
  onClose: () => void;
}) {
  const t = useTranslations("pharmacy.count");
  const tg = useTranslations("pharmacy.purchase");
  const tc = useTranslations("common");
  const { storeId } = useProfile();
  const { decimals } = useUnits();
  const [batchNo, setBatchNo] = useState("");
  const [expiryInput, setExpiryInput] = useState("");
  const [noExpiry, setNoExpiry] = useState(false);
  const [texts, setTexts] = useState<Record<number, string>>({});
  const [tried, setTried] = useState(false);

  const parsed = noExpiry
    ? NO_EXPIRY
    : parseExpiry(expiryInput, { kind: "expiry", today });
  const expiry = typeof parsed === "string" ? parsed : null;
  const qty = countFromLevels(levelsOf(p), texts, decimals(p.unit));
  const problem =
    typeof parsed !== "string"
      ? tg(
          `expiryIssue.${parsed.error === "empty" ? "required" : parsed.error}`,
        )
      : noExpiry && !batchNo.trim()
        ? t("needId")
        : !qty
          ? t("qtyNeeded")
          : null;

  function add() {
    setTried(true);
    if (problem || !expiry || !qty) return;
    const no = batchNo.trim().toUpperCase();
    onAdd(
      {
        batchId: batchIdFor(
          storeId,
          p.productId,
          batchIdentity({ batchNo: no, expiry }),
        ),
        productId: p.productId,
        batchNo: no,
        expiry,
      },
      qty,
    );
  }

  return (
    <div
      className="mt-2 flex flex-col gap-2 rounded-lg border border-dashed p-2.5"
      data-testid="count-found-form"
    >
      <p className="text-xs font-medium">{t("foundTitle")}</p>
      <div className="flex flex-wrap gap-2">
        <Input
          value={batchNo}
          maxLength={40}
          onChange={(e) => setBatchNo(e.target.value)}
          placeholder={t("batchNo")}
          aria-label={t("batchNo")}
          className="h-9 w-32 font-mono uppercase"
          data-testid="found-batch-no"
        />
        <Input
          value={noExpiry ? "" : expiryInput}
          disabled={noExpiry}
          onChange={(e) => setExpiryInput(e.target.value)}
          placeholder={t("expiry")}
          aria-label={t("expiry")}
          className="h-9 w-32 font-mono"
          data-testid="found-expiry"
        />
        <label
          htmlFor={`found-no-expiry-${p.productId}`}
          className="flex items-center gap-1.5 text-xs text-muted-foreground"
        >
          <Checkbox
            id={`found-no-expiry-${p.productId}`}
            checked={noExpiry}
            onCheckedChange={(v) => setNoExpiry(v === true)}
          />
          {t("noExpiry")}
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <LevelBoxes
          product={p}
          texts={texts}
          invalid={qty === undefined}
          onText={(base, text) => setTexts((all) => ({ ...all, [base]: text }))}
        />
      </div>
      {tried && problem ? (
        <p className="text-xs text-destructive" role="alert">
          {problem}
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button type="button" size="sm" onClick={add} data-testid="found-add">
          {t("add")}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          {tc("cancel")}
        </Button>
      </div>
    </div>
  );
}
