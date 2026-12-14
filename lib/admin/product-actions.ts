"use server";

import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth/admin";
import { createServerSupabase } from "@/lib/supabase/server";
import { hasValidProductImageSignature, parseProductForm, productImageExtension, validateProductImageMetadata } from "@/lib/validation/product";
import { isImageReferencedByHistoricalOrder, refreshPublicProductData } from "@/lib/admin/action-helpers";

type ProductActionState =
  | { ok: true; productId: string; created: boolean }
  | { ok: false; error: string; fieldErrors?: import("@/lib/validation/product").ProductFieldErrors };

export async function createProductImageUploadUrl(mimeType: string, size: number) {
  try {
    const { user } = await requireAdmin();
    const metadataError = validateProductImageMetadata({ type: mimeType, size });
    if (metadataError) return { ok: false as const, error: metadataError };
    const path = `product-uploads/${user.id}/${crypto.randomUUID()}.${productImageExtension(mimeType)}`;
    const supabase = await createServerSupabase();
    const { data, error } = await supabase.storage.from("product-images").createSignedUploadUrl(path);
    if (error || !data?.token) {
      console.error("Product image upload URL creation failed", { error });
      return { ok: false as const, error: "تعذر تجهيز رفع الصورة. تحقق من الاتصال ثم حاول مرة أخرى." };
    }
    return { ok: true as const, path, token: data.token };
  } catch (error) {
    const digest = (error as { digest?: string } | null)?.digest;
    if (digest?.startsWith("NEXT_REDIRECT")) throw error;
    console.error("Product image upload URL creation threw", { error });
    return { ok: false as const, error: "تعذر تجهيز رفع الصورة. تحقق من الاتصال ثم حاول مرة أخرى." };
  }
}

export async function discardProductImageUpload(path: string) {
  try {
    const { user } = await requireAdmin();
    const prefix = `product-uploads/${user.id}/`;
    if (!path.startsWith(prefix) || !/^[a-f0-9-]{36}\.(?:jpg|png|webp)$/i.test(path.slice(prefix.length))) {
      return { ok: false as const };
    }
    const supabase = await createServerSupabase();
    const { data: references, error: referenceError } = await supabase.from("product_images").select("id").eq("storage_path", path).limit(1);
    if (referenceError || references?.length) return { ok: false as const };
    const { error } = await supabase.storage.from("product-images").remove([path]);
    if (error) console.error("Temporary product image cleanup failed", { path, error });
    return { ok: !error } as const;
  } catch (error) {
    const digest = (error as { digest?: string } | null)?.digest;
    if (digest?.startsWith("NEXT_REDIRECT")) throw error;
    console.error("Temporary product image cleanup threw", { error });
    return { ok: false as const };
  }
}

