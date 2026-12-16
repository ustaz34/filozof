import { normalizeRepoPath } from "./config-schema.js";
import type { MemoryCategory } from "./types.js";

export const AGENT_BRAIN_RULE_START = "<!-- agent-brain:start -->";
export const AGENT_BRAIN_RULE_END = "<!-- agent-brain:end -->";

export const DEFAULT_AGENT_BRAIN_RULES_BODY = `## AgentBrain Ortak Protokolü

Bu depo **AgentBrain** çoklu-ajan kontrol kulesine bağlıdır. Tüm yerel ve bulut ajanlar aşağıdaki kurallara uyar:

1. **Ortak Hafıza Önceliği:** Göreve başlamadan önce \`memory_search\` ile mimari kararları ve tuzakları oku. Proje genelini ilgilendiren yeni kalıcı öğrenimleri yerel \`MEMORY.md\` yerine \`memory_save\` ile kaydet (eski bir kuralı geçersiz kılıyorsan \`supersedes_id\` kullan). Secret, API anahtarı veya yerel makine yolu asla kaydetme.
2. **Sözleşme Öncelikli Paralel Geliştirme:** Başka şeritleri etkileyecek arayüz/API değişikliklerinde önce \`publish_contract\` ile sözleşmeyi yayınla; bağımlı ajanlar \`subscribe_contract\` ile abone olup güncel sürümü takip eder. Düzenleme öncesi \`claim_symbols\` ile niyetini bildir.
3. **Kesintisiz Devir (Handoff):** Oturum durmadan veya hesap/makine değişmeden önce \`save_handoff\` ile hedefi, elenen yolları (\`dead_ends_do_not_repeat\`) ve sıradaki adımı kaydet; devralan oturum \`resume_task\` ile kaldığı satırdan devam eder.
4. **PR'sız Paralel İniş:** \`main\` dalına doğrudan \`git push\` atma; şerit testini ve atomik Landing Token + bağımlılık kapısını yürütmek için \`agent-brain land\` (veya \`acquire_landing_token\` + \`complete_landing\`) kullan.`;

export function buildManagedRuleBlock(body: string = DEFAULT_AGENT_BRAIN_RULES_BODY): string {
  const trimmed = body.trim();
  if (trimmed.startsWith(AGENT_BRAIN_RULE_START) && trimmed.endsWith(AGENT_BRAIN_RULE_END)) {
    return trimmed;
  }
  return `${AGENT_BRAIN_RULE_START}\n${trimmed}\n${AGENT_BRAIN_RULE_END}`;
}

/**
 * Idempotently inserts or updates ONLY the `<!-- agent-brain:start --> ... <!-- agent-brain:end -->`
 * block inside a markdown rule file (e.g. CLAUDE.md) without touching user content outside the markers.
 */
export function upsertManagedRuleBlock(
  existingContent: string,
  ruleBody: string = DEFAULT_AGENT_BRAIN_RULES_BODY
): string {
  const block = buildManagedRuleBlock(ruleBody);
  const startIdx = existingContent.indexOf(AGENT_BRAIN_RULE_START);
  const endIdx = existingContent.indexOf(AGENT_BRAIN_RULE_END);

  if (startIdx >= 0 && endIdx > startIdx) {
    const before = existingContent.slice(0, startIdx);
    const after = existingContent.slice(endIdx + AGENT_BRAIN_RULE_END.length);
    const merged = `${before}${block}${after}`;
    return merged.endsWith("\n") ? merged : `${merged}\n`;
  }

  const trimmedExisting = existingContent.trimEnd();
  if (!trimmedExisting) {
    return `${block}\n`;
  }
  return `${trimmedExisting}\n\n${block}\n`;
}

export function isLocalMemoryOrRuleFile(filePath: string): boolean {
  const norm = normalizeRepoPath(filePath);
  const lower = norm.toLowerCase();
  const base = lower.split("/").pop() ?? "";

  if (base === "memory.md" || base === "claude.md") {
    return true;
  }
  if ((lower.startsWith("memory/") || lower.includes("/memory/")) && lower.endsWith(".md")) {
    return true;
  }
  return false;
}

