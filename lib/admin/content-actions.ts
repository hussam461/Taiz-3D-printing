"use server";

import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth/admin";
import { createServerSupabase } from "@/lib/supabase/server";
import { hasValidProductImageSignature, productImageExtension, validateProductImageMetadata } from "@/lib/validation/product";
import { refreshPublicStorefrontData, PUBLIC_MEDIA_CACHE_CONTROL } from "@/lib/admin/action-helpers";

export async function saveCustomOrderContent(formData: FormData) {
  await requireAdmin();
  const supabase = await createServerSupabase();
  const { data: current, error: loadError } = await supabase.from("custom_order_content").select("*").eq("id", 1).maybeSingle();
  if (loadError) {
    console.error("Custom order content could not be loaded before save", { error: loadError });
    return { ok: false as const, error: "تعذر تحميل محتوى الطلب المخصص. تأكد من تشغيل migration المحتوى ثم حاول مرة أخرى." };
  }
  const defaultSteps = [
    { title: "شارك فكرتك", description: "أرسل وصفًا مختصرًا لما تريد طباعته أو أرفق صورة أو تصميمًا في المحادثة." },
    { title: "نراجع التفاصيل", description: "نراجع الفكرة وإمكانية التنفيذ والخامة المناسبة، ثم نوضح لك أي تفاصيل لازمة." },
    { title: "نؤكد السعر والمدة", description: "يتم الاتفاق على السعر ومدة الإنتاج وطريقة التسليم قبل بدء التنفيذ." },
  ];
  const defaultMaterials = ["فكرة أو وصف للقطعة", "صورة أو رسم مرجعي", "ملف تصميم جاهز", "الخامة واللون المطلوبان"];
  const storedSteps = Array.isArray(current?.steps) ? current.steps : defaultSteps;
  const storedMaterials = Array.isArray(current?.materials) ? current.materials : defaultMaterials;
  const text = (name: string, fallback = "") => formData.has(name) ? String(formData.get(name) ?? "").trim() : fallback;
  const steps = [1, 2, 3].map((index) => ({
    title: text(`step_${index}_title`, String(storedSteps[index - 1]?.title ?? defaultSteps[index - 1].title).trim()),
    description: text(`step_${index}_description`, String(storedSteps[index - 1]?.description ?? defaultSteps[index - 1].description).trim()),
  }));
  const materials = [1, 2, 3, 4].map((index) => text(`material_${index}`, String(storedMaterials[index - 1] ?? defaultMaterials[index - 1]).trim()));
  if (steps.some((step) => !step.title || !step.description) || materials.some((item) => !item)) {
    return { ok: false as const, error: "أكمل عناوين وأوصاف الخطوات وجميع عناصر القائمة قبل الحفظ." };
  }
  if (text("title").length > 120 || text("description").length > 500 || text("note").length > 500) {
    return { ok: false as const, error: "اختصر النصوص الطويلة ثم حاول الحفظ مرة أخرى." };
  }
  const { error } = await supabase.from("custom_order_content").upsert({
    id: 1,
    eyebrow: text("eyebrow", current?.eyebrow ?? "تصنيع حسب فكرتك"),
    title: text("title", current?.title ?? "حوّل فكرتك إلى قطعة مطبوعة ثلاثيًا"),
    description: text("description", current?.description ?? ""),
    whatsapp_message: text("whatsapp_message", current?.whatsapp_message ?? "مرحبًا، أريد طلب طباعة ثلاثية الأبعاد مخصّصة."),
    response_time: text("response_time", current?.response_time ?? "نراجع التفاصيل ونرد عليك بأقرب وقت ممكن."),
    process_title: text("process_title", current?.process_title ?? "كيف يتم طلبك؟"),
    process_description: text("process_description", current?.process_description ?? ""),
    steps,
    materials_title: text("materials_title", current?.materials_title ?? "ما الذي يمكنك إرساله؟"),
    materials_description: text("materials_description", current?.materials_description ?? ""),
    materials,
    note: text("note", current?.note ?? ""),
    updated_at: new Date().toISOString(),
  });
  if (error) {
    console.error("Custom order content save failed", { error });
    return { ok: false as const, error: "تعذر حفظ محتوى الطلب المخصص. طبّق migration المحتوى ثم حاول مرة أخرى." };
  }
  revalidatePath("/custom-order");
  revalidatePath("/admin/custom-order");
  refreshPublicStorefrontData();
  return { ok: true as const };
}

