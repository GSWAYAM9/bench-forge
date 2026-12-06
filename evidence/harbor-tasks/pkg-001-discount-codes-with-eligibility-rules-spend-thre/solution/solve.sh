#!/usr/bin/env bash
set -euo pipefail
cd /app

git apply - <<'BENCHFORGE_PATCH_EOF'
diff --git a/src/cart.ts b/src/cart.ts
--- a/src/cart.ts
+++ b/src/cart.ts
@@ -1,92 +1,198 @@
 export interface CartItem {
   sku: string;
   name: string;
   category: string;
   unitPriceCents: number;
   quantity: number;
 }
 
+export interface PromoCode {
+  code: string;
+  kind: 'percent' | 'fixed';
+  value: number;
+  minEligibleSubtotalCents?: number;
+  eligibleCategories?: string[];
+  excludedCategories?: string[];
+  maxDiscountCents?: number;
+}
+
+export interface PromoApplyResult {
+  applied: boolean;
+  reason?: string;
+  discountCents: number;
+}
+
 export interface CartSummary {
   subtotalCents: number;
   discountCents: number;
   taxCents: number;
   totalCents: number;
   itemCount: number;
+  appliedPromoCode: string | null;
 }
 
 export class ShoppingCart {
   private items: Map<string, CartItem> = new Map();
   private taxRate: number;
+  private promoRegistry: Map<string, PromoCode> = new Map();
+  private activePromoCode: string | null = null;
 
   constructor(taxRate = 0.08) {
     if (taxRate < 0 || taxRate > 0.5) {
       throw new Error('Tax rate must be between 0 and 0.5');
     }
     this.taxRate = taxRate;
   }
 
+  registerPromoCode(promo: PromoCode): void {
+    const normalized = promo.code.trim().toUpperCase();
+    if (!normalized) {
+      throw new Error('Promo code cannot be empty');
+    }
+    if (promo.kind === 'percent' && (promo.value <= 0 || promo.value > 100)) {
+      throw new Error('Percent discount must be between 1 and 100');
+    }
+    if (promo.kind === 'fixed' && (!Number.isInteger(promo.value) || promo.value <= 0)) {
+      throw new Error('Fixed discount must be a positive integer in cents');
+    }
+    this.promoRegistry.set(normalized, {
+      ...promo,
+      code: normalized,
+      eligibleCategories: promo.eligibleCategories ? [...promo.eligibleCategories] : undefined,
+      excludedCategories: promo.excludedCategories ? [...promo.excludedCategories] : undefined,
+    });
+  }
+
+  applyPromoCode(code: string): PromoApplyResult {
+    const normalized = code.trim().toUpperCase();
+    const promo = this.promoRegistry.get(normalized);
+    if (!promo) {
+      return { applied: false, reason: 'UNKNOWN_CODE', discountCents: this.computeActiveDiscount() };
+    }
+    const evaluation = this.evaluatePromo(promo);
+    if (!evaluation.eligible) {
+      return {
+        applied: false,
+        reason: evaluation.reason,
+        discountCents: this.computeActiveDiscount(),
+      };
+    }
+    this.activePromoCode = normalized;
+    return {
+      applied: true,
+      discountCents: evaluation.discountCents,
+    };
+  }
+
+  removePromoCode(): void {
+    this.activePromoCode = null;
+  }
+
   addItem(item: CartItem): void {
     if (!Number.isInteger(item.unitPriceCents) || item.unitPriceCents < 0) {
       throw new Error('Unit price must be a non-negative integer in cents');
     }
     if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
       throw new Error('Quantity must be a positive integer');
     }
     const existing = this.items.get(item.sku);
     if (existing) {
       existing.quantity += item.quantity;
     } else {
       this.items.set(item.sku, { ...item });
     }
   }
 
   updateQuantity(sku: string, quantity: number): void {
     if (!this.items.has(sku)) {
       throw new Error(`Item ${sku} not found in cart`);
     }
     if (!Number.isInteger(quantity) || quantity < 0) {
       throw new Error('Quantity must be a non-negative integer');
     }
     if (quantity === 0) {
       this.items.delete(sku);
       return;
     }
     const existing = this.items.get(sku)!;
     existing.quantity = quantity;
   }
 
   removeItem(sku: string): boolean {
     return this.items.delete(sku);
   }
 
   getItems(): CartItem[] {
     return Array.from(this.items.values()).map((item) => ({ ...item }));
   }
 
   getSubtotalCents(): number {
     let total = 0;
     for (const item of this.items.values()) {
       total += item.unitPriceCents * item.quantity;
     }
     return total;
   }
 
+  private getEligibleSubtotal(promo: PromoCode): number {
+    let eligible = 0;
+    for (const item of this.items.values()) {
+      if (promo.eligibleCategories && !promo.eligibleCategories.includes(item.category)) {
+        continue;
+      }
+      if (promo.excludedCategories && promo.excludedCategories.includes(item.category)) {
+        continue;
+      }
+      eligible += item.unitPriceCents * item.quantity;
+    }
+    return eligible;
+  }
+
+  private evaluatePromo(promo: PromoCode): { eligible: boolean; reason?: string; discountCents: number } {
+    const eligibleSubtotal = this.getEligibleSubtotal(promo);
+    if (eligibleSubtotal === 0) {
+      return { eligible: false, reason: 'NO_ELIGIBLE_ITEMS', discountCents: 0 };
+    }
+    const threshold = promo.minEligibleSubtotalCents ?? 0;
+    if (eligibleSubtotal < threshold) {
+      return { eligible: false, reason: 'BELOW_MIN_SPEND', discountCents: 0 };
+    }
+    let rawDiscount =
+      promo.kind === 'percent'
+        ? Math.round((eligibleSubtotal * promo.value) / 100)
+        : promo.value;
+    if (promo.maxDiscountCents !== undefined) {
+      rawDiscount = Math.min(rawDiscount, promo.maxDiscountCents);
+    }
+    const clamped = Math.min(rawDiscount, eligibleSubtotal);
+    return { eligible: true, discountCents: clamped };
+  }
+
+  private computeActiveDiscount(): number {
+    if (!this.activePromoCode) return 0;
+    const promo = this.promoRegistry.get(this.activePromoCode);
+    if (!promo) return 0;
+    const result = this.evaluatePromo(promo);
+    return result.eligible ? result.discountCents : 0;
+  }
+
   getSummary(): CartSummary {
     const subtotalCents = this.getSubtotalCents();
-    const discountCents = 0;
+    const discountCents = this.computeActiveDiscount();
     const taxableCents = Math.max(0, subtotalCents - discountCents);
     const taxCents = Math.round(taxableCents * this.taxRate);
     const itemCount = Array.from(this.items.values()).reduce(
       (sum, item) => sum + item.quantity,
       0,
     );
     return {
       subtotalCents,
       discountCents,
       taxCents,
       totalCents: taxableCents + taxCents,
       itemCount,
+      appliedPromoCode: discountCents > 0 ? this.activePromoCode : null,
     };
   }
 }
BENCHFORGE_PATCH_EOF
