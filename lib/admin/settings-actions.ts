"use server";

import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth/admin";
import { createServerSupabase } from "@/lib/supabase/server";
import { hasValidProductImageSignature, productImageExtension, validateProductImageMetadata } from "@/lib/validation/product";
import { refreshPublicStorefrontData, PUBLIC_MEDIA_CACHE_CONTROL } from "@/lib/admin/action-helpers";

export async function saveFreeDelivery(formData: FormData) {
  await requireAdmin();
  const supabase = await createServerSupabase();
  const { error } = await supabase.from("free_delivery_settings").upsert({
    id: 1,
    is_enabled: formData.get("is_enabled") === "on",
    min_order_value_old_yer: Number(formData.get("min_order_value_old_yer") ?? 0),
    updated_at: new Date().toISOString(),
  });
  if (error) return { ok: false as const, error: "تعذر حفظ إعداد التوصيل المجاني" };
  revalidatePath("/admin/offers");
  refreshPublicStorefrontData();
  return { ok: true as const };
}

export async function saveExchangeRate(formData: FormData) {
  const admin = await requireAdmin();
  const rate = Number(formData.get("new_rial_per_old_rial"));
  if (!Number.isFinite(rate) || rate <= 0) return { ok: false as const, error: "سعر غير صالح" };
  const supabase = await createServerSupabase();
  const { error } = await supabase.from("exchange_rates").insert({
    new_rial_per_old_rial: rate,
    created_by: admin.user.id,
  });
  if (error) return { ok: false as const, error: "تعذر حفظ سعر التحويل" };
  revalidatePath("/admin/currencies");
  refreshPublicStorefrontData();
  return { ok: true as const };
}

