import { plural, say } from "@agent-brain/shared";
import type { ResumeTaskBundle } from "@agent-brain/shared";

/** Text of other agents for a terminal: without the characters that steer it or turn the reading direction. */
export const plainText = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r\n/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, " ");
/** A name that is only a name in every shell; anything else is not put into a command to copy. */
export const isPlainName = (name: string) => /^[\p{L}\p{N}_][\p{L}\p{N}_./@+-]*$/u.test(name);

/** A handed-over task as a person reads it: what it is, what comes next, how to get its code. */
export function resumeText(bundle: ResumeTaskBundle & { patch_info?: { total_bytes?: number } }): string {
  const { task, handoff_snapshot: snap, work_backups: backups = [] } = bundle;
  const out = [`=== ${task.task_id} [${task.status}] ${task.title} ===`];
  const add = (name: string, text: string | null | undefined) => text && out.push(`${name.padEnd(12)}: ${text.trim().replace(/\n/g, "\n  ")}`);
  const list = (name: string, items: string[]) => items.length > 0 && out.push(`${name}:`, ...items.map((i) => `  - ${i}`));
  add(say("Ana görev", "Main goal"), task.pinned_goal);
  if (snap) {
    add(say("Hedef", "Goal"), snap.original_goal);
    add(say("Sıradaki adım", "Next step"), snap.current_cursor.next_immediate_action);
    add(say("Dosya", "File"), snap.current_cursor.active_file);
    list(say("Denendi, olmadı", "Tried, did not work"), snap.dead_ends_do_not_repeat);
    list(say("Dokunulan dosyalar", "Files touched"), snap.files_touched_and_learned.map((f) => `${f.path}: ${f.note}`));
  }
  add(say("Son özet", "Last summary"), bundle.session_summary?.text.slice(0, 2000));
  if (!snap) list(say("Son turlar", "Last turns"), bundle.verbatim_tail.slice(-3).map((t) => t.summary));

  const steps: string[] = [];
  const id = isPlainName(task.task_id) ? task.task_id : say("<görev>", "<task>");
  if (task.wip_branch) steps.push(isPlainName(task.wip_branch) ? `git fetch origin && git checkout ${task.wip_branch}` : say(
    `dalı: ${task.wip_branch}`,
    `its branch: ${task.wip_branch}`
  ));
  if (bundle.inline_patch || bundle.patch_info) steps.push(say(
    `trunkmates resume ${id} --apply-patch   (kayıtlı yamayı bu klasöre uygular)`,
    `trunkmates resume ${id} --apply-patch   (applies the saved patch in this folder)`
  ));
  if (backups.length > 0) steps.push(say(
    `trunkmates recover ${id}   (itilmemiş ${backups.reduce((n, b) => n + b.files, 0)} dosyayı ayrı bir kopyaya açar)`,
    `trunkmates recover ${id}   (opens ${plural(backups.reduce((n, b) => n + b.files, 0), "file")} never pushed, in a separate work tree)`
  ));
  list(say("Kodu almak için", "To get the code"), steps);
  out.push(say(`Bütün kayıt: trunkmates resume ${id} --json`, `The whole record: trunkmates resume ${id} --json`));
  return plainText(out.join("\n"));
}