export async function upsertProduct(_previousState: ProductActionState | null, formData: FormData): Promise<ProductActionState> {
  const admin = await requireAdmin();
  try {
  const id = String(formData.get("id") ?? "");
  const parsed = parseProductForm(formData);
  if (!parsed.success) return { ok: false, error: "راجع الحقول المحددة ثم حاول الحفظ مرة أخرى.", fieldErrors: parsed.fieldErrors };
  const data = parsed.data;
  const uploadedImagePath = String(formData.get("uploaded_product_image_path") ?? "").trim();
  const suppliedFiles = [...formData.getAll("product_image"), ...formData.getAll("product_images")];
  if (suppliedFiles.some((value) => value instanceof File && value.size > 0)) {
    return { ok: false, error: "تعذر إرسال ملف الصورة بالطريقة الجديدة. حدّث الصفحة ثم حاول مرة أخرى.", fieldErrors: { image: "أعد اختيار الصورة بعد تحديث الصفحة." } };
  }
  if (uploadedImagePath) {
    const prefix = `product-uploads/${admin.user.id}/`;
    if (!uploadedImagePath.startsWith(prefix) || !/^[a-f0-9-]{36}\.(?:jpg|png|webp)$/i.test(uploadedImagePath.slice(prefix.length))) {
      return { ok: false, error: "مسار الصورة غير صالح. اختر الصورة مجددًا.", fieldErrors: { image: "أعد اختيار الصورة." } };
    }
  }

  const supabase = await createServerSupabase();
  let uploadedImageMimeType: string | null = null;
  if (uploadedImagePath) {
    const { data: storedImage, error } = await supabase.storage.from("product-images").download(uploadedImagePath);
    if (error || !storedImage) {
      console.error("Uploaded product image could not be verified", { error });
      return { ok: false, error: "لم يكتمل رفع الصورة. حاول الحفظ مرة أخرى لإعادة الرفع.", fieldErrors: { image: "تعذر التحقق من الصورة المرفوعة." } };
    }
    uploadedImageMimeType = uploadedImagePath.endsWith(".jpg") ? "image/jpeg" : uploadedImagePath.endsWith(".png") ? "image/png" : "image/webp";
    if (validateProductImageMetadata({ type: uploadedImageMimeType, size: storedImage.size })) {
      return { ok: false, error: "الصورة المرفوعة تتجاوز الحجم المسموح أو صيغتها غير مدعومة.", fieldErrors: { image: "اختر صورة أصغر بصيغة JPG أو PNG أو WebP." } };
    }
    if (!hasValidProductImageSignature(uploadedImageMimeType, new Uint8Array(await storedImage.arrayBuffer()))) {
      return { ok: false, error: "محتوى الملف لا يطابق صيغة الصورة. اختر صورة صالحة.", fieldErrors: { image: "الملف ليس صورة صالحة." } };
    }
  }
  let existingImage: { id: string; storage_path: string; is_main: boolean } | null = null;
  if (id) {
    const { data: product, error } = await supabase.from("products").select("id, slug").eq("id", id).maybeSingle();
    if (error || !product) return { ok: false, error: "تعذر العثور على المنتج. حدّث الصفحة وحاول مرة أخرى." };
    const { data: images, error: imageError } = await supabase.from("product_images").select("id, storage_path, is_main").eq("product_id", id).order("is_main", { ascending: false }).order("created_at").limit(1);
    if (imageError) {
      console.error("Could not load product image before update", { productId: id, error: imageError });
      return { ok: false, error: "تعذر تحميل صورة المنتج. حاول مرة أخرى." };
    }
    existingImage = images?.[0] ?? null;
  }
  if (data.isActive && !uploadedImagePath && !existingImage) return { ok: false, error: "أضف صورة للمنتج قبل نشره.", fieldErrors: { image: "الصورة مطلوبة للمنتج المنشور." } };
  if (id && data.isActive && !uploadedImagePath && existingImage && !existingImage.is_main) {
    const { error } = await supabase.from("product_images").update({ is_main: true, sort_order: 0 }).eq("id", existingImage.id).eq("product_id", id);
    if (error) {
      console.error("Could not promote legacy product image to the current image", { productId: id, error });
      return { ok: false, error: "تعذر اعتماد صورة المنتج للنشر. أعد المحاولة أو تواصل مع الدعم." };
    }
  }

  const slug = id ? String(formData.get("current_slug") ?? "") : `product-${crypto.randomUUID().slice(0, 8)}`;
  if (id && !slug) return { ok: false, error: "تعذر تحديد رابط المنتج الحالي. أعد فتح الصفحة وحاول مرة أخرى." };
  const payload = {
    name: data.name, slug, description: data.description,
    base_price_old_yer: data.basePriceOldYer, discount_percent: data.discountPercent,
    is_active: data.isActive, is_featured: data.isActive && data.isFeatured,
    specifications: data.specifications, seo_title: data.seoTitle, seo_description: data.seoDescription,
    updated_at: new Date().toISOString(),
  };
  let productId = id;
  let created = false;
  if (id) {
    const { error } = await supabase.from("products").update(payload).eq("id", id);
    if (error) {
      console.error("Product update failed", { productId: id, error });
      return { ok: false, error: error.code === "23505" ? "اسم الرابط مستخدم بالفعل. أعد فتح المنتج أو تواصل مع الدعم." : "تعذر حفظ التعديلات. تحقق من اتصالك وحاول مرة أخرى." };
    }
  } else {
    const { data: product, error } = await supabase.from("products").insert({ ...payload, category_id: data.categoryIds[0] }).select("id").single();
    if (error || !product) {
      console.error("Product creation failed", { error });
      return { ok: false, error: error?.code === "23503" ? "التصنيف لم يعد متاحًا. اختر تصنيفًا آخر." : error?.code === "23505" ? "تعذر إنشاء رابط فريد للمنتج. حاول مرة أخرى." : "تعذر إنشاء المنتج. تحقق من اتصالك وصلاحيات الحساب ثم حاول مرة أخرى." };
    }
    productId = product.id;
    created = true;
  }

  const { error: categoryError } = await supabase.rpc("admin_set_product_categories", {
    p_product_id: productId,
    p_category_ids: data.categoryIds,
  });
  if (categoryError) {
    console.error("Product category update failed", { productId, error: categoryError });
    if (created) await supabase.from("products").delete().eq("id", productId);
    if (uploadedImagePath) await supabase.storage.from("product-images").remove([uploadedImagePath]);
    return { ok: false, error: "تعذر حفظ تصنيفات المنتج. تأكد من تحديث قاعدة البيانات ثم حاول مرة أخرى.", fieldErrors: { category_ids: "لم يتم حفظ التصنيفات." } };
  }

  if (uploadedImagePath && uploadedImageMimeType) {
    const path = uploadedImagePath;
    let imageWriteError: { message: string; code?: string } | null = null;
    if (existingImage) {
      const { error } = await supabase.from("product_images").update({ storage_path: path, is_main: true, sort_order: 0 }).eq("id", existingImage.id).eq("product_id", productId);
      imageWriteError = error;
    } else {
      const { error } = await supabase.from("product_images").insert({ product_id: productId, storage_path: path, is_main: true, sort_order: 0, alt_text: null });
      imageWriteError = error;
    }
    if (imageWriteError) {
      console.error("Product image record write failed", { productId, error: imageWriteError });
      if (created) await supabase.from("products").delete().eq("id", productId);
      return { ok: false, error: "تم حفظ بيانات المنتج لكن تعذر ربط الصورة. أعد المحاولة أو تواصل مع الدعم.", fieldErrors: { image: "تعذر ربط الصورة بالمنتج." } };
    }
    if (existingImage && existingImage.storage_path !== path && !existingImage.storage_path.startsWith("/") && !/^https?:\/\//i.test(existingImage.storage_path) && !(await isImageReferencedByHistoricalOrder(supabase, productId, existingImage.storage_path))) {
      const { error } = await supabase.storage.from("product-images").remove([existingImage.storage_path]);
      if (error) console.error("Old product image cleanup failed", { productId, error });
    }
  }
  revalidatePath(`/admin/products/${productId}`);
  revalidatePath("/admin/products");
  revalidatePath("/products");
  revalidatePath("/");
  revalidatePath("/products/[slug]", "page");
  refreshPublicProductData();
  return { ok: true, productId, created };
  } catch (error) {
    const digest = (error as { digest?: string } | null)?.digest;
    if (digest?.startsWith("NEXT_REDIRECT")) throw error;
    console.error("Product save action threw", { productId: String(formData.get("id") ?? "new"), error });
    return { ok: false, error: "حدث خطأ مؤقت أثناء حفظ المنتج. بياناتك ما زالت في النموذج؛ حاول مرة أخرى." };
  }
}

