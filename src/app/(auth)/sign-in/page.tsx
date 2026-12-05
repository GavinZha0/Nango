import type { ReactNode } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { AuthForm } from "@/components/auth/auth-form";
import { getIsFirstUser } from "@/lib/auth/auth-instance";
import {
  REMEMBERED_EMAIL_COOKIE,
  sanitizeRememberedEmail,
} from "@/lib/auth/remembered-email";

export default async function SignInPage(): Promise<ReactNode> {
  if (await getIsFirstUser()) {
    redirect("/sign-up");
  }

  const cookieStore = await cookies();
  const initialEmail = sanitizeRememberedEmail(
    cookieStore.get(REMEMBERED_EMAIL_COOKIE)?.value,
  );

  return <AuthForm mode="sign-in" initialEmail={initialEmail} />;
}
