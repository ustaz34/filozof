import { normalizeRepoPath } from "./config-schema.js";
import { detectSensitiveContent } from "./sensitive-content.js";
import type { MemoryCategory } from "./types.js";

export const AGENT_BRAIN_RULE_START = "<!-- agent-brain:start -->";
export const AGENT_BRAIN_RULE_END = "<!-- agent-brain:end -->";

export const DEFAULT_AGENT_BRAIN_RULES_BODY = `## Trunkmates Ortak Protokolü

Bu depo **Trunkmates** çoklu-ajan kontrol kulesine bağlıdır. Tüm yerel ve bulut ajanlar aşağıdaki kurallara uyar:

1. **Ortak Hafıza Önceliği:** Göreve başlamadan önce \`memory_search\` ile mimari kararları ve tuzakları oku. Proje genelini ilgilendiren yeni kalıcı öğrenimleri yerel \`MEMORY.md\` yerine \`memory_save\` ile kaydet (eski bir kuralı geçersiz kılıyorsan \`supersedes_id\` kullan). Secret, API anahtarı veya yerel makine yolu asla kaydetme.
2. **Sözleşme Öncelikli Paralel Geliştirme:** Başka şeritleri etkileyecek arayüz/API değişikliklerinde önce \`publish_contract\` ile sözleşmeyi yayınla; bağımlı ajanlar \`subscribe_contract\` ile abone olup güncel sürümü takip eder. Düzenleme öncesi \`claim_symbols\` ile niyetini bildir.
3. **Kesintisiz Devir (Handoff):** Oturum durmadan veya hesap/makine değişmeden önce \`save_handoff\` ile hedefi, elenen yolları (\`dead_ends_do_not_repeat\`) ve sıradaki adımı kaydet; devralan oturum \`resume_task\` ile kaldığı satırdan devam eder. Kullanıcı oturumun asıl işini verince \`pin_goal\` ile sabitle; sıkıştırmadan sonra geri gelir. Son turlar ve sıkıştırma özeti kendiliğinden saklanır, limit aniden dolsa da görev devralınabilir.
4. **PR'sız Paralel İniş:** \`main\` dalına doğrudan \`git push\` atma; şerit testini ve atomik Landing Token + bağımlılık kapısını yürütmek için \`trunkmates land\` (veya \`acquire_landing_token\` + \`complete_landing\`) kullan.`;

export const AGENT_BRAIN_RULES_BODY_EN = `## Trunkmates Shared Protocol

This repository is connected to the **Trunkmates** multi-agent control plane. Every local and cloud agent follows these rules:

1. **Shared memory first:** Before starting, read architecture decisions and pitfalls with \`memory_search\`. Save lasting, project-wide findings with \`memory_save\` instead of a local \`MEMORY.md\` (use \`supersedes_id\` when a rule replaces an older one). Never save a secret, an API key or a path of your own machine.
2. **Contract before parallel work:** For an interface or API change that affects other lanes, publish it first with \`publish_contract\`; agents that depend on it follow the current version with \`subscribe_contract\`. Announce what you are about to edit with \`claim_symbols\`.
3. **Seamless handoff:** Before a session ends or moves to another account or machine, record the goal, the approaches ruled out (\`dead_ends_do_not_repeat\`) and the next step with \`save_handoff\`; the next session goes on with \`resume_task\`. When the user gives the session its main job, pin it with \`pin_goal\`; it comes back after a compaction. Recent turns and the compaction summary are kept automatically, so a task can be taken over even when a usage limit hits without warning.
4. **Parallel landing without PRs:** Do not \`git push\` to the default branch directly; use \`trunkmates land\` (or \`acquire_landing_token\` + \`complete_landing\`), which runs the lane's tests, the landing token and the dependency gate.`;

/** The file without the managed block; a file that has none comes back unchanged. */
export function removeManagedRuleBlock(content: string): string {
  const start = content.indexOf(AGENT_BRAIN_RULE_START);
  const end = content.indexOf(AGENT_BRAIN_RULE_END);
  if (start < 0 || end < start) return content;
  const before = content.slice(0, start).trimEnd();
  const after = content.slice(end + AGENT_BRAIN_RULE_END.length).trimStart();
  return [before, after].filter(Boolean).join("\n\n").trimEnd() + (before || after ? "\n" : "");
}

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

/**
 * Returns a human-readable rejection reason if the text contains secrets, tokens,
 * credentials, personal data (TCKN, phone numbers) or machine-specific local user home
 * paths; otherwise returns null. Rule set: see sensitive-content.ts (#31).
 */
export function detectSensitiveMemoryContent(text: string): string | null {
  return detectSensitiveContent(text);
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
  // Whole words where a common word contains the short one: "bug" in "bugün", "api" in "yapi".
  if (/pitfall|tuzak|(?<!\p{L})bugs?(?!\p{L})|avoid|dikkat|(?<!\p{L})never(?!\p{L})|sakın|warning|gotcha/u.test(combined)) {
    return "pitfall";
  }
  if (/contract|sözleşme|(?<!\p{L})apis?(?!\p{L})|schema|şema|interface|endpoint/u.test(combined)) {
    return "contract";
  }
  if (/(convention|kural|style|naming|format|lint|standard)/.test(combined)) {
    return "convention";
  }
  return "architecture";
}