export async function deactivateProduct(id: string) {
  await requireAdmin();
  const supabase = await createServerSupabase();
  await supabase.from("products").update({ is_active: false }).eq("id", id);
  revalidatePath("/admin/products");
  revalidatePath("/products");
  revalidatePath("/");
  revalidatePath("/products/[slug]", "page");
  refreshPublicProductData();
  return { ok: true as const };
}

export async function toggleProductPublication(id: string, currentlyActive: boolean) {
  await requireAdmin();
  const supabase = await createServerSupabase();
  if (!currentlyActive) {
    const { count } = await supabase.from("product_images").select("id", { count: "exact", head: true }).eq("product_id", id).eq("is_main", true);
    if (count !== 1) return { ok: false as const, error: "أضف صورة للمنتج من صفحة التعديل قبل نشره." };
  }
  const { error } = await supabase.from("products").update({ is_active: !currentlyActive, is_featured: currentlyActive ? false : undefined, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) return { ok: false as const, error: `تعذر ${currentlyActive ? "إيقاف نشر" : "إعادة نشر"} المنتج.` };
  revalidatePath("/admin/products");
  revalidatePath(`/admin/products/${id}`);
  revalidatePath("/products");
  revalidatePath("/");
  revalidatePath("/products/[slug]", "page");
  refreshPublicProductData();
  return { ok: true as const };
}

export async function loadMoreAdminProducts(
  filters: { q?: string; category?: string; status?: string; sort?: string; featured?: string },
  offset: number,
) {
  await requireAdmin();
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
    return { ok: false as const, error: "تعذر متابعة تحميل المنتجات. حدّث الصفحة وحاول مرة أخرى." };
  }
  const supabase = await createServerSupabase();
  const relation = filters.category ? "product_categories!inner" : "product_categories";
  let query = supabase.from("products").select(
    `id, name, slug, base_price_old_yer, discount_percent, is_active, is_featured, created_at, updated_at, ${relation}(category_id, categories(name)), product_images(storage_path, is_main)`,
  );
  const searchTerm = filters.q?.replace(/[%_]/g, " ").trim();
  if (searchTerm) query = query.ilike("name", `%${searchTerm}%`);
  if (filters.status === "active") query = query.eq("is_active", true);
  if (filters.status === "inactive") query = query.eq("is_active", false);
  if (filters.featured === "1") query = query.eq("is_featured", true);
  if (filters.category) query = query.eq("product_categories.category_id", filters.category);
  const orderColumn = filters.sort === "name" ? "name" : filters.sort === "price" || filters.sort === "price_desc" ? "base_price_old_yer" : "created_at";
  const { data, error } = await query
    .order(orderColumn, { ascending: filters.sort === "name" || filters.sort === "price" })
    .order("id", { ascending: true })
    .range(offset, offset + 9);
  if (error) {
    console.error("Admin product batch could not be loaded", { offset, error });
    return { ok: false as const, error: "تعذر تحميل المنتجات الإضافية. تحقق من الاتصال ثم حاول مرة أخرى." };
  }
  return { ok: true as const, products: data ?? [] };
}

export async function deleteProduct(id: string) {
  await requireAdmin();
  const supabase = await createServerSupabase();
  const { data: product } = await supabase
    .from("products")
    .select("id, slug")
    .eq("id", id)
    .maybeSingle();
  if (!product) return { ok: false as const, error: "المنتج غير موجود" };

  const { data: images } = await supabase
    .from("product_images")
    .select("storage_path")
    .eq("product_id", id);
  const { error } = await supabase.from("products").delete().eq("id", id);
  if (error) return { ok: false as const, error: "تعذر حذف المنتج" };

  const paths = (images ?? []).map((image) => image.storage_path).filter(Boolean);
  const removablePaths: string[] = [];
  for (const path of paths) {
    if (!path.startsWith("/") && !/^https?:\/\//i.test(path) && !(await isImageReferencedByHistoricalOrder(supabase, id, path))) {
      removablePaths.push(path);
    }
  }
  if (removablePaths.length > 0) await supabase.storage.from("product-images").remove(removablePaths);
  revalidatePath("/products");
  revalidatePath("/");
  revalidatePath(`/products/${product.slug}`);
  refreshPublicProductData();
  return { ok: true as const };
}
