"use server";

import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth/admin";
import { createServerSupabase } from "@/lib/supabase/server";
import { PAYMENT_CURRENCIES } from "@/types/domain";
import { parseDeliveryFee } from "@/lib/validation/delivery-fee";
import { hasValidProductImageSignature, productImageExtension, validateProductImageMetadata } from "@/lib/validation/product";
import { refreshPublicProductData, refreshPublicStorefrontData, restoreSingleDefault, PUBLIC_MEDIA_CACHE_CONTROL } from "@/lib/admin/action-helpers";

export async function saveSimpleRow(table: string, formData: FormData) {
  await requireAdmin();
  const allowed = new Set([
    "categories",
    "colors",
    "materials",
    "delivery_areas",
    "payment_accounts",
    "faq_items",
    "homepage_benefits",
    "legal_pages",
  ]);
  if (!allowed.has(table)) return { ok: false as const, error: "جدول غير مسموح" };
  const supabase = await createServerSupabase();
  const id = String(formData.get("id") ?? "");
  const record: Record<string, unknown> = {};
  for (const [key, value] of formData.entries()) {
    if (["id", "table", "current_slug", "sort_order"].includes(key)) continue;
    if (value === "on") record[key] = true;
    else record[key] = value;
  }
  const booleanFields: Record<string, string[]> = {
    categories: ["is_active"],
    colors: ["is_active", "is_default"],
    materials: ["is_active", "is_default"],
    delivery_areas: ["is_active", "is_default"],
    payment_accounts: ["is_active"],
    faq_items: ["is_published"],
    homepage_benefits: ["is_published"],
  };
  for (const flag of booleanFields[table] ?? []) {
    record[flag] = formData.get(flag) === "on";
  }
  if (table === "categories") {
    const currentSlug = String(formData.get("current_slug") ?? "").trim();
    record.slug = id && currentSlug ? currentSlug : `category-${crypto.randomUUID().slice(0, 8)}`;
    record.description = null;
    const slug = String(record.slug ?? "").trim();
    if (!/^[a-z0-9-]+$/.test(slug)) return { ok: false as const, error: "المسار المختصر يجب أن يكون بالإنجليزية وأرقام وشرطات فقط" };
  }
  if (table === "homepage_benefits") {
    const title = String(record.title ?? "").trim();
    const description = String(record.description ?? "").trim();
    if (!title) return { ok: false as const, error: "اكتب عنوان الميزة قبل الحفظ." };
    if (title.length > 80) return { ok: false as const, error: "اجعل عنوان الميزة 80 حرفًا أو أقل." };
    if (description.length > 240) return { ok: false as const, error: "اجعل وصف الميزة 240 حرفًا أو أقل." };
    record.title = title;
    record.description = description;
  }
  if (table === "colors") {
    const name = String(record.name ?? "").trim();
    const hexCode = String(record.hex_code ?? "").trim();
    if (!name) return { ok: false as const, error: "اكتب اسم اللون قبل الحفظ." };
    if (!/^#[0-9a-fA-F]{6}$/.test(hexCode)) return { ok: false as const, error: "اختر درجة لون صحيحة." };
    record.name = name;
    record.hex_code = hexCode.toLowerCase();
  }
  const sortableTables = new Set(["categories", "colors", "materials", "delivery_areas", "payment_accounts", "faq_items", "homepage_benefits"]);
  if (!id && sortableTables.has(table)) {
    const { data: last, error } = await supabase.from(table).select("sort_order").order("sort_order", { ascending: false }).limit(1).maybeSingle();
    if (error && sortableTables.has(table)) {
      console.error("Could not generate automatic sort order", { table, error });
      return { ok: false as const, error: "تعذر تجهيز ترتيب العنصر الجديد. أعد المحاولة." };
    }
    record.sort_order = Number(last?.sort_order ?? -1) + 1;
  }
  if (table === "delivery_areas") {
    const rawFee = String(formData.get("fee_old_yer") ?? "");
    const fee = parseDeliveryFee(rawFee);
    if (fee === null) return { ok: false as const, error: "أدخل رسوم التوصيل كأرقام، ويمكن إضافة فاصل الآلاف أو عبارة «ريال قديم». لا تُدخل وصفًا نصيًا بدل المبلغ." };
    record.fee_old_yer = fee;
    // New delivery areas use the governorate only; city_area remains untouched on older rows.
    delete record.city_area;
  }
  if (table === "payment_accounts") {
    const code = String(record.currency_code);
    if (!PAYMENT_CURRENCIES.includes(code as "OLD_YER" | "NEW_YER")) {
      return { ok: false as const, error: "عملة الحساب غير مدعومة" };
    }
  }
  const defaultable = table === "colors" || table === "materials" || table === "delivery_areas";
  const wantsDefault = defaultable && record.is_default === true;
  let previousDefaultId: string | null = null;
  if (wantsDefault) {
    if (record.is_active !== true) return { ok: false as const, error: "فعّل العنصر أولًا قبل تعيينه كخيار افتراضي." };
    const { data: previous, error } = await supabase.from(table).select("id").eq("is_default", true).limit(1).maybeSingle();
    if (error) {
      console.error("Could not read the current default option", { table, error });
      return { ok: false as const, error: "تعذر التحقق من الخيار الافتراضي الحالي. أعد المحاولة." };
    }
    previousDefaultId = previous?.id ?? null;
    // Insert/update the record first without the flag, then switch the unique default safely.
    record.is_default = false;
  }

  let savedId = id;
  if (id) {
    const { error } = await supabase.from(table).update(record).eq("id", id);
    if (error) {
      console.error("Admin row update failed", { table, id, error });
      if (table === "colors" && (error.code === "PGRST204" || error.code === "42703")) {
        return { ok: false as const, error: "ميزة درجة اللون تحتاج تحديث قاعدة البيانات. طبّق ترحيل color_swatch ثم أعد الحفظ." };
      }
      return { ok: false as const, error: error.code === "23505" ? "توجد قيمة مستخدمة بالفعل. راجع البيانات وحاول مرة أخرى." : "تعذر حفظ التعديلات. تحقق من البيانات وحاول مرة أخرى." };
    }
  } else {
    const { data, error } = await supabase.from(table).insert(record).select("id").single();
    if (error || !data) {
      console.error("Admin row creation failed", { table, error });
      if (table === "colors" && (error?.code === "PGRST204" || error?.code === "42703")) {
        return { ok: false as const, error: "ميزة درجة اللون تحتاج تحديث قاعدة البيانات. طبّق ترحيل color_swatch ثم أعد الحفظ." };
      }
      return { ok: false as const, error: error?.code === "23505" ? "يوجد عنصر بهذه البيانات بالفعل." : "تعذر إنشاء العنصر. تحقق من البيانات وحاول مرة أخرى." };
    }
    savedId = data.id;
  }

  if (wantsDefault && savedId) {
    const { error: clearError } = await supabase.from(table).update({ is_default: false }).eq("is_default", true).neq("id", savedId);
    if (clearError) {
      console.error("Could not clear the previous default option", { table, savedId, error: clearError });
      await restoreSingleDefault(supabase, table, previousDefaultId);
      if (!id) await supabase.from(table).delete().eq("id", savedId);
      return { ok: false as const, error: "تعذر تبديل الخيار الافتراضي. لم يتم اعتماد خيار إضافي؛ أعد المحاولة." };
    }
    const { error: setError } = await supabase.from(table).update({ is_default: true }).eq("id", savedId);
    if (setError) {
      console.error("Could not set the selected default option", { table, savedId, error: setError });
      await restoreSingleDefault(supabase, table, previousDefaultId);
      if (!id) await supabase.from(table).delete().eq("id", savedId);
      return { ok: false as const, error: "تعذر تعيين هذا العنصر كافتراضي. أُعيد الخيار السابق إن وُجد؛ حاول مرة أخرى." };
    }
  }
  revalidatePath("/admin");
  const adminPath = table === "delivery_areas" ? "delivery" : table === "payment_accounts" ? "payment-accounts" : table === "faq_items" ? "faq" : table === "homepage_benefits" ? "homepage-benefits" : table === "legal_pages" ? "legal-pages" : table;
  revalidatePath(`/admin/${adminPath}`);
  if (table === "colors") {
    revalidatePath("/");
    revalidatePath("/products");
    revalidatePath("/products/[slug]", "page");
  }
  if (table === "homepage_benefits") revalidatePath("/");
  if (table === "categories") refreshPublicProductData();
  refreshPublicStorefrontData();
  return { ok: true as const, id: savedId ?? undefined };
}

export async function saveCategory(formData: FormData) {
  await requireAdmin();
  const supabase = await createServerSupabase();
  const id = String(formData.get("id") ?? "").trim();
  const name = String(formData.get("name") ?? "").trim();
  const slug = id ? String(formData.get("current_slug") ?? "").trim() : `category-${crypto.randomUUID().slice(0, 8)}`;
  const isActive = formData.get("is_active") === "on";
  if (!name || name.length > 80) return { ok: false as const, error: "اكتب اسمًا للتصنيف لا يتجاوز 80 حرفًا." };
  if (!/^[a-z0-9-]+$/.test(slug)) return { ok: false as const, error: "تعذر تحديد رابط التصنيف. حدّث الصفحة وحاول مجددًا." };
  let nextSortOrder = 0;
  if (!id) {
    const { data: lastCategory, error: sortError } = await supabase.from("categories").select("sort_order").order("sort_order", { ascending: false }).limit(1).maybeSingle();
    if (sortError) {
      console.error("Could not determine category sort order", { error: sortError });
      return { ok: false as const, error: "تعذر تحديد ترتيب التصنيف الجديد. أعد المحاولة." };
    }
    nextSortOrder = Number(lastCategory?.sort_order ?? -1) + 1;
  }

  let current: { id: string; image_path: string | null } | null = null;
  if (id) {
    const { data, error } = await supabase.from("categories").select("id, image_path").eq("id", id).maybeSingle();
    if (error) {
      console.error("Category image migration is unavailable", { error });
      return { ok: false as const, error: "ميزة صور التصنيفات تحتاج تحديث قاعدة البيانات. طبّق ترحيل category_images ثم أعد المحاولة." };
    }
    if (!data) return { ok: false as const, error: "التصنيف غير موجود. حدّث الصفحة وحاول مجددًا." };
    current = data;
  }

  const imageValue = formData.get("category_image");
  const image = imageValue instanceof File && imageValue.size > 0 ? imageValue : null;
  const removeImage = formData.get("remove_category_image") === "on";
  let uploadedPath: string | null = null;
  if (image) {
    const metadataError = validateProductImageMetadata(image);
    if (metadataError) return { ok: false as const, error: metadataError };
    const bytes = new Uint8Array(await image.arrayBuffer());
    if (!hasValidProductImageSignature(image.type, bytes)) return { ok: false as const, error: "محتوى الملف لا يطابق صورة صالحة. اختر JPG أو PNG أو WebP." };
    uploadedPath = `categories/${crypto.randomUUID()}.${productImageExtension(image.type)}`;
    const { error } = await supabase.storage.from("store-assets").upload(uploadedPath, Buffer.from(bytes), { contentType: image.type, cacheControl: PUBLIC_MEDIA_CACHE_CONTROL, upsert: false });
    if (error) {
      console.error("Category image upload failed", { error });
      return { ok: false as const, error: "تعذر رفع الصورة. تحقق من الاتصال وحاول مرة أخرى." };
    }
  }

  const payload = {
    name,
    slug,
    description: null,
    is_active: isActive,
    image_path: uploadedPath ?? (removeImage ? null : current?.image_path ?? null),
    updated_at: new Date().toISOString(),
  };
  const { data: saved, error } = id
    ? await supabase.from("categories").update(payload).eq("id", id).select("id").maybeSingle()
    : await supabase.from("categories").insert({ ...payload, sort_order: nextSortOrder }).select("id").maybeSingle();
  if (error || !saved) {
    if (uploadedPath) await supabase.storage.from("store-assets").remove([uploadedPath]);
    if (error?.code === "PGRST204" || error?.code === "42703") return { ok: false as const, error: "ميزة صور التصنيفات تحتاج تحديث قاعدة البيانات. طبّق ترحيل category_images ثم أعد المحاولة." };
    console.error("Category save failed", { error });
    return { ok: false as const, error: error?.code === "23505" ? "يوجد تصنيف بهذا الاسم أو الرابط بالفعل." : "تعذر حفظ التصنيف. تحقق من البيانات وحاول مرة أخرى." };
  }

  if ((uploadedPath || removeImage) && current?.image_path && !current.image_path.startsWith("/") && !/^https?:\/\//i.test(current.image_path)) {
    const { error: cleanupError } = await supabase.storage.from("store-assets").remove([current.image_path]);
    if (cleanupError) console.error("Replaced category image cleanup failed", { path: current.image_path, error: cleanupError });
  }
  revalidatePath("/");
  revalidatePath("/products");
  revalidatePath("/admin/categories");
  refreshPublicProductData();
  refreshPublicStorefrontData();
  return { ok: true as const, id: saved.id };
}

export async function deleteSimpleRow(table: string, id: string) {
  await requireAdmin();
  const allowed = new Set([
    "categories",
    "colors",
    "materials",
    "delivery_areas",
    "payment_accounts",
    "faq_items",
    "homepage_benefits",
    "legal_pages",
  ]);
  if (!allowed.has(table) || !id) return { ok: false as const, error: "العنصر المطلوب غير صالح" };
  const supabase = await createServerSupabase();
  let categoryImage: string | null = null;
  if (table === "categories") {
    const { data } = await supabase.from("categories").select("image_path").eq("id", id).maybeSingle();
    categoryImage = data?.image_path ?? null;
  }
  const column = table === "legal_pages" ? "slug" : "id";
  const { error } = await supabase.from(table).delete().eq(column, id);
  if (error) {
    if (table === "categories") return { ok: false as const, error: "لا يمكن حذف التصنيف لأنه مرتبط بمنتج. عطّله بدلًا من حذفه." };
    if (table === "payment_accounts") return { ok: false as const, error: error.message.includes("حساب دفع") ? error.message : "تعذر حذف حساب الدفع. تأكد من وجود حساب نشط آخر." };
    return { ok: false as const, error: "تعذر حذف العنصر. تحقق من البيانات وحاول مرة أخرى." };
  }
  if (table === "categories" && categoryImage && !categoryImage.startsWith("/") && !/^https?:\/\//i.test(categoryImage)) {
    const { error: cleanupError } = await supabase.storage.from("store-assets").remove([categoryImage]);
    if (cleanupError) console.error("Deleted category image cleanup failed", { path: categoryImage, error: cleanupError });
  }
  revalidatePath("/admin");
  revalidatePath(`/admin/${table === "delivery_areas" ? "delivery" : table === "payment_accounts" ? "payment-accounts" : table === "faq_items" ? "faq" : table === "homepage_benefits" ? "homepage-benefits" : table === "legal_pages" ? "legal-pages" : table}`);
  if (table === "homepage_benefits") revalidatePath("/");
  if (table === "categories") refreshPublicProductData();
  refreshPublicStorefrontData();
  return { ok: true as const };

}