export async function saveHomepageSlide(formData: FormData) {
  await requireAdmin();
  const supabase = await createServerSupabase();
  const id = String(formData.get("id") ?? "").trim();
  const title = String(formData.get("title") ?? "").trim();
  const description = String(formData.get("description") ?? "").trim();
  const rawHref = String(formData.get("href") ?? "").trim();
  const isPublished = formData.get("is_published") === "on";
  if (title.length > 120) return { ok: false as const, error: "اجعل عنوان الشريحة أقصر من 120 حرفًا." };
  if (description.length > 240) return { ok: false as const, error: "اجعل وصف الشريحة أقصر من 240 حرفًا." };
  if (rawHref.length > 500 || (rawHref && !rawHref.startsWith("/") && !/^https:\/\//i.test(rawHref)) || rawHref.startsWith("//")) {
    return { ok: false as const, error: "الرابط الاختياري يجب أن يكون رابطًا داخليًا أو يبدأ بـ https://." };
  }
  const { data: slides, error: listError } = await supabase.from("homepage_slides").select("id, image_path, sort_order").order("sort_order");
  if (listError) {
    console.error("Homepage slide list could not be loaded", { error: listError });
    return { ok: false as const, error: "تعذر تحميل الشرائح. تأكد من تشغيل تحديث قاعدة البيانات ثم حاول مجددًا." };
  }
  if (slides.length > 8) return { ok: false as const, error: "تجاوز عدد الشرائح الحد المسموح. تواصل مع مسؤول النظام." };
  const current = id ? slides.find((slide) => slide.id === id) : null;
  if (id && !current) return { ok: false as const, error: "لم نعثر على الشريحة. حدّث الصفحة وحاول مجددًا." };
  if (!id && slides.length >= 8) return { ok: false as const, error: "وصلت إلى الحد الأقصى وهو 8 شرائح." };
  const imageValue = formData.get("slide_image");
  const imageFile = imageValue instanceof File && imageValue.size > 0 ? imageValue : null;
  let uploadedPath: string | null = null;
  if (imageFile) {
    const metadataError = validateProductImageMetadata(imageFile);
    if (metadataError) return { ok: false as const, error: metadataError };
    const bytes = new Uint8Array(await imageFile.arrayBuffer());
    if (!hasValidProductImageSignature(imageFile.type, bytes)) {
      return { ok: false as const, error: "محتوى الملف لا يطابق صورة صالحة. اختر JPG أو PNG أو WebP." };
    }
    uploadedPath = `homepage/${crypto.randomUUID()}.${productImageExtension(imageFile.type)}`;
    const { error: uploadError } = await supabase.storage.from("store-assets").upload(uploadedPath, Buffer.from(bytes), { contentType: imageFile.type, cacheControl: PUBLIC_MEDIA_CACHE_CONTROL, upsert: false });
    if (uploadError) {
      console.error("Homepage slide image upload failed", { error: uploadError });
      return { ok: false as const, error: "تعذر رفع صورة الشريحة. تحقق من الاتصال وحاول مرة أخرى." };
    }
  }
  const imagePath = uploadedPath ?? current?.image_path ?? null;
  if (isPublished && !imagePath) {
    return { ok: false as const, error: "أضف صورة للشريحة قبل نشرها." };
  }
  const payload = {
    title,
    description,
    image_alt: "",
    href: rawHref || null,
    image_path: imagePath,
    is_published: isPublished,
    updated_at: new Date().toISOString(),
  };
  const { data: saved, error: saveError } = id
    ? await supabase.from("homepage_slides").update(payload).eq("id", id).select("id").maybeSingle()
    : await supabase.from("homepage_slides").insert({ ...payload, sort_order: slides.length }).select("id").maybeSingle();
  if (saveError || !saved) {
    if (uploadedPath) {
      const { error: cleanupError } = await supabase.storage.from("store-assets").remove([uploadedPath]);
      if (cleanupError) console.error("Could not clean up unlinked homepage slide image", { path: uploadedPath, error: cleanupError });
    }
    console.error("Homepage slide save failed", { error: saveError });
    return { ok: false as const, error: "تعذر حفظ الشريحة. تحقق من البيانات وحاول مرة أخرى." };
  }
  if (uploadedPath && current?.image_path) {
    const { error: cleanupError } = await supabase.storage.from("store-assets").remove([current.image_path]);
    if (cleanupError) console.error("Could not remove replaced homepage slide image", { path: current.image_path, error: cleanupError });
  }
  revalidatePath("/");
  revalidatePath("/admin/homepage-slides");
  refreshPublicStorefrontData();
  return { ok: true as const, id: saved.id };
}

export async function reorderHomepageSlides(formData: FormData) {
  await requireAdmin();
  let ids: unknown;
  try { ids = JSON.parse(String(formData.get("slide_ids") ?? "")); } catch { return { ok: false as const, error: "تعذر قراءة ترتيب الشرائح." }; }
  if (!Array.isArray(ids) || ids.length > 8 || ids.some((value) => typeof value !== "string")) {
    return { ok: false as const, error: "ترتيب الشرائح غير صالح." };
  }
  const supabase = await createServerSupabase();
  const { error } = await supabase.rpc("admin_reorder_homepage_slides", { p_slide_ids: ids });
  if (error) {
    console.error("Homepage slide reorder failed", { error });
    return { ok: false as const, error: "تعذر تحديث الترتيب. حدّث الصفحة ثم حاول مرة أخرى." };
  }
  revalidatePath("/");
  revalidatePath("/admin/homepage-slides");
  refreshPublicStorefrontData();
  return { ok: true as const };
}

export async function deleteHomepageSlide(id: string) {
  await requireAdmin();
  const supabase = await createServerSupabase();
  const { data: slide, error: loadError } = await supabase.from("homepage_slides").select("id, image_path").eq("id", id).maybeSingle();
  if (loadError || !slide) return { ok: false as const, error: "لم نعثر على الشريحة. حدّث الصفحة وحاول مجددًا." };
  const { error } = await supabase.from("homepage_slides").delete().eq("id", id);
  if (error) {
    console.error("Homepage slide delete failed", { error });
    return { ok: false as const, error: "تعذر حذف الشريحة. حاول مرة أخرى." };
  }
  const { data: remaining } = await supabase.from("homepage_slides").select("id").order("sort_order");
  const { error: reorderError } = await supabase.rpc("admin_reorder_homepage_slides", { p_slide_ids: (remaining ?? []).map((row) => row.id) });
  if (reorderError) console.error("Homepage slides could not be compacted after deletion", { error: reorderError });
  if (slide.image_path) {
    const { error: storageError } = await supabase.storage.from("store-assets").remove([slide.image_path]);
    if (storageError) console.error("Homepage slide deleted but its image cleanup failed", { path: slide.image_path, error: storageError });
  }
  revalidatePath("/");
  revalidatePath("/admin/homepage-slides");
  refreshPublicStorefrontData();
  return { ok: true as const };
}

export async function saveContactSettings(formData: FormData) {
  await requireAdmin();
  const supabase = await createServerSupabase();
  const whatsappMessage = String(formData.get("whatsapp_message") ?? "").trim();
  if (whatsappMessage.length > 500) return { ok: false as const, error: "رسالة واتساب العامة يجب ألا تتجاوز 500 حرف" };
  const { error } = await supabase.from("contact_settings").upsert({
    id: 1,
    phone: String(formData.get("phone") ?? "") || null,
    whatsapp: String(formData.get("whatsapp") ?? "") || null,
    whatsapp_message: whatsappMessage || "السلام عليكم، أريد الاستفسار عن منتجاتكم.",
    instagram: String(formData.get("instagram") ?? "") || null,
    email: String(formData.get("email") ?? "") || null,
    updated_at: new Date().toISOString(),
  });
  if (error) return { ok: false as const, error: "تعذر حفظ معلومات التواصل" };
  revalidatePath("/");
  revalidatePath("/admin/contact-information");
  refreshPublicStorefrontData();
  return { ok: true as const };
}

export async function saveLegalPage(formData: FormData) {
  await requireAdmin();
  const supabase = await createServerSupabase();
  const { error } = await supabase.from("legal_pages").upsert({
    slug: String(formData.get("slug")),
    title: String(formData.get("title")),
    body: String(formData.get("body")),
    updated_at: new Date().toISOString(),
  });
  if (error) return { ok: false as const, error: "تعذر حفظ الصفحة القانونية" };
  revalidatePath("/admin/legal-pages");
  refreshPublicStorefrontData();
  return { ok: true as const };
}
