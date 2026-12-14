import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { updateTag } from "next/cache";
import { createServerSupabase } from "@/lib/supabase/server";
import { STOREFRONT_PRODUCTS_CACHE_TAG, STOREFRONT_PUBLIC_CACHE_TAG } from "@/lib/queries/public-cache";

export const PUBLIC_MEDIA_CACHE_CONTROL = "31536000";

export function refreshPublicStorefrontData() { updateTag(STOREFRONT_PUBLIC_CACHE_TAG); }
export function refreshPublicProductData() { updateTag(STOREFRONT_PRODUCTS_CACHE_TAG); }

export async function isImageReferencedByHistoricalOrder(supabase: SupabaseClient, productId: string, storagePath: string) {
  const { data: items, error } = await supabase.from("order_items").select("snapshot").eq("product_id", productId);
  if (error) { console.error("Could not verify historical product image references", { productId, storagePath, error }); return true; }
  return (items ?? []).some((item) => { const snapshot = item.snapshot as { image?: unknown } | null; return snapshot?.image === storagePath; });
}

export function isStorageObjectPath(path: unknown): path is string {
  return typeof path === "string" && path.length > 0 && !path.startsWith("/") && !/^https?:\/\//i.test(path) && !path.includes("..");
}

export async function restoreSingleDefault(supabase: Awaited<ReturnType<typeof createServerSupabase>>, table: string, defaultId: string | null) {
  const { error: clearError } = await supabase.from(table).update({ is_default: false }).eq("is_default", true);
  if (clearError) console.error("Could not clear default flags during recovery", { table, error: clearError });
  if (!defaultId) return;
  const { error } = await supabase.from(table).update({ is_default: true }).eq("id", defaultId);
  if (error) console.error("Could not restore the previous default option", { table, defaultId, error });
}
