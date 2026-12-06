#!/usr/bin/env bash
set -euo pipefail
cd /app

git apply - <<'BENCHFORGE_PATCH_EOF'
diff --git a/packages/zod/src/v4/classic/coerce.ts b/packages/zod/src/v4/classic/coerce.ts
index cc400e0..741c0ca 100644
--- a/packages/zod/src/v4/classic/coerce.ts
+++ b/packages/zod/src/v4/classic/coerce.ts
@@ -11,6 +11,25 @@ export function number<T = unknown>(params?: string | core.$ZodNumberParams): Zo
   return core._coercedNumber(schemas.ZodNumber, params) as ZodCoercedNumber<T>;
 }
 
+export interface ZodFiniteNumberParams extends core.$ZodNumberParams {
+  min?: number;
+  max?: number;
+}
+
+export function finiteNumber<T = unknown>(params?: string | ZodFiniteNumberParams): ZodCoercedNumber<T> {
+  let schema = core._coercedNumber(schemas.ZodNumber, params) as ZodCoercedNumber<T>;
+  schema = schema.finite() as ZodCoercedNumber<T>;
+  if (typeof params === "object" && params !== null) {
+    if (params.min !== undefined) {
+      schema = schema.min(params.min) as ZodCoercedNumber<T>;
+    }
+    if (params.max !== undefined) {
+      schema = schema.max(params.max) as ZodCoercedNumber<T>;
+    }
+  }
+  return schema;
+}
+
 export interface ZodCoercedBoolean<T = unknown> extends schemas._ZodBoolean<core.$ZodBooleanInternals<T>> {}
 export function boolean<T = unknown>(params?: string | core.$ZodBooleanParams): ZodCoercedBoolean<T> {
   return core._coercedBoolean(schemas.ZodBoolean, params) as ZodCoercedBoolean<T>;
BENCHFORGE_PATCH_EOF
