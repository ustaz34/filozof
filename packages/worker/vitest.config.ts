import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./src/index.ts",
      miniflare: {
        compatibilityDate: "2026-01-01",
        compatibilityFlags: ["nodejs_compat"],
        durableObjects: {
          PROJECT_BRAIN: {
            className: "ProjectBrainDO",
            useSQLite: true
          }
        },
        bindings: {
          BRAIN_API_KEY: "test-brain-secret-key",
          DASHBOARD_TOKEN: "test-dashboard-secret-token",
          WAKE_WEBHOOK_ALLOWED_HOSTS: "hooks.allowed.test, *.wildcard.test",
          WAKE_ALLOWED_SECRET: "wake-hmac-test-secret",
          // Short AUTH-frame deadline so the #35 timeout test runs fast
          WS_AUTH_TIMEOUT_MS: "1500"
        }
      }
    })
  ]
});
