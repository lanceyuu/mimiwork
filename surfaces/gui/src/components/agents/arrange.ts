/** Lays a team out from left to right in the order the work flows.
 *
 *  Designs Mimi writes carry no positions, so every agent used to open on the same spot,
 *  one hiding the next. The canvas uses this when agents sit on top of each other, and the
 *  "Tidy up" button uses it on request. */
import type { AgentEdge, AgentNode } from "../../api";

export const COL = 260;
const ROW = 150;

type Spot = AgentNode["position"];
const covers = (a: Spot, b: Spot) => Math.abs(a.x - b.x) < 160 && Math.abs(a.y - b.y) < 60;

/** Some agent covers most of another, so part of the team cannot be seen. */
export const overlapping = (nodes: AgentNode[]): boolean =>
  nodes.some((a, i) => nodes.slice(i + 1).some((b) => covers(a.position, b.position)));

/** The place right after an agent, below any that already stand there. */
export function after(nodes: AgentNode[], from: Spot): Spot {
  const at = { x: from.x + COL, y: from.y };
  while (nodes.some((n) => covers(n.position, at))) at.y += ROW;
  return at;
}

export function arrange(nodes: AgentNode[], edges: AgentEdge[]): AgentNode[] {
  // An agent's column is the longest way to it, so everything it waits for is on its left.
  // A lead's helpers come right after the lead. Ways back do not count, and the caps keep a
  // design that wrongly goes in a circle from growing for ever.
  const col = new Map(nodes.map((n) => [n.id, 0]));
  const forward = edges.filter((e) => e.max_rounds == null && col.has(e.from) && col.has(e.to));
  for (let pass = 0; pass < nodes.length; pass++)
    for (const e of forward) col.set(e.to, Math.min(nodes.length - 1, Math.max(col.get(e.to)!, col.get(e.from)! + 1)));

  const y = new Map<string, number>();
  for (let c = 0; c < nodes.length; c++) {
    // Beside the agents that feed it, which keeps most lines from crossing.
    const wanted = (id: string) => {
      const from = forward.filter((e) => e.to === id && y.has(e.from)).map((e) => y.get(e.from)!);
      return from.length ? from.reduce((a, b) => a + b, 0) / from.length : 0;
    };
    const column = nodes.filter((n) => col.get(n.id) === c).map((n) => ({ id: n.id, at: wanted(n.id) }));
    column.sort((a, b) => a.at - b.at);
    const middle = column.reduce((sum, n) => sum + n.at, 0) / (column.length || 1);
    column.forEach((n, i) => y.set(n.id, middle + (i - (column.length - 1) / 2) * ROW));
  }
  return nodes.map((n) => ({ ...n, position: { x: col.get(n.id)! * COL, y: y.get(n.id)! } }));
}
