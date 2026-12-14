"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { safeAdminNextPath } from "@/lib/auth/admin";
import { checkPublicRateLimit, publicRateLimitError } from "@/lib/security/public-rate-limit";
import { createServerSupabase } from "@/lib/supabase/server";

export async function loginAdmin(formData: FormData) {
  const rateLimit = await checkPublicRateLimit("adminLogin", await headers());
  if (!rateLimit.allowed) return { ok: false as const, error: publicRateLimitError(rateLimit.reason) };

  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  const next = safeAdminNextPath(String(formData.get("next") ?? "/admin"));
  if (!email || !password) {
    return { ok: false as const, error: "أدخل البريد الإلكتروني وكلمة المرور." };
  }
  const supabase = await createServerSupabase();
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) {
    return { ok: false as const, error: "البريد الإلكتروني أو كلمة المرور غير صحيحة. تحقق منهما وحاول مرة أخرى." };
  }

  // A Supabase account is not automatically an administrator. Keep the same
  // message as invalid credentials and discard sessions for unapproved users.
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();
  if (userError || !user) {
    await supabase.auth.signOut();
    return { ok: false as const, error: "البريد الإلكتروني أو كلمة المرور غير صحيحة. تحقق منهما وحاول مرة أخرى." };
  }

  const { data: profile, error: profileError } = await supabase
    .from("admin_profiles")
    .select("user_id, role")
    .eq("user_id", user.id)
    .maybeSingle();
  if (profileError || !profile || profile.role !== "admin") {
    await supabase.auth.signOut();
    return { ok: false as const, error: "البريد الإلكتروني أو كلمة المرور غير صحيحة. تحقق منهما وحاول مرة أخرى." };
  }

  const { data: assurance, error: assuranceError } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (assuranceError || !assurance) {
    await supabase.auth.signOut();
    return { ok: false as const, error: "تعذر التحقق من إعداد المصادقة الثنائية. أعد المحاولة." };
  }
  if (assurance.currentLevel !== "aal2") {
    const mfaPath = assurance.nextLevel === "aal2" ? "/admin/mfa/verify" : "/admin/mfa/setup";
    redirect(`${mfaPath}?next=${encodeURIComponent(next)}`);
  }
  redirect(next);
}

export async function logoutAdmin() {
  const supabase = await createServerSupabase();
  await supabase.auth.signOut();
  redirect("/admin/login");
}
