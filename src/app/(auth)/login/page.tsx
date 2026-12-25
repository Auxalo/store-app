"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { authClient } from "@/auth/client";
import { ValidationError } from "@/components/shared/field-text";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { useBrand } from "@/hooks/use-brand";
import { type LoginInput, loginSchema } from "@/schemas/auth";
import { useActiveUser } from "@/stores/active-user";

/** Support sign-in: the shop's username with an operator's password (src/auth/support-sign-in.ts). */
async function supportSignIn(values: LoginInput): Promise<boolean> {
  const { data } = await authClient.$fetch<{ ok: boolean }>(
    "/support/sign-in",
    {
      method: "POST",
      body: {
        username: values.username.trim().toLowerCase(),
        password: values.password,
      },
    },
  );
  return data?.ok === true;
}

export default function LoginPage() {
  const t = useTranslations("auth");
  const router = useRouter();
  const pharmacy = useBrand().key === "pharmacy";
  const [formError, setFormError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<LoginInput>({
    resolver: zodResolver(loginSchema),
    defaultValues: { username: "", password: "" },
  });

  const onSubmit = handleSubmit(async (values) => {
    setFormError(null);
    // No "are you online?" check first: the browser's own flag is wrong on some phones (VPNs, data
    // savers, extensions), and it blocked people who were online. Try, and say what really happened.
    let error: { status: number; message?: string } | null;
    try {
      ({ error } = await authClient.signIn.username({
        username: values.username.trim().toLowerCase(),
        password: values.password,
      }));
    } catch (thrown) {
      console.warn("sign-in request failed", thrown);
      setFormError(t("needInternetToSignIn"));
      return;
    }
    // Refused: it may be the operator opening this shop for support, with an operator's password
    // (src/auth/support-sign-in.ts). Then the whole app is reloaded with that session.
    const support =
      error?.status === 401
        ? await supportSignIn(values).catch(() => false)
        : false;
    if (error && !support) {
      console.warn("sign-in refused", error.status, error.message);
      setFormError(
        error.status === 0
          ? t("needInternetToSignIn")
          : error.status >= 500
            ? t("serverProblem")
            : t("invalidCredentials"),
      );
      return;
    }
    // Typing the password makes this person the one working on this device (matters for an owner
    // with no PIN in a shop where staff have PINs). Best effort: a new device gets it on registering.
    await fetch("/api/actor/password", { method: "POST" }).catch(
      () => undefined,
    );
    useActiveUser.getState().openAsAccount();
    if (support) window.location.replace("/");
    else router.replace("/");
  });

  return (
    <>
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold">{t("loginTitle")}</h1>
        <p className="text-sm text-muted-foreground">{t("loginSubtitle")}</p>
      </div>

      <form onSubmit={onSubmit} noValidate>
        <FieldGroup>
          <Field data-invalid={!!errors.username}>
            <FieldLabel htmlFor="username">{t("username")}</FieldLabel>
            <Input
              id="username"
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              inputMode="text"
              aria-invalid={!!errors.username}
              {...register("username")}
            />
            <ValidationError error={errors.username} />
            <FieldDescription>{t("usernameHint")}</FieldDescription>
          </Field>

          <Field data-invalid={!!errors.password}>
            <FieldLabel htmlFor="password">{t("password")}</FieldLabel>
            <Input
              id="password"
              type="password"
              autoComplete="current-password"
              aria-invalid={!!errors.password}
              {...register("password")}
            />
            <ValidationError error={errors.password} />
            <Link
              href="/forgot-password"
              className="self-start text-sm font-medium text-primary underline-offset-4 hover:underline"
              data-testid="forgot-link"
            >
              {t("forgotPassword")}
            </Link>
          </Field>

          {formError ? (
            <p role="alert" className="text-sm text-destructive">
              {formError}
            </p>
          ) : null}

          <Button type="submit" size="lg" disabled={isSubmitting}>
            {isSubmitting ? (
              <Loader2 className="animate-spin" aria-hidden />
            ) : null}
            {isSubmitting ? t("signingIn") : t("signIn")}
          </Button>
        </FieldGroup>
      </form>

      <p className="text-center text-sm text-muted-foreground">
        {t("noStore")}{" "}
        <Link
          href="/signup"
          className="font-medium text-primary underline-offset-4 hover:underline"
        >
          {t("createStore")}
        </Link>
      </p>
      {pharmacy ? (
        <Link
          href="/pharmacy-info"
          className="text-center text-sm text-muted-foreground underline-offset-4 hover:underline"
          data-testid="about-pharmacy"
        >
          {t("aboutPharmacy")}
        </Link>
      ) : null}
    </>
  );
}
