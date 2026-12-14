"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireAdmin } from "@/lib/auth/admin";
import { createServerSupabase } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import { canTransition } from "@/lib/orders/transitions";
import { whatsappNumber } from "@/lib/formatting/whatsapp";
import { isStorageObjectPath } from "@/lib/admin/action-helpers";

export async function updateOrderStatus(orderId: string, toStatus: string, note?: string) {
  const admin = await requireAdmin();
  const supabase = await createServerSupabase();
  const { data: order } = await supabase.from("orders").select("*").eq("id", orderId).single();
  if (!order) return { ok: false as const, error: "الطلب غير موجود" };
  if (toStatus === "completed") {
    return { ok: false as const, error: "استخدم إجراء تأكيد التسليم لتسجيل التسليم والتحصيل بأمان." };
  }
  if (!canTransition(order.order_status, toStatus)) {
    return { ok: false as const, error: "انتقال الحالة غير مسموح" };
  }
  if (toStatus === "in_production" && order.payment_status !== "proof_approved") {
    return { ok: false as const, error: "اعتمد إثبات العربون أولًا؛ سيبدأ التجهيز تلقائيًا بعد الاعتماد." };
  }
  const { error: updateError } = await supabase
    .from("orders")
    .update({ order_status: toStatus, updated_at: new Date().toISOString() })
    .eq("id", orderId);
  if (updateError) {
    console.error("Order status update failed", { orderId, toStatus, error: updateError });
    return { ok: false as const, error: "تعذر تحديث حالة الطلب. حدّث الصفحة ثم حاول مرة أخرى." };
  }
  const { error: historyError } = await supabase.from("order_status_history").insert({
    order_id: orderId,
    from_status: order.order_status,
    to_status: toStatus,
    changed_by: admin.user.id,
    note: note ?? null,
  });
  if (historyError) console.error("Order status history could not be recorded", { orderId, toStatus, error: historyError });
  revalidatePath("/admin/orders");
  revalidatePath(`/admin/orders/${orderId}`);
  return { ok: true as const };
}

export async function deleteTerminalOrder(orderId: string) {
  await requireAdmin();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId)) {
    return { ok: false as const, error: "رقم الطلب غير صالح." };
  }

  const supabase = createServiceClient();
  const { data: order, error: orderError } = await supabase
    .from("orders")
    .select("id, order_status")
    .eq("id", orderId)
    .maybeSingle();
  if (orderError || !order) return { ok: false as const, error: "تعذر العثور على الطلب. حدّث الصفحة وحاول مجددًا." };
  if (order.order_status !== "completed" && order.order_status !== "cancelled") {
    return { ok: false as const, error: "يمكن حذف الطلبات المكتملة أو الملغاة فقط." };
  }

  const { data: orderItems, error: itemsError } = await supabase
    .from("order_items")
    .select("snapshot")
    .eq("order_id", orderId);
  if (itemsError || !orderItems) {
    console.error("Order items could not be loaded before deletion", { orderId, error: itemsError });
    return { ok: false as const, error: "تعذر التحقق من صور منتجات الطلب؛ لم يُحذف الطلب." };
  }
  const historicalImagePaths = [...new Set(orderItems.flatMap((item) => {
    const snapshot = item.snapshot as { image?: unknown } | null;
    return isStorageObjectPath(snapshot?.image) ? [snapshot.image] : [];
  }))];

  const { data: proofs, error: proofsError } = await supabase
    .from("payment_proofs")
    .select("storage_path")
    .eq("order_id", orderId);
  if (proofsError) {
    console.error("Order payment proofs could not be loaded before deletion", { orderId, error: proofsError });
    return { ok: false as const, error: "تعذر التحقق من ملفات إثبات الدفع؛ لم يُحذف الطلب." };
  }

  const paths = [...new Set((proofs ?? []).map((proof) => proof.storage_path).filter(Boolean))];
  if (paths.length > 0) {
    const { error: storageError } = await supabase.storage.from("payment-proofs").remove(paths);
    if (storageError) {
      console.error("Order payment proof files could not be removed", { orderId, error: storageError });
      return { ok: false as const, error: "تعذر حذف ملفات إثبات الدفع؛ لم يُحذف سجل الطلب." };
    }
  }

  const { data: deletedOrder, error: deleteError } = await supabase
    .from("orders")
    .delete()
    .eq("id", orderId)
    .in("order_status", ["completed", "cancelled"])
    .select("id")
    .maybeSingle();
  if (deleteError || !deletedOrder) {
    console.error("Order deletion failed after proof file cleanup", { orderId, error: deleteError });
    return { ok: false as const, error: "تعذر حذف سجل الطلب بعد تنظيف ملفات الإثبات. حدّث الصفحة وحاول مجددًا." };
  }

  let imageCleanupFailed = false;
  for (const path of historicalImagePaths) {
    const [{ data: productImage, error: productImageError }, { data: otherOrderItem, error: otherOrderItemError }] = await Promise.all([
      supabase.from("product_images").select("id").eq("storage_path", path).limit(1).maybeSingle(),
      supabase.from("order_items").select("id").contains("snapshot", { image: path }).limit(1).maybeSingle(),
    ]);
    if (productImageError || otherOrderItemError) {
      imageCleanupFailed = true;
      console.error("Historical product image references could not be checked", { orderId, path, productImageError, otherOrderItemError });
      continue;
    }
    if (productImage || otherOrderItem) continue;

    const { error: imageDeleteError } = await supabase.storage.from("product-images").remove([path]);
    if (imageDeleteError) {
      imageCleanupFailed = true;
      console.error("Unreferenced historical product image could not be removed", { orderId, path, error: imageDeleteError });
    }
  }

  revalidatePath("/admin/orders");
  revalidatePath("/admin");
  return {
    ok: true as const,
    warning: imageCleanupFailed ? "حُذف الطلب، لكن تعذر حذف بعض صور المنتجات القديمة. راجع سجل الخادم." : undefined,
  };
}

