/** The editable diagram of one agent system (the Agents section).
 *
 *  React Flow owns the node objects because it writes each node's measured size onto
 *  them; rebuilding nodes from the saved shape on every render would drop that and leave
 *  them invisible. Connections are rebuilt freely — they carry no measurements.
 *
 *  Every change autosaves after a short pause, and a pending save is sent when the page
 *  closes, so leaving right after an edit loses nothing. The server answers each save
 *  with the problems that stop the design from running; they are pinned on their node.
 */
import "@xyflow/react/dist/style.css";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Panel,
  Position,
  ReactFlow,
  applyNodeChanges,
  type Connection,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
  type NodeProps,
  type ReactFlowInstance,
} from "@xyflow/react";
import type {
  AgentEdge,
  AgentNode,
  AgentNodeKind,
  AgentNodeState,
  AgentSystem,
  AgentSystemProblem,
  CodingAgent,
} from "../../api";
import { useT } from "../../i18n";
import { Icon } from "../Icon";
import { COL, after, arrange, overlapping } from "./arrange";
import { BuildGuideTip, KIND_HELP, KindsTip } from "./HelpTip";
import { NodeInspector } from "./NodeInspector";

/** What each kind is called in the palette — plain words, no "orchestrator". */
export const KIND_LABELS: Record<AgentNodeKind, string> = {
  agent: "Mimi agent",
  coding: "Coding agent",
  router: "Router",
  orchestrator: "Lead agent (assigns work)",
  review: "Human review",
};
const KIND_SHORT: Record<AgentNodeKind, string> = { ...KIND_LABELS, orchestrator: "Lead agent" };
const KINDS = Object.keys(KIND_LABELS) as AgentNodeKind[];

export const CODING_LABELS: Record<string, string> = {
  claude_code: "Claude Code",
  codex: "Codex",
  opencode: "opencode",
  cursor: "Cursor",
  gemini: "Gemini CLI",
};

export const STATE_LABELS: Record<AgentNodeState, string> = {
  queued: "Waiting its turn",
  working: "Working",
  done: "Done",
  failed: "Failed",
  waiting_for_person: "Waiting for you",
  stopped: "Stopped",
  skipped: "Not needed",
};

/** Default round limit for a connection that loops back (the backend allows 1-5). */
const LOOP_ROUNDS = 3;

type FlowNode = Node<{ node: AgentNode }, "agent">;
type SystemParts = Pick<AgentSystem, "nodes" | "edges" | "entry">;

export const modelShort = (labels: Record<string, string>, id: string): string => {
  const raw = labels[id]?.split(" · ")[0];
  if (raw) return raw;
  return id.includes(":") ? id.slice(id.indexOf(":") + 1) : id;
};

interface View {
  problems: Record<string, string[]>;
  states: Record<string, AgentNodeState>;
  entry: string;
  labels: Record<string, string>;
  compact: boolean;
}
const ViewCtx = createContext<View>({ problems: {}, states: {}, entry: "", labels: {}, compact: false });

