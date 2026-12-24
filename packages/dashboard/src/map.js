// The live map: sessions and tasks on the left, files in the middle, contracts on the right.
import { callerIn, esc, nameOf } from "./names.js";
import { inOrder } from "./views.js";
import { locale } from "./words.js";

const COLUMN = { x: [8, 348, 688], w: 264, h: 46, step: 62 };

export function graphOf(snap) {
  const nodes = new Map();
  const edges = [];
  const add = (id, label, kind, meta) => nodes.has(id) || nodes.set(id, { id, label, kind, meta });
  const join = (from, to, danger = false) => nodes.has(from) && nodes.has(to) && edges.push({ from, to, danger });

  const who = callerIn(snap);
  for (const s of inOrder(snap).slice(0, 8)) add(`sess:${s.session_id}`, who(s.session_id), "session", s);
  for (const t of (snap.tasks ?? []).slice(0, 8)) {
    add(`task:${t.task_id}`, t.task_id, "task", t);
    join(`sess:${t.owner_session_id}`, `task:${t.task_id}`);
  }
  for (const c of (snap.claims ?? []).slice(0, 8)) {
    add(`file:${c.file_path}`, `${c.file_path}#${c.symbol_name}`, c.severity === "breaking_contract" ? "danger" : "file", c);
    join(`sess:${c.session_id}`, `file:${c.file_path}`, c.severity === "breaking_contract");
  }
  for (const n of (snap.code_nodes ?? []).slice(0, 12)) add(n.node_id, n.path_or_name, n.node_type, n);
  for (const c of (snap.contracts ?? []).slice(0, 8)) {
    add(`contract:${c.contract_id}`, `${c.contract_id} v${c.version}`, "contract", c);
    join(`task:${c.owner_task_id}`, `contract:${c.contract_id}`);
  }
  for (const t of snap.tasks ?? []) {
    let needs = [];
    try {
      needs = JSON.parse(t.depends_on_json || "[]");
    } catch {
      // shown without its dependencies
    }
    for (const d of needs) join(`task:${t.task_id}`, nodes.has(`contract:${d}`) ? `contract:${d}` : `task:${d}`, true);
  }
  for (const e of (snap.code_edges ?? []).slice(0, 30)) join(e.from_node, e.to_node);
  for (const m of (snap.agent_messages ?? []).filter((x) => x.status === "open").slice(0, 8)) {
    for (const t of [m.from_task_id, m.to_task_id]) add(`task:${t}`, String(t).replace(/^session:/, ""), "task", m);
    join(`task:${m.from_task_id}`, `task:${m.to_task_id}`, true);
  }
  return { nodes, edges };
}

export function drawGraph({ nodes, edges }) {
  const rows = [0, 0, 0];
  const at = new Map();
  for (const n of nodes.values()) {
    const column = ["session", "task"].includes(n.kind) ? 0 : n.kind === "contract" ? 2 : 1;
    at.set(n.id, { column, x: COLUMN.x[column], y: 8 + rows[column]++ * COLUMN.step });
  }
  const middle = COLUMN.h / 2;
  const lines = edges.map(({ from, to, danger }) => {
    const a = at.get(from);
    const b = at.get(to);
    const [x1, y1, y2] = [a.x + COLUMN.w, a.y + middle, b.y + middle];
    // Within one column the line leaves and comes back on the same side.
    const d = a.column === b.column ? `M${x1} ${y1}C${x1 + 44} ${y1} ${x1 + 44} ${y2} ${x1} ${y2}` : `M${a.column < b.column ? x1 : a.x} ${y1}C${(x1 + b.x) / 2} ${y1} ${(x1 + b.x) / 2} ${y2} ${a.column < b.column ? b.x : b.x + COLUMN.w} ${y2}`;
    return `<path class="edge${danger ? " edge-danger" : ""}" d="${d}"/>`;
  });
  const boxes = [...nodes.values()].map((n) => {
    const { x, y } = at.get(n.id);
    const label = n.label.length > 34 ? `…${n.label.slice(-33)}` : n.label;
    return `<g class="node node-${esc(n.kind)}" data-node-id="${esc(n.id)}" tabindex="0" role="button"><title>${esc(n.label)}</title><rect x="${x}" y="${y}" width="${COLUMN.w}" height="${COLUMN.h}" rx="10"/><text class="kind" x="${x + 14}" y="${y + 18}">${esc(nameOf("node", n.kind))}</text><text class="label" x="${x + 14}" y="${y + 35}">${esc(label)}</text></g>`;
  });
  return { svg: lines.join("") + boxes.join(""), width: COLUMN.x[2] + COLUMN.w + 8, height: Math.max(180, 16 + Math.max(...rows) * COLUMN.step) };
}

const plain = (value) => {
  // The brain writes its times in milliseconds; nothing else it counts gets that far.
  if (typeof value === "number" && value > 1e12 && value < 1e13) return new Date(value).toLocaleString(locale());
  let v = value;
  if (typeof v === "string" && /^[[{]/.test(v)) {
    try {
      v = JSON.parse(v);
    } catch {
      // not JSON after all
    }
  }
  return typeof v === "object" ? JSON.stringify(v, null, 1).replace(/^[[{]\n?|\n?[\]}]$/g, "") : String(v);
};

/** All the brain holds on a node, a field to a line; what is empty is left out. */
export function detailView(node) {
  const facts = Object.entries(node.meta).filter(([, v]) => v !== null && v !== undefined && v !== "" && v !== "[]" && v !== "{}");
  return `<h2>${esc(node.label)}</h2><small>${esc(nameOf("node", node.kind))}</small><dl>${facts.map(([k, v]) => `<dt><code>${esc(k)}</code></dt><dd>${esc(plain(v))}</dd>`).join("")}</dl>`;
}