interface MemoryBlock {
  bullet: boolean;
  indent: number;
  text: string;
}

/** `**Why:** …`, `**How to apply:** …`: says something about the block before it, nothing on its own. */
const LABEL_RE = /^\*\*[^*\n]{1,40}:\*\*|^\*\*[^*\n]{1,40}\*\*:/;

/** Words left once links to other notes are taken out. */
function ownWords(text: string): number {
  return (text.replace(/\[\[[^\]]*\]\]|\[[^\]]*\]\([^)]*\)/g, " ").match(/[\p{L}\p{N}]+/gu) ?? []).length;
}

/**
 * The blocks of one section as records that can be read alone: a "these are:" line goes with each item
 * of the list it opens, and a label or a stray half line with the block it belongs to.
 */
function joinBlocks(blocks: MemoryBlock[]): string[] {
  const out: string[] = [];
  let lead = "";
  let waiting = "";
  for (const [i, b] of blocks.entries()) {
    const next = blocks[i + 1];
    if (!b.bullet) lead = "";
    if (!b.bullet && next && b.text.endsWith(":") && b.text.length <= 200) {
      if (next.bullet) lead = `${waiting}${b.text} `;
      else waiting += `${b.text}\n`;
      if (next.bullet) waiting = "";
      continue;
    }
    const partial = ownWords(b.text) < 2 || (!b.bullet && (LABEL_RE.test(b.text) || ownWords(b.text) < 8));
    if (partial && out.length > 0) out[out.length - 1] += `\n${b.text}`;
    else if (partial && next) waiting += `${b.text}\n`;
    else {
      out.push(`${waiting}${lead}${b.text}`);
      waiting = "";
    }
  }
  if (waiting) out.push(waiting.trim());
  return out;
}

/**
 * Splits a Markdown memory file into records by headings, list items and paragraphs, and flags the
 * sensitive ones for rejection. An item keeps its continuation lines, nested items and code.
 * `title` says what the whole file is about; every record carries it.
 */
export function parseMemoryCandidatesFromMarkdown(
  markdown: string,
  source: string = "MEMORY.md",
  title: string = ""
): MemoryMigrationCandidate[] {
  const candidates: MemoryMigrationCandidate[] = [];
  let heading = "";
  let blocks: MemoryBlock[] = [];
  let fence = "";
  let blank = true;

  const flushSection = () => {
    const about = [title, heading].filter(Boolean).join(" › ");
    for (const text of joinBlocks(blocks)) {
      // Only links to other notes: the notes themselves are imported.
      if (text.length < 8 || ownWords(text) < 2) continue;
      const content = about ? `[${about}] ${text}` : text;
      candidates.push({
        category: inferCategory(about, text),
        scope: "global",
        content,
        source,
        rejectedReason: detectSensitiveMemoryContent(content)
      });
    }
    blocks = [];
    blank = true;
  };

  for (const rawLine of markdown.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    const last = blocks[blocks.length - 1];

    const fenceMark = /^(`{3,}|~{3,})/.exec(trimmed)?.[1];
    if (fence || fenceMark) {
      if (last) last.text += `\n${rawLine.trimEnd()}`;
      else blocks.push({ bullet: false, indent: 0, text: rawLine.trimEnd() });
      if (!fence) fence = fenceMark!;
      else if (trimmed.startsWith(fence) && trimmed.replace(/^[`~]+/, "") === "") fence = "";
      blank = false;
      continue;
    }
    if (trimmed === AGENT_BRAIN_RULE_START || trimmed === AGENT_BRAIN_RULE_END) continue;
    if (trimmed === "" || /^([-*_])(\s*\1){2,}$/.test(trimmed)) {
      blank = true;
      continue;
    }

    const headingMatch = /^#{1,6}\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flushSection();
      heading = headingMatch[1]!.trim();
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;
    const bulletMatch = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(trimmed);
    const inside = last?.bullet === true && indent >= last.indent + 2;
    if (bulletMatch && !inside) blocks.push({ bullet: true, indent, text: bulletMatch[1]!.trim() });
    else if (last && (inside || !blank)) {
      // A table row or nested item keeps its line; the rest of a sentence does not.
      last.text += `${bulletMatch || blank || trimmed.startsWith("|") ? "\n" : " "}${trimmed}`;
    } else blocks.push({ bullet: false, indent: 0, text: trimmed });
    blank = false;
  }

  flushSection();
  return candidates;
}

/** Above this a file is split; the agent is shown whole records of this size (lessons). */
const WHOLE_NOTE_CHARS = 2500;

/**
 * Records of one memory file. A note with frontmatter (`name`, `description`: Claude Code's own memory
 * format) holds one fact, so it stays one record when it is short enough.
 */
export function memoryCandidatesFromNote(
  body: string,
  source: string,
  title: string
): MemoryMigrationCandidate[] {
  const text = body.trim();
  const content = `[${title}] ${text}`;
  if (title && ownWords(text) >= 2 && content.length <= WHOLE_NOTE_CHARS && !detectSensitiveMemoryContent(content)) {
    return [{ category: inferCategory(title, ""), scope: "global", content, source, rejectedReason: null }];
  }
  return parseMemoryCandidatesFromMarkdown(body, source, title);
}