export async function saveStoreSettings(formData: FormData) {
  await requireAdmin();
  const supabase = await createServerSupabase();
  const { data: current, error: currentError } = await supabase.from("store_settings").select("*").eq("id", 1).maybeSingle();
  if (currentError) return { ok: false as const, error: "تعذر تحميل إعدادات المتجر. أعد المحاولة." };
  const logoValue = formData.get("logo_image");
  const logoFile = logoValue instanceof File && logoValue.size > 0 ? logoValue : null;
  const removeLogo = formData.get("remove_logo_image") === "on";
  let uploadedLogoPath: string | null = null;
  if (logoFile) {
    const metadataError = validateProductImageMetadata(logoFile);
    if (metadataError) return { ok: false as const, error: metadataError };
    const logoBytes = new Uint8Array(await logoFile.arrayBuffer());
    if (!hasValidProductImageSignature(logoFile.type, logoBytes)) {
      return { ok: false as const, error: "محتوى الملف لا يطابق صورة صالحة. اختر JPG أو PNG أو WebP." };
    }
    uploadedLogoPath = `logo/${crypto.randomUUID()}.${productImageExtension(logoFile.type)}`;
    const { error: uploadError } = await supabase.storage.from("store-assets").upload(uploadedLogoPath, Buffer.from(logoBytes), { contentType: logoFile.type, cacheControl: PUBLIC_MEDIA_CACHE_CONTROL, upsert: false });
    if (uploadError) {
      console.error("Store logo upload failed", { error: uploadError });
      return { ok: false as const, error: "تعذر رفع الشعار. تحقق من الاتصال وحاول مرة أخرى." };
    }
  }
  const cardImageFields = [
    { formName: "all_products_image", removeName: "remove_all_products_image", pathKey: "all_products_image_path", prefix: "all-products", error: "تعذر رفع صورة جميع المنتجات." },
    { formName: "custom_order_image", removeName: "remove_custom_order_image", pathKey: "custom_order_image_path", prefix: "custom-order", error: "تعذر رفع صورة الطلب المخصص." },
  ] as const;
  const uploadedCardPaths: Partial<Record<(typeof cardImageFields)[number]["pathKey"], string>> = {};
  const cleanupPendingImageUploads = async () => {
    const paths = [uploadedLogoPath, ...Object.values(uploadedCardPaths)].filter((path): path is string => Boolean(path));
    if (!paths.length) return;
    const { error } = await supabase.storage.from("store-assets").remove(paths);
    if (error) console.error("Could not clean up unfinished store image uploads", { paths, error });
  };
  for (const field of cardImageFields) {
    const value = formData.get(field.formName);
    const file = value instanceof File && value.size > 0 ? value : null;
    if (!file) continue;
    const metadataError = validateProductImageMetadata(file);
    if (metadataError) {
      await cleanupPendingImageUploads();
      return { ok: false as const, error: metadataError };
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!hasValidProductImageSignature(file.type, bytes)) {
      await cleanupPendingImageUploads();
      return { ok: false as const, error: "محتوى الملف لا يطابق صورة صالحة. اختر JPG أو PNG أو WebP." };
    }
    const path = `${field.prefix}/${crypto.randomUUID()}.${productImageExtension(file.type)}`;
    const { error: uploadError } = await supabase.storage.from("store-assets").upload(path, Buffer.from(bytes), { contentType: file.type, cacheControl: PUBLIC_MEDIA_CACHE_CONTROL, upsert: false });
    if (uploadError) {
      console.error("Storefront card image upload failed", { field: field.pathKey, error: uploadError });
      await cleanupPendingImageUploads();
      return { ok: false as const, error: field.error };
    }
    uploadedCardPaths[field.pathKey] = path;
  }
  const depositRaw = formData.get("deposit_percent");
  const announcementHref = String(formData.get("announcement_href") ?? current?.announcement_href ?? "/products").trim();
  const announcementScope = String(formData.get("announcement_scope") ?? current?.announcement_scope ?? "all");
  const announcementEnabledValues = formData.getAll("announcement_enabled");
  const announcementButtonEnabledValues = formData.getAll("announcement_button_enabled");
  if (announcementScope !== "all" && announcementScope !== "home") {
    await cleanupPendingImageUploads();
    return { ok: false as const, error: "اختر نطاق ظهور صحيح للإعلان." };
  }
  if (announcementHref.length > 300 || (announcementHref && !announcementHref.startsWith("/") && !/^https:\/\//i.test(announcementHref)) || announcementHref.startsWith("//")) {
    await cleanupPendingImageUploads();
    return { ok: false as const, error: "رابط الإعلان يجب أن يكون رابطًا داخليًا أو يبدأ بـ https://." };
  }
  const { error } = await supabase.from("store_settings").upsert({
    id: 1,
    store_name: String(formData.get("store_name") ?? current?.store_name ?? "Taiz 3D Printing"),
    logo_path: uploadedLogoPath ?? (removeLogo ? null : current?.logo_path ?? null),
    description: String(formData.get("description") ?? current?.description ?? ""),
    hero_headline: String(formData.get("hero_headline") ?? current?.hero_headline ?? ""),
    hero_description: String(formData.get("hero_description") ?? current?.hero_description ?? ""),
    all_products_image_path: uploadedCardPaths.all_products_image_path ?? (formData.get("remove_all_products_image") === "on" ? null : current?.all_products_image_path ?? null),
    custom_order_image_path: uploadedCardPaths.custom_order_image_path ?? (formData.get("remove_custom_order_image") === "on" ? null : current?.custom_order_image_path ?? null),
    announcement_enabled: formData.has("announcement_enabled") ? announcementEnabledValues.includes("on") : current?.announcement_enabled ?? true,
    announcement_text: String(formData.get("announcement_text") ?? current?.announcement_text ?? "عروض جديدة ومنتجات مميزة بانتظارك").trim(),
    announcement_button_label: String(formData.get("announcement_button_label") ?? current?.announcement_button_label ?? "تسوق الآن").trim(),
    announcement_href: announcementHref,
    announcement_scope: announcementScope,
    announcement_button_enabled: formData.has("announcement_button_enabled") ? announcementButtonEnabledValues.includes("on") : current?.announcement_button_enabled ?? true,
    deposit_percent:
      depositRaw == null || String(depositRaw) === ""
        ? Number(current?.deposit_percent ?? 30)
        : Number(depositRaw),
    updated_at: new Date().toISOString(),
  });
  if (error) {
    await cleanupPendingImageUploads();
    console.error("Store settings save failed", { error });
    return { ok: false as const, error: "تعذر حفظ إعدادات المتجر. أعد المحاولة." };
  }
  for (const field of cardImageFields) {
    const uploadedPath = uploadedCardPaths[field.pathKey];
    const oldPath = current?.[field.pathKey] as string | null | undefined;
    if ((uploadedPath || formData.get(field.removeName) === "on") && oldPath && !oldPath.startsWith("/") && !/^https?:\/\//i.test(oldPath)) {
      const { error: cleanupError } = await supabase.storage.from("store-assets").remove([oldPath]);
      if (cleanupError) console.error("Failed to remove old storefront card image", { path: oldPath, error: cleanupError });
    }
  }
  const oldLogoPath = current?.logo_path;
  if ((uploadedLogoPath || removeLogo) && oldLogoPath && !oldLogoPath.startsWith("/") && !/^https?:\/\//i.test(oldLogoPath)) {
    const { error: cleanupError } = await supabase.storage.from("store-assets").remove([oldLogoPath]);
    if (cleanupError) console.error("Failed to remove the replaced store logo", { path: oldLogoPath, error: cleanupError });
  }
  revalidatePath("/");
  revalidatePath("/", "layout");
  revalidatePath("/admin/settings");
  revalidatePath("/admin/store-information");
  refreshPublicStorefrontData();
  return { ok: true as const };
}
