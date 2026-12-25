"use client";

import { Lock } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { useProfile } from "@/auth/use-auth";
import { useBillingStatus, useBillingStore } from "@/billing/client";
import { BrandLogo } from "@/components/shared/brand-logo";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "@/components/ui/sidebar";
import { navGroups, navItemsFor } from "@/config/nav";
import { useBrandName } from "@/hooks/use-brand";
import { useBusinessType } from "@/hooks/use-business-type";
import { useShopName } from "@/hooks/use-shop-name";
import { AppSidebarFooter } from "./app-sidebar-footer";

/** Desktop sidebar; on phones it opens as a sheet from the bottom bar's "More" button. */
export function AppSidebar() {
  const t = useTranslations();
  const pathname = usePathname();
  const profile = useProfile();
  const businessType = useBusinessType();
  const shopName = useShopName();
  const appName = useBrandName();
  const { setOpenMobile, isMobile } = useSidebar();
  // Billing shows only for a shop that has it; while locked, every other entry leads to it.
  const billingMode = useBillingStore((s) => s.stamp?.mode ?? "off");
  const { locked } = useBillingStatus();

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" asChild tooltip={shopName ?? appName}>
              <Link href="/dashboard" onClick={() => setOpenMobile(false)}>
                <BrandLogo size={32} className="size-8" />
                <div className="grid flex-1 text-left leading-tight">
                  <span className="truncate font-medium">
                    {shopName ?? appName}
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {appName}
                  </span>
                </div>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarContent>
        {navGroups.map((group) => (
          <SidebarGroup key={group}>
            <SidebarGroupLabel>{t(`navGroups.${group}`)}</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {navItemsFor(profile.role, businessType)
                  .filter((item) => item.group === group)
                  .filter(
                    (item) => item.key !== "billing" || billingMode !== "off",
                  )
                  .map((item) => (
                    <SidebarMenuItem key={item.key}>
                      <SidebarMenuButton
                        asChild
                        isActive={
                          pathname === item.href ||
                          pathname.startsWith(`${item.href}/`)
                        }
                        tooltip={t(`nav.${item.label}` as never)}
                      >
                        <Link
                          href={item.href}
                          onClick={() => setOpenMobile(false)}
                        >
                          <item.icon aria-hidden />
                          <span>{t(`nav.${item.label}` as never)}</span>
                          {locked && item.key !== "billing" ? (
                            <Lock
                              className="ms-auto size-3.5 opacity-60"
                              aria-hidden
                            />
                          ) : null}
                        </Link>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ))}
        {isMobile ? <AppSidebarFooter /> : null}
      </SidebarContent>
      {isMobile ? null : <AppSidebarFooter />}
      <SidebarRail />
    </Sidebar>
  );
}