export async function completeOrderDelivery(orderId: string) {
  await requireAdmin();
  const supabase = await createServerSupabase();
  const { error } = await supabase.rpc("admin_complete_order_delivery", { p_order_id: orderId });
  if (error) {
    console.error("Order delivery and balance collection could not be recorded", { orderId, error });
    if (error.code === "PGRST202" || error.code === "PGRST204") {
      return { ok: false as const, error: "تأكيد التسليم والتحصيل غير مفعّل في قاعدة البيانات بعد. شغّل تحديث قاعدة البيانات المطلوب ثم حاول مجددًا." };
    }
    if (error.message.includes("order is not in production")) return { ok: false as const, error: "لا يمكن إكمال الطلب قبل اعتماد إثبات العربون وبدء التجهيز." };
    if (error.message.includes("deposit proof is not approved")) return { ok: false as const, error: "اعتمد إثبات العربون أولًا قبل تسجيل تحصيل المتبقي." };
    if (error.message.includes("no tracked balance")) return { ok: false as const, error: "لا يوجد مبلغ متبقٍ مستحق للتسجيل في هذا الطلب." };
    if (error.message.includes("order not found")) return { ok: false as const, error: "الطلب غير موجود. حدّث الصفحة وتحقق منه." };
    return { ok: false as const, error: "تعذر تأكيد التسليم. حدّث الصفحة وتحقق من حالة الطلب ثم حاول مجددًا." };
  }
  revalidatePath("/admin");
  revalidatePath("/admin/orders");
  revalidatePath(`/admin/orders/${orderId}`);
  return { ok: true as const };
}

export async function reviewProof(proofId: string, decision: "approved" | "rejected", reason?: string, sendWhatsApp = false, customerMessage?: string) {
  await requireAdmin();
  const supabase = await createServerSupabase();
  const { data: proof, error: proofLoadError } = await supabase.from("payment_proofs").select("order_id, orders(customer_name, customer_phone, reference)").eq("id", proofId).maybeSingle();
  if (proofLoadError || !proof) return { ok: false as const, error: "تعذر العثور على إثبات الدفع. حدّث الصفحة وحاول مرة أخرى." };
  const { error } = await supabase.rpc("admin_review_order_payment_proof", {
    p_proof_id: proofId,
    p_decision: decision,
    p_reason: decision === "rejected" ? reason?.trim() ?? "" : null,
  });
  if (error) {
    console.error("Payment proof review failed", { proofId, decision, error });
    if (error.message.includes("proof already reviewed")) return { ok: false as const, error: "تمت مراجعة هذا الإثبات بالفعل. حدّث الصفحة للاطلاع على الحالة الجديدة." };
    if (error.message.includes("order is closed")) return { ok: false as const, error: "لا يمكن اعتماد إثبات طلب مكتمل أو ملغي." };
    if (error.message.includes("not authorized")) return { ok: false as const, error: "انتهت صلاحية الجلسة أو لا تملك صلاحية مراجعة الإثبات. سجّل الدخول مجددًا." };
    if (error.code === "PGRST202" || error.code === "PGRST204") return { ok: false as const, error: "تحديث قاعدة البيانات المطلوب غير مفعّل بعد. شغّل migration تشغيل الطلبات وإثباتات الدفع ثم أعد المحاولة." };
    return { ok: false as const, error: "تعذر مراجعة الإثبات وتحديث الطلب. لم يُسجّل القرار؛ أعد المحاولة." };
  }
  revalidatePath("/admin");
  revalidatePath("/admin/orders");
  revalidatePath(`/admin/orders/${proof.order_id}`);
  if (sendWhatsApp) {
    const order = Array.isArray(proof.orders) ? proof.orders[0] : proof.orders;
    const phone = order?.customer_phone ? whatsappNumber(String(order.customer_phone)) : "";
    if (phone) {
      const reasonText = reason?.trim().slice(0, 1200) ?? "";
      const customText = customerMessage?.trim().slice(0, 1200) ?? "";
      const message = decision === "rejected"
        ? `السلام عليكم ${order.customer_name}، بخصوص طلبك ${order.reference}: تعذر اعتماد إثبات الدفع.${reasonText ? ` سبب الرفض: ${reasonText}.` : ""} يرجى إعادة إرسال الإثبات حتى نتمكن من متابعة طلبك.`
        : customText || `السلام عليكم ${order.customer_name}، تم اعتماد إثبات العربون لطلبك ${order.reference}، وبدأنا تجهيز الطلب. شكرًا لثقتك بنا.`;
      redirect(`https://wa.me/${phone}?text=${encodeURIComponent(message)}`);
    }
  }
  return { ok: true as const };
}

