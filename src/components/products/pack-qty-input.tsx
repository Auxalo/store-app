"use client";

import { useState } from "react";
import { QtyField } from "@/components/shared/qty-field";
import { useUnits } from "@/hooks/use-units";
import { levelsOf, type PackLevel } from "@/lib/packs";
import type { UnitCode } from "@/lib/units";
import { cn } from "@/lib/utils";

/**
 * A quantity typed in any level of a product (box, strip, tablet): chips choose the level, the box
 * takes a number in it. The value is always milli BASE units (5 strips of 10 = 50 000). A product
 * without packs shows the box alone, in its own unit.
 */
export function PackQtyInput({
  product,
  value,
  onValue,
  min = 0,
  max,
  initialFactor,
  className,
  "aria-label": label,
  testId,
}: {
  product: { unit: UnitCode; packs?: readonly PackLevel[] | null };
  /** Milli base units. */
  value: number;
  onValue: (milliBase: number) => void;
  min?: number;
  /** Milli base units. */
  max?: number;
  /** The level it opens in (its size in base units); the base unit when absent. */
  initialFactor?: number;
  className?: string;
  "aria-label"?: string;
  testId?: string;
}) {
  const { name } = useUnits();
  const levels = levelsOf(product);
  const [factor, setFactor] = useState(initialFactor ?? levels[0]?.base ?? 1);
  const level = levels.find((l) => l.base === factor) ?? levels[0];
  return (
    <div className={cn("flex flex-wrap items-center gap-1.5", className)}>
      <QtyField
        aria-label={label}
        className="h-9 w-20 text-center"
        value={Math.round(value / factor)}
        unit={level.unit}
        min={Math.ceil(min / factor)}
        max={max === undefined ? undefined : Math.floor(max / factor)}
        onValue={(q) => onValue(q * factor)}
        data-testid={testId}
      />
      {levels.length > 1 ? (
        <div className="flex flex-wrap gap-1">
          {levels.map((l) => (
            <button
              key={l.base}
              type="button"
              aria-pressed={l.base === factor}
              onClick={() => {
                // The same count in the new level starts again (4 strips are not 4 tablets).
                setFactor(l.base);
                onValue(0);
              }}
              className={cn(
                "rounded-full border px-2.5 py-0.5 text-xs transition-colors",
                l.base === factor
                  ? "border-primary bg-primary text-primary-foreground"
                  : "bg-card hover:bg-muted",
              )}
            >
              {name(l.unit)}
            </button>
          ))}
        </div>
      ) : (
        <span className="text-xs text-muted-foreground">
          {name(level.unit)}
        </span>
      )}
    </div>
  );
}
