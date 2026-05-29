// Flat-config ESLint for meshcore-elmer.
//
// The sibling `@dpup/meshcore-mcp` leans on `tsc --strict` as its only static
// gate; this project adds a thin, type-aware lint pass on top to mechanically
// enforce the two hard rules from the execution plan (§5, §6) that the type
// checker cannot see:
//
//   - **No `Date.now()` in `src/`** — time must come from the injected `Clock`
//     (`SystemClock` in prod, `SimClock` in tests). This is the seam the whole
//     time-domain policy is testable through, so it is lint-enforced, not just
//     documented. Tests may read wall-clock time freely.
//   - **No raw `setTimeout`/`setInterval` in `src/`** — same reason: scheduling
//     goes through the `Clock`.
//
// Beyond that it is the standard typescript-eslint recommended set, matching
// the ESM/TS-strict stack of the sibling repos.

import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["dist/", "node_modules/", "coverage/"],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // The injected-clock rule (plan §4, §5, §6) — src/ only.
    files: ["src/**/*.ts"],
    rules: {
      "no-restricted-properties": [
        "error",
        {
          object: "Date",
          property: "now",
          message:
            "Do not call Date.now() in src/ — take time from the injected Clock (SystemClock in prod, SimClock in tests). See execution plan §4/§5/§6.",
        },
      ],
      "no-restricted-globals": [
        "error",
        {
          name: "setTimeout",
          message:
            "Do not schedule with the global setTimeout in src/ — use Clock.setTimeout so the sim can drive time.",
        },
        {
          name: "setInterval",
          message:
            "Do not schedule with the global setInterval in src/ — use the injected Clock so the sim can drive time.",
        },
      ],
    },
  },
);