export async function deletePaymentProof(proofId: string) {
  await requireAdmin();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(proofId)) {
    return { ok: false as const, error: "رقم الإثبات غير صالح." };
  }

  const supabase = await createServerSupabase();
  const { data: proof, error: loadError } = await supabase.from("payment_proofs").select("id, order_id, storage_path, status").eq("id", proofId).maybeSingle();
  if (loadError || !proof) return { ok: false as const, error: "تعذر العثور على الإثبات. حدّث الصفحة وحاول مجددًا." };
  if (proof.status === "pending") return { ok: false as const, error: "لا يمكن حذف إثبات ما زال بانتظار المراجعة." };

  const { error: storageError } = await supabase.storage.from("payment-proofs").remove([proof.storage_path]);
  if (storageError) {
    console.error("Payment proof file deletion failed", { proofId, error: storageError });
    return { ok: false as const, error: "تعذر حذف ملف الإثبات من التخزين؛ لم يُحذف سجل الإثبات." };
  }

  const { data: deletedProof, error: deleteError } = await createServiceClient()
    .from("payment_proofs")
    .delete()
    .eq("id", proofId)
    .in("status", ["approved", "rejected"])
    .select("id")
    .maybeSingle();
  if (deleteError || !deletedProof) {
    console.error("Payment proof record deletion failed", { proofId, error: deleteError });
    return { ok: false as const, error: "حُذف الملف لكن تعذر حذف سجل الإثبات. أعد المحاولة." };
  }

  return { ok: true as const };
}

export async function deletePaymentProofs(formData: FormData) {
  await requireAdmin();
  const proofIds = [...new Set(formData.getAll("proofIds").map((value) => String(value)))];
  if (proofIds.length === 0 || proofIds.length > 500 || proofIds.some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) {
    return { ok: false as const, error: "حدد إثباتات صالحة للحذف (حتى 500 إثبات في المرة الواحدة)." };
  }

  const supabase = await createServerSupabase();
  const serviceSupabase = createServiceClient();
  const { data: proofs, error: loadError } = await supabase
    .from("payment_proofs")
    .select("id, order_id, storage_path, status")
    .in("id", proofIds)
    .in("status", ["approved", "rejected"]);
  if (loadError || !proofs || proofs.length !== proofIds.length) {
    return { ok: false as const, error: "تعذر حذف بعض الإثباتات أو تغيرت حالتها. حدّث الصفحة وحاول مجددًا." };
  }

  const batchSize = 50;
  for (let offset = 0; offset < proofs.length; offset += batchSize) {
    const batch = proofs.slice(offset, offset + batchSize);
    const batchIds = batch.map((proof) => proof.id);
    const { error: storageError } = await supabase.storage.from("payment-proofs").remove(batch.map((proof) => proof.storage_path));
    if (storageError) {
      console.error("Bulk payment proof file deletion failed", { deletedCount: offset, error: storageError });
      return { ok: false as const, error: offset ? `حُذف ${offset} إثباتًا، وتعذر حذف الدفعة التالية. حدّث الصفحة لمراجعة ما تبقى.` : "تعذر حذف ملفات الإثباتات من التخزين؛ لم تُحذف سجلاتها." };
    }

    const { data: deletedProofs, error: deleteError } = await serviceSupabase
      .from("payment_proofs")
      .delete()
      .in("id", batchIds)
      .in("status", ["approved", "rejected"])
      .select("id");
    if (deleteError || deletedProofs?.length !== batchIds.length) {
      console.error("Bulk payment proof record deletion failed", { deletedCount: offset, batchSize: batch.length, error: deleteError });
      return { ok: false as const, error: `تعذر حذف سجلات الدفعة بعد حذف ملفاتها. حدّث الصفحة وتحقق من الإثباتات المتبقية.` };
    }
  }

  return { ok: true as const };
}
