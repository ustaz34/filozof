import { detectSensitiveMemoryContent, say } from "@agent-brain/shared";

/**
 * Server-side secret check for memory writes (#31). Memory is shared with every agent and the
 * dashboard, so a secret must never be stored even if a client skipped its own check.
 *
 * Hook point for the merger: this delegates to the shared package's detector
 * (packages/shared/src/memory-policy.ts detectSensitiveMemoryContent), which the shared-package
 * work extends with more patterns (Stripe, Supabase, AWS, Google, Slack, postgres URLs,
 * KEY=value, iyzico, Cloudflare, TCKN). Keep this the single call site on the server.
 *
 * Returns a Turkish rejection message, or null when the text is clean.
 */
export function checkSensitiveMemoryText(...texts: Array<string | null | undefined>): string | null {
  for (const text of texts) {
    if (!text) continue;
    const label = detectSensitiveMemoryContent(text);
    if (label) {
      return say(
        `Hafıza kaydı reddedildi: içerikte gizli bilgi olabilir (${label}). Sırrı çıkarıp yer tutucu (ör. <STRIPE_KEY>) ile yeniden kaydedin.`,
        `The memory was refused: it may contain a secret (${label}). Take the secret out and save again with a placeholder (e.g. <STRIPE_KEY>).`
      );
    }
  }
  return null;
}