function AgentNodeCard({ data, selected }: NodeProps<FlowNode>) {
  const { problems, states, entry, labels, compact } = useContext(ViewCtx);
  const n = data.node;
  const issues = problems[n.id] || [];
  const state = states[n.id];
  const detail =
    n.kind === "coding"
      ? [CODING_LABELS[n.agent] || "Choose a coding agent", n.model].filter(Boolean).join(" · ")
      : n.kind === "review"
        ? "A person approves or sends it back"
        : n.model
          ? modelShort(labels, n.model)
          : "The chat's model";
  const tools = n.tools.length ? ` · ${n.tools.length} tool${n.tools.length === 1 ? "" : "s"}` : "";
  return (
    <div
      className={
        `ag-node kind-${n.kind}` +
        (selected ? " selected" : "") +
        (issues.length ? " has-problem" : "") +
        (state ? ` state-${state}` : "")
      }
      data-testid={`agent-node-${n.id}`}
      data-state={state || undefined}
      title={issues.join("\n") || undefined}
    >
      <Handle type="target" position={Position.Left} />
      <div className="ag-node-kind">
        <span>{KIND_SHORT[n.kind]}</span>
        {!compact && entry === n.id && <span className="ag-node-start">Starts here</span>}
      </div>
      <div className="ag-node-name" data-no-translate>{n.name}</div>
      {!compact && <div className="ag-node-detail">{detail + (n.kind === "review" ? "" : tools)}</div>}
      {!compact && state && <div className="ag-node-state">{STATE_LABELS[state]}</div>}
      {!compact && issues.length > 0 && (
        <div className="ag-node-problem" data-testid="agent-node-problem">
          {issues[0]}
          {issues.length > 1 ? ` (and ${issues.length - 1} more)` : ""}
        </div>
      )}
      <Handle type="source" position={Position.Right} />
      {/* Keep the return path below the nodes, clear of the forward arrow and its label. */}
      <Handle type="source" id="loop-out" position={Position.Bottom} isConnectable={false} style={{ visibility: "hidden" }} />
      <Handle type="target" id="loop-in" position={Position.Bottom} isConnectable={false} style={{ visibility: "hidden" }} />
    </div>
  );
}
const nodeTypes = { agent: AgentNodeCard };

const edgeId = (e: AgentEdge) => `${e.from}->${e.to}`;

function toFlowEdge(e: AgentEdge, selected: boolean, fromReview: boolean): Edge {
  const loop = e.max_rounds != null;
  // The limit is for agents checking agents. A person may send work back as often as they like.
  const limit = loop && !fromReview ? `up to ${e.max_rounds} ${e.max_rounds === 1 ? "time" : "times"}` : "";
  const text = [e.label, limit].filter(Boolean).join(", ");
  return {
    id: edgeId(e),
    source: e.from,
    target: e.to,
    ...(loop && {
      type: "smoothstep" as const,
      sourceHandle: "loop-out",
      targetHandle: "loop-in",
      pathOptions: { offset: 20, borderRadius: 8 },
    }),
    label: text || undefined,
    selected,
    className: loop ? "ag-edge-loop" : e.kind === "assign" ? "ag-edge-assign" : undefined,
    // Assign is drawn dashed: the worker runs only if the lead calls it, not every time.
    style: e.kind === "assign" ? { strokeDasharray: "6 4" } : undefined,
    markerEnd: { type: MarkerType.ArrowClosed },
  };
}

const normalFit = { padding: 0.075, maxZoom: 1.55 };
// fitView measures nodes only. Reserve space below them for the return path at full zoom.
const loopFit = { ...normalFit, padding: { x: 0.075, top: "14px", bottom: "72px" } } as const;

const toFlowNode = (n: AgentNode): FlowNode => ({ id: n.id, type: "agent", position: n.position, data: { node: n } });

/** True when `to` already leads to `from` along non-loop flow connections — so a new
 *  from → to connection would close a circle and must be a loop with a round limit. */
function closesCircle(edges: AgentEdge[], from: string, to: string): boolean {
  const seen = new Set<string>();
  const stack = [to];
  while (stack.length) {
    const at = stack.pop()!;
    if (at === from) return true;
    if (seen.has(at)) continue;
    seen.add(at);
    for (const e of edges) if (e.from === at && e.kind === "flow" && e.max_rounds == null) stack.push(e.to);
  }
  return false;
}

/** The connection a drag from `src` to `dst` makes: a lead agent assigns work; a router's
 *  choices need a label, so the target's name stands in; a connection that closes a circle
 *  becomes a loop, and a review's way back is called "revise" as the runner expects. */
