"use client";

import Image from "next/image";
import { useBrand } from "@/hooks/use-brand";
import { cn } from "@/lib/utils";

/** The app's logo (the brand's of this address, public/logo.png): the shop front mark, with the outside of the shape transparent. */
export function BrandLogo({
  className,
  size = 32,
}: {
  className?: string;
  size?: number;
}) {
  const { logo } = useBrand();
  return (
    <Image
      src={logo}
      alt=""
      width={size}
      height={size}
      priority
      unoptimized
      className={cn("shrink-0 object-contain", className)}
    />
  );
}