const SENSITIVE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "API anahtarı (sk-)", regex: /\bsk-[A-Za-z0-9_-]{8,}\b/ },
  { label: "GitHub token (ghp_/gho_/github_pat_)", regex: /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{8,}\b/ },
  { label: "AgentBrain anahtarı (abk_/abd_)", regex: /\b(?:abk|abd)_[A-Za-z0-9_-]{8,}\b/ },
  { label: "Bearer token", regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i },
  { label: "JWT token (eyJ...)", regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/ },
  { label: "Özel anahtar (PRIVATE KEY)", regex: /PRIVATE KEY/i },
  { label: "Yerel Windows kullanıcı yolu", regex: /[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`]+/i },
  { label: "Yerel macOS/Linux kullanıcı yolu", regex: /(?:^|[\s"'`(])\/(?:Users|home)\/[A-Za-z0-9._-]+\// }
];

/**
 * Returns a human-readable rejection reason if the text contains secrets, tokens,
 * or machine-specific local user home paths; otherwise returns null.
 */
export function detectSensitiveMemoryContent(text: string): string | null {
  for (const rule of SENSITIVE_PATTERNS) {
    if (rule.regex.test(text)) {
      return rule.label;
    }
  }
  return null;
}

export interface MemoryMigrationCandidate {
  category: MemoryCategory;
  scope: string;
  content: string;
  source: string;
  rejectedReason: string | null;
}

function inferCategory(heading: string, content: string): MemoryCategory {
  const combined = `${heading} ${content}`.toLowerCase();
  if (/(pitfall|tuzak|bug|avoid|dikkat|never|sakın|warning|gotcha)/.test(combined)) {
    return "pitfall";
  }
  if (/(contract|sözleşme|api|schema|şema|interface|endpoint)/.test(combined)) {
    return "contract";
  }
  if (/(convention|kural|style|naming|format|lint|standard)/.test(combined)) {
    return "convention";
  }
  return "architecture";
}

/**
 * Splits a Markdown memory file into individual atomic memory candidates by headings and bullet points,
 * automatically flagging any sensitive/secret candidates for rejection.
 */
export function parseMemoryCandidatesFromMarkdown(
  markdown: string,
  source: string = "MEMORY.md"
): MemoryMigrationCandidate[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const candidates: MemoryMigrationCandidate[] = [];

  let currentHeading = "";
  let inCodeFence = false;
  let paragraphBuf: string[] = [];

  const flushParagraph = () => {
    const text = paragraphBuf.join(" ").trim();
    paragraphBuf = [];
    if (text.length < 12) return;
    const fullContent = currentHeading ? `[${currentHeading}] ${text}` : text;
    candidates.push({
      category: inferCategory(currentHeading, text),
      scope: "global",
      content: fullContent,
      source,
      rejectedReason: detectSensitiveMemoryContent(fullContent)
    });
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) {
      continue;
    }
    if (trimmed === AGENT_BRAIN_RULE_START || trimmed === AGENT_BRAIN_RULE_END) {
      continue;
    }

    const headingMatch = /^#{1,4}\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flushParagraph();
      currentHeading = headingMatch[1]!.trim();
      continue;
    }

    const bulletMatch = /^[-*+]\s+(.+)$/.exec(trimmed) ?? /^\d+\.\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      flushParagraph();
      const itemText = bulletMatch[1]!.trim();
      if (itemText.length >= 8) {
        const fullContent = currentHeading ? `[${currentHeading}] ${itemText}` : itemText;
        candidates.push({
          category: inferCategory(currentHeading, itemText),
          scope: "global",
          content: fullContent,
          source,
          rejectedReason: detectSensitiveMemoryContent(fullContent)
        });
      }
      continue;
    }

    if (trimmed === "") {
      flushParagraph();
    } else {
      paragraphBuf.push(trimmed);
    }
  }

  flushParagraph();
  return candidates;
}