export function newEdge(nodes: AgentNode[], edges: AgentEdge[], from: string, to: string): AgentEdge | null {
  const src = nodes.find((n) => n.id === from);
  const dst = nodes.find((n) => n.id === to);
  if (!src || !dst || from === to || edges.some((e) => e.from === from && e.to === to)) return null;
  if (src.kind === "orchestrator") return { from, to, kind: "assign", label: "", max_rounds: null };
  const loop = closesCircle(edges, from, to);
  const label = src.kind === "router" ? dst.name.slice(0, 40) : loop && src.kind === "review" ? "revise" : "";
  return { from, to, kind: "flow", label, max_rounds: loop ? LOOP_ROUNDS : null };
}

function blankNode(kind: AgentNodeKind, nodes: AgentNode[]): AgentNode {
  let k = nodes.length + 1;
  while (nodes.some((n) => n.id === `n${k}`)) k++;
  const base = KIND_SHORT[kind];
  let name = base;
  for (let i = 2; nodes.some((n) => n.name === name); i++) name = `${base} ${i}`;
  const right = nodes.length ? Math.max(...nodes.map((n) => n.position.x)) + COL : 0;
  return {
    id: `n${k}`,
    kind,
    name,
    instructions: "",
    model: "",
    effort: "",
    tools: [],
    agent: kind === "coding" ? "claude_code" : "",
    folder: "",
    position: { x: right, y: 0 },
  };
}

interface Props {
  system: SystemParts;
  problems?: AgentSystemProblem[];
  nodeStates?: Record<string, AgentNodeState>;
  /** A small, still picture for the pattern gallery: no palette, no editing. */
  readOnly?: boolean;
  onSave?: (parts: SystemParts) => void;
  onDirty?: () => void;
  saveDelayMs?: number;
  models?: string[];
  modelLabels?: Record<string, string>;
  defaultModel?: string;
  codingAgents?: CodingAgent[];
}

