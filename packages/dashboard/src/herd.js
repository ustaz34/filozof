// The scene on top of the page: every working session is an elephant on the trunk (the default branch),
// a subagent is a calf behind its session, and whoever is landing touches the commit at the front.
// The shapes are those of docs/images/banner.svg.

const n = (v) => String(Math.round(v * 10) / 10);

/** A chain of cubic curves that gets thinner from `from` to `to`: short strokes with round ends, so that a tight bend has no gap. */
function taper(curves, from, to, steps) {
  const at = ([a, b, c, d], t) => [0, 1].map((i) => (1 - t) ** 3 * a[i] + 3 * (1 - t) ** 2 * t * b[i] + 3 * (1 - t) * t * t * c[i] + t ** 3 * d[i]);
  const points = [curves[0][0], ...curves.flatMap((curve) => Array.from({ length: steps }, (_, k) => at(curve, (k + 1) / steps)))].map((p) => p.map(n).join(" "));
  return points.slice(1).map((p, i) => `<path d="M${points[i]}L${p}" stroke-width="${n(from + ((to - from) * i) / (points.length - 2))}"/>`).join("");
}

const NAILS = [-82, -71, -60, 29, 39, 49].map((x) => `M${x} 0a4.6 5 0 0 1 9.2 0Z`).join("");

/** Side view, facing right, standing at (0, 0). `scale` is how large it will be: a larger one needs finer steps to look smooth. */
const body = (trunk, scale) =>
  `<path class="far" d="M-50-60L-38 0H-8L-14-60ZM22-60L46 0H76L58-66Z"/>` +
  `<path class="tail" d="M-80-108C-96-100-100-86-98-70"/>` +
  `<path class="skin" d="M-84 0V-78C-84-126-52-146-8-146C34-146 66-134 66-92L58 0H26L22-40C18-52-38-54-44-40L-50 0Z"/>` +
  `<g class="nose">${taper(trunk, 40, 13, Math.ceil(10 + 32 * scale))}</g>` +
  `<path class="skin" d="M40-120C40-156 66-172 90-170C116-168 130-148 128-122C126-98 108-86 86-86C58-86 40-96 40-120Z"/>` +
  `<path class="tusk" d="M106-92C112-80 124-74 138-76C130-84 124-90 120-100Z"/>` +
  `<path class="ear" d="M74-150C52-166 18-158 14-126C11-98 28-74 48-72C62-71 66-84 70-98C74-112 86-138 74-150Z"/>` +
  `<circle class="tusk" cx="98" cy="-134" r="5"/><path class="nail" d="${NAILS}"/>`;

const LEADER = [[[112, -128], [150, -112], [150, -60], [140, -34]], [[140, -34], [136, -22], [146, -14], [154, -18]]];

/** The trunk of a follower: down, forward and up to the tip of the tail in front, at (x, y). */
const holding = (x, y) => {
  const low = Math.min(-22, Math.max(-52, y + 26));
  return [[[112, -128], [146, -114], [130, low], [152, low]], [[152, low], [168, low], [x - 3, y + 18], [x, y]]];
};

const SMALLEST = 0.32;
const LARGEST = 0.78;
/** For the "+12" behind the last tail. */
const FOR_REST = 48;
/** Every second one a little smaller, as in the picture; a calf is half its mother. */
const relative = (m, i) => (m.calf ? 0.56 : i % 2 ? 0.86 : 1);
/** How much of the trunk a herd takes at scale 1: from the commit back to the last tail. */
const length = (sizes) => sizes.reduce((sum, s, i) => sum + (i ? 98 * sizes[i - 1] + 178 * s : 154 * s), 0) + 98 * (sizes.at(-1) ?? 0);

/**
 * `members` from the front to the back: { id, name, calf }. Those that do not fit are counted in `rest`.
 * `width` is the room up to the commit, in pixels; the ground is the lower edge.
 */
export function standing(members, width, largest = LARGEST) {
  let shown = members;
  const room = () => width - (shown.length < members.length ? FOR_REST : 0);
  while (shown.length > 1 && length(shown.map(relative)) * SMALLEST > room()) shown = shown.slice(0, -1);
  const sizes = shown.map(relative);
  const scale = Math.max(SMALLEST, Math.min(largest, room() / (length(sizes) || 1)));
  let x = width;
  const placed = shown.map((m, i) => {
    const s = sizes[i] * scale;
    const before = i ? sizes[i - 1] * scale : 0;
    const tail = [x - 98 * before, -72 * before];
    x = i ? tail[0] - 178 * s : width - 154 * s;
    return { ...m, x, s, trunk: i ? holding((tail[0] - x) / s, tail[1] / s) : LEADER, room: 178 * s + 98 * before };
  });
  return { placed, rest: members.length - shown.length };
}

const escaped = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
/** About as many characters of a 13 px label as fit into `room` pixels. Branches often differ only in their end. */
const fitting = (name, room) => {
  const most = Math.max(7, Math.floor(room / 6.7));
  return name.length > most ? `${name.slice(0, most - 5)}…${name.slice(-4)}` : name;
};

/** The herd as the inside of an svg whose ground is at `ground`. */
export function drawHerd(members, width, ground, largest) {
  const { placed, rest } = standing(members, width, largest);
  const animals = placed.map(
    (p, i) =>
      `<g class="mate${i % 2 ? " pale" : ""}" data-session="${escaped(p.id)}" transform="translate(${n(p.x)} ${n(ground)})"><title>${escaped(p.name)}</title>` +
      `<g transform="scale(${Math.round(p.s * 1000) / 1000})">${body(p.trunk, p.s)}</g>` +
      `<text x="${n(30 * p.s)}" y="${n(-172 * p.s - 9)}" text-anchor="middle">${escaped(fitting(p.name, p.room))}</text></g>`
  );
  // The one in front is drawn last: its tail lies over the trunk that holds it.
  return { svg: animals.reverse().join(""), rest, left: placed.length ? placed.at(-1).x - 98 * placed.at(-1).s : width };
}