export function AgentCanvas({
  system,
  problems = [],
  nodeStates = {},
  readOnly = false,
  onSave,
  onDirty,
  saveDelayMs = 700,
  models = [],
  modelLabels = {},
  defaultModel = "",
  codingAgents = [],
}: Props) {
  const t = useT();
  const [flowNodes, setFlowNodes] = useState<FlowNode[]>(() =>
    (overlapping(system.nodes) ? arrange(system.nodes, system.edges) : system.nodes).map((n) => toFlowNode(
      readOnly ? { ...n, position: { x: n.position.x, y: n.position.y * 0.78 } } : n
    )));
  const [edges, setEdges] = useState<AgentEdge[]>(system.edges);
  const [entry, setEntry] = useState(system.entry);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);

  const nodes = useMemo(() => flowNodes.map((f) => ({ ...f.data.node, position: f.position })), [flowNodes]);
  const reviews = nodes.filter((n) => n.kind === "review").map((n) => n.id).join(" ");
  const flowEdges = useMemo(
    () => edges.map((e) => toFlowEdge(e, edgeId(e) === selectedEdge, reviews.split(" ").includes(e.from))),
    [edges, selectedEdge, reviews],
  );
  const galleryFit = edges.some((e) => e.max_rounds != null) ? loopFit : normalFit;

  // Autosave. The timer reads the latest state from a ref the commit effect keeps current,
  // so a burst of edits (typing, dragging) becomes one PATCH.
  const latest = useRef<SystemParts>({ nodes, edges, entry });
  const save = useRef(onSave);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const instance = useRef<ReactFlowInstance<FlowNode> | null>(null);
  const diagram = useRef<HTMLDivElement>(null);
  // A sidebar toggle or a narrow window can move the preview below its description.
  useEffect(() => {
    if (!readOnly || !diagram.current || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { void instance.current?.fitView(galleryFit); });
    });
    observer.observe(diagram.current);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [readOnly, galleryFit]);
  useEffect(() => {
    latest.current = { nodes, edges, entry };
    save.current = onSave;
  });
  const sendNow = () => {
    if (!timer.current) return;
    clearTimeout(timer.current);
    timer.current = null;
    burst.current = false;
    save.current?.(latest.current);
  };
  // Undo. Every change comes through touch() before it is drawn, so `latest` still holds the
  // design as it was. Typing and dragging make many small changes; those inside one pause
  // are one step, while adding, removing or connecting (`step`) is always its own.
  const burst = useRef(false);
  const past = useRef<SystemParts[]>([]);
  const future = useRef<SystemParts[]>([]);
  const [canStep, setCanStep] = useState({ undo: false, redo: false });
  const noteSteps = () => setCanStep({ undo: past.current.length > 0, redo: future.current.length > 0 });
  const travel = (from: typeof past, to: typeof past) => {
    const parts = from.current.pop();
    if (!parts) return;
    to.current.push(latest.current);
    // Keep the flow nodes that stay: they carry the size React Flow measured.
    setFlowNodes((now) => parts.nodes.map((n) => {
      const same = now.find((f) => f.id === n.id);
      return same ? { ...same, position: n.position, data: { node: n } } : toFlowNode(n);
    }));
    setEdges(parts.edges);
    setEntry(parts.entry);
    if (!parts.nodes.some((n) => n.id === selectedId)) setSelectedId(null);
    burst.current = false;
    noteSteps();
    saveSoon();
  };
  const undo = () => travel(past, future);
  const redo = () => travel(future, past);

  const touch = (step = false) => {
    if (readOnly) return;
    if ((step || !burst.current) && past.current[past.current.length - 1] !== latest.current) {
      past.current.push(latest.current);
    }
    burst.current = !step;
    future.current = [];
    noteSteps();
    saveSoon();
  };
  const saveSoon = () => {
    onDirty?.();
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      burst.current = false;
      save.current?.(latest.current);
    }, saveDelayMs);
  };
  useEffect(() => () => sendNow(), []);

  const byNode = useMemo(() => {
    const out: Record<string, string[]> = {};
    for (const p of problems) if (p.node) (out[p.node] ||= []).push(p.message);
    return out;
  }, [problems]);
  const whole = problems.filter((p) => !p.node || !nodes.some((n) => n.id === p.node));
  const view = useMemo<View>(
    () => ({ problems: byNode, states: nodeStates, entry, labels: modelLabels, compact: readOnly }),
    [byNode, nodeStates, entry, modelLabels, readOnly],
  );

  const removeNodes = (ids: string[]) => {
    if (!ids.length) return;
    const gone = new Set(ids);
    // Functional updates: React Flow can report a removal in the same tick as other changes.
    setFlowNodes((ns) => ns.filter((f) => !gone.has(f.id)));
    setEdges((es) => es.filter((e) => !gone.has(e.from) && !gone.has(e.to)));
    if (gone.has(entry)) setEntry(nodes.find((n) => !gone.has(n.id))?.id ?? "");
    if (selectedId && gone.has(selectedId)) setSelectedId(null);
    touch(true);
  };

  const onNodesChange = (changes: NodeChange<FlowNode>[]) => {
    const removed = changes.filter((c) => c.type === "remove").map((c) => c.id);
    const rest = changes.filter((c) => c.type !== "remove");
    if (rest.length) setFlowNodes((ns) => applyNodeChanges(rest, ns));
    if (rest.some((c) => c.type === "position" && c.position)) touch();
    removeNodes(removed);
  };

  const onEdgesChange = (changes: EdgeChange[]) => {
    for (const c of changes) if (c.type === "select") setSelectedEdge(c.selected ? c.id : null);
    const removed = new Set(changes.filter((c) => c.type === "remove").map((c) => c.id));
    if (removed.size) {
      setEdges((es) => es.filter((e) => !removed.has(edgeId(e))));
      touch(true);
    }
  };

  const connect = (from: string, to: string) => {
    const e = newEdge(nodes, edges, from, to);
    if (!e) return;
    setEdges([...edges, e]);
    touch(true);
  };

  // With an agent open, adding one means "and then this": it stands right after that agent and
  // receives its work. With none open it stands on its own, at the end.
  const add = (kind: AgentNodeKind) => {
    const n = blankNode(kind, nodes);
    const from = nodes.find((x) => x.id === selectedId);
    if (from) {
      n.position = after(nodes, from.position);
      setEdges([...edges, newEdge([...nodes, n], edges, from.id, n.id)!]);
    }
    setFlowNodes([...flowNodes.map((f) => ({ ...f, selected: false })), { ...toFlowNode(n), selected: true }]);
    if (!entry) setEntry(n.id);
    setSelectedId(n.id);
    touch(true);
    // New agents go to the right of the rest, often past the edge of the view (and the
    // settings panel narrows it). Centre on the new one at a readable zoom: fitting the
    // whole team into the narrowed canvas shrank four agents' text to ~7px.
    const at = { x: n.position.x + 105, y: n.position.y + 40 };
    setTimeout(() => void instance.current?.setCenter(at.x, at.y, { zoom: 0.9, duration: 200 }), 60);
  };

  const patchNode = (id: string, patch: Partial<AgentNode>) => {
    // Spread the flow node so React Flow keeps its measured size.
    setFlowNodes((ns) => ns.map((f) => (f.id === id ? { ...f, data: { node: { ...f.data.node, ...patch } } } : f)));
    touch();
  };

  const patchEdge = (target: AgentEdge, patch: Partial<AgentEdge>) => {
    setEdges((es) => es.map((e) => (edgeId(e) === edgeId(target) ? { ...e, ...patch } : e)));
    touch();
  };

  const tidy = () => {
    const placed = new Map(arrange(nodes, edges).map((n) => [n.id, n.position]));
    setFlowNodes((ns) => ns.map((f) => ({ ...f, position: placed.get(f.id)! })));
    touch(true);
    setTimeout(() => void instance.current?.fitView({ padding: 0.25, maxZoom: 1, duration: 200 }), 60);
  };

  // Opening the settings takes 320px off the right side, which used to cover the very agent
  // the user had just clicked. Move the diagram by as much as it takes to show it.
  const openSettings = (id: string) => {
    setSelectedId(id);
    setTimeout(() => {
      const box = diagram.current?.getBoundingClientRect();
      const at = [...(diagram.current?.querySelectorAll<HTMLElement>(".react-flow__node") ?? [])]
        .find((el) => el.dataset.id === id)?.getBoundingClientRect();
      if (!box?.width || !at || !instance.current) return;
      const dx = Math.min(0, box.right - 20 - at.right) || Math.max(0, box.left + 20 - at.left);
      const dy = Math.min(0, box.bottom - 20 - at.bottom) || Math.max(0, box.top + 20 - at.top);
      if (!dx && !dy) return;
      const view = instance.current.getViewport();
      void instance.current.setViewport({ ...view, x: view.x + dx, y: view.y + dy }, { duration: 200 });
    }, 60);
  };

  // Cmd/Ctrl+Z works anywhere on the page except inside a field, which undoes its own typing.
  const keys = useRef((_e: KeyboardEvent) => {});
  useEffect(() => {
    keys.current = (e) => {
      if (readOnly || !(e.metaKey || e.ctrlKey) || e.altKey || e.key.toLowerCase() !== "z") return;
      if ((e.target as HTMLElement | null)?.closest?.("input, textarea, select, [contenteditable]")) return;
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keys.current(e);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const selected = nodes.find((n) => n.id === selectedId);

  const flow = (
    <ViewCtx.Provider value={view}>
      <ReactFlow<FlowNode>
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={(c: Connection) => connect(c.source, c.target)}
        onNodeClick={(_, n) => openSettings(n.id)}
        onEdgeClick={(_, e) => openSettings(e.source)}
        onPaneClick={() => setSelectedId(null)}
        onInit={(rf) => (instance.current = rf)}
        fitView
        fitViewOptions={readOnly ? galleryFit : { padding: 0.25, maxZoom: 1 }}
        // The default floor (0.5) stops a five-agent pattern shrinking into its gallery card.
        minZoom={readOnly ? 0.05 : 0.2}
        nodesDraggable={!readOnly}
        nodesConnectable={!readOnly}
        elementsSelectable={!readOnly}
        panOnDrag={!readOnly}
        zoomOnScroll={!readOnly}
        zoomOnPinch={!readOnly}
        zoomOnDoubleClick={!readOnly}
        preventScrolling={!readOnly}
        deleteKeyCode={readOnly ? null : ["Backspace", "Delete"]}
        proOptions={{ hideAttribution: readOnly }}
      >
        {!readOnly && <Background gap={20} size={1} />}
        {!readOnly && <Controls showInteractive={false} />}
        {!readOnly && (
          <Panel position="top-right" className="ag-tools-bar">
            <button className="artifact-icon-btn" data-testid="agent-undo" aria-label={t("Undo")} title={t("Undo")}
              disabled={!canStep.undo} onClick={undo}><Icon name="undo" size={15} /></button>
            <button className="artifact-icon-btn" data-testid="agent-redo" aria-label={t("Redo")} title={t("Redo")}
              disabled={!canStep.redo} onClick={redo}><Icon name="redo" size={15} /></button>
            <button className="btn sm" data-testid="agent-tidy" title={t("Line the agents up in the order they work")}
              disabled={nodes.length < 2} onClick={tidy}>{t("Tidy up")}</button>
          </Panel>
        )}
      </ReactFlow>
    </ViewCtx.Provider>
  );

  if (readOnly) {
    const ys = flowNodes.map((n) => n.position.y);
    return <div ref={diagram} className={Math.max(...ys) - Math.min(...ys) > 160 ? "ag-mini branched" : "ag-mini"}>{flow}</div>;
  }

  return (
    <div className="ag-canvas" data-testid="agent-canvas">
      <div className="ag-palette" data-testid="agent-palette">
        <span className="ag-palette-label">
          Add <KindsTip />
        </span>
        {KINDS.map((k) => (
          <button
            key={k}
            className={`btn sm ag-palette-btn kind-${k}`}
            data-testid={`agent-add-${k}`}
            title={KIND_HELP[k]}
            onClick={() => add(k)}
          >
            {KIND_LABELS[k]}
          </button>
        ))}
        <span className="ag-palette-hint">
          Drag from a node's right edge to another node to connect them. <BuildGuideTip />
        </span>
      </div>
      {whole.length > 0 && (
        <div className="ag-problems" data-testid="agent-problems" role="status">
          <strong>Before this can run:</strong>{" "}
          {whole.map((p) => p.message).join(" ")}
        </div>
      )}
      <div className="ag-canvas-body">
        <div className="ag-flow" ref={diagram} onKeyDown={(e) => {
          // Tab reaches each agent; Enter opens its settings, as a click does.
          const at = e.target as HTMLElement;
          if (e.key === "Enter" && at.classList.contains("react-flow__node") && at.dataset.id) openSettings(at.dataset.id);
        }}>{flow}</div>
        {selected && (
          <NodeInspector
            key={selected.id}
            node={selected}
            nodes={nodes}
            edges={edges}
            isEntry={entry === selected.id}
            problems={byNode[selected.id] || []}
            models={models}
            modelLabels={modelLabels}
            defaultModel={defaultModel}
            codingAgents={codingAgents}
            onChange={(patch) => patchNode(selected.id, patch)}
            onEdgeChange={patchEdge}
            onConnect={(to) => connect(selected.id, to)}
            onRemoveEdge={(e) => {
              setEdges(edges.filter((x) => edgeId(x) !== edgeId(e)));
              touch(true);
            }}
            onMakeEntry={() => {
              setEntry(selected.id);
              touch(true);
            }}
            onDelete={() => removeNodes([selected.id])}
            onClose={() => setSelectedId(null)}
          />
        )}
      </div>
    </div>
  );
}
