import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import * as d3 from 'd3';
import {
  BookOpen,
  ExternalLink,
  FileText,
  Lightbulb,
  Maximize2,
  Minimize2,
  Network,
  RefreshCw,
  RotateCcw,
  Search,
  Tag,
  Upload,
} from 'lucide-react';
import { apiFetch } from '../lib/api';

interface ApiGraphNode {
  id: string;
  documentId: string | null;
  nodeType: 'document' | 'concept' | 'entity' | 'topic';
  label: string;
  metadata: Record<string, unknown>;
}

interface ApiGraphEdge {
  id: string;
  source_node_id: string;
  target_node_id: string;
  relationship: string;
  weight: number;
  evidence_location: string | null;
}

interface GraphNodeData extends Record<string, unknown> {
  label: string;
  nodeType: 'document' | 'concept' | 'entity' | 'topic';
  isHighlighted: boolean;
  isDimmed: boolean;
}

function GraphNodeCard({ data }: NodeProps<Node<GraphNodeData>>) {
  const styles: Record<string, { border: string; bg: string; icon: React.ReactNode; typeLabel: string }> = {
    document: {
      border: 'border-violet-600',
      bg: 'bg-violet-600 text-white',
      icon: <FileText className="w-3.5 h-3.5 shrink-0" />,
      typeLabel: 'Document',
    },
    concept: {
      border: 'border-indigo-300 dark:border-indigo-700',
      bg: 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white',
      icon: <Lightbulb className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />,
      typeLabel: 'Concept',
    },
    entity: {
      border: 'border-emerald-300 dark:border-emerald-700',
      bg: 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white',
      icon: <Tag className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />,
      typeLabel: 'Entity',
    },
    topic: {
      border: 'border-amber-300 dark:border-amber-700',
      bg: 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white',
      icon: <BookOpen className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />,
      typeLabel: 'Topic',
    },
  };

  const s = styles[data.nodeType] || styles.concept;

  return (
    <div
      className={`px-3 py-2 rounded-xl border-2 shadow-sm min-w-[140px] max-w-[220px] transition-opacity ${s.bg} ${s.border} ${
        data.isHighlighted ? 'ring-4 ring-violet-400/60 shadow-md' : ''
      } ${data.isDimmed ? 'opacity-35' : 'opacity-100'}`}
    >
      <Handle type="target" position={Position.Top} className="!w-2 !h-2 !bg-violet-400" />
      <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider opacity-80">
        {s.icon}
        <span>{s.typeLabel}</span>
      </div>
      <p className="mt-1 text-xs font-semibold truncate" title={data.label}>
        {data.label}
      </p>
      <Handle type="source" position={Position.Bottom} className="!w-2 !h-2 !bg-violet-400" />
    </div>
  );
}

const nodeTypes = {
  knowledgeNode: GraphNodeCard,
};

function compute2DPositions(
  rawNodes: ApiGraphNode[],
  rawEdges: ApiGraphEdge[],
  layout: 'force' | 'hierarchical' | 'radial'
): Map<string, { x: number; y: number }> {
  const posMap = new Map<string, { x: number; y: number }>();
  if (rawNodes.length === 0) return posMap;

  if (layout === 'hierarchical') {
    const groups: Record<string, ApiGraphNode[]> = { document: [], topic: [], concept: [], entity: [] };
    for (const n of rawNodes) {
      (groups[n.nodeType] || groups.concept).push(n);
    }
    const tiers = [groups.topic, groups.document, groups.concept, groups.entity];
    tiers.forEach((tier, tIdx) => {
      const startX = -((tier.length - 1) * 240) / 2;
      tier.forEach((n, idx) => {
        posMap.set(n.id, { x: startX + idx * 240, y: tIdx * 170 });
      });
    });
    return posMap;
  }

  if (layout === 'radial') {
    const docs = rawNodes.filter((n) => n.nodeType === 'document');
    const others = rawNodes.filter((n) => n.nodeType !== 'document');
    docs.forEach((n, idx) => {
      const angle = (2 * Math.PI * idx) / Math.max(1, docs.length);
      posMap.set(n.id, { x: Math.cos(angle) * 200, y: Math.sin(angle) * 200 });
    });
    others.forEach((n, idx) => {
      const angle = (2 * Math.PI * idx) / Math.max(1, others.length);
      posMap.set(n.id, { x: Math.cos(angle) * 460, y: Math.sin(angle) * 460 });
    });
    return posMap;
  }

  // Deterministic 2D D3 Force-Directed Network Layout (zero globe/sphere)
  interface SimNode extends d3.SimulationNodeDatum {
    id: string;
  }
  const simNodes: SimNode[] = rawNodes.map((n, idx) => ({
    id: n.id,
    x: Math.cos(idx * 0.7) * (140 + idx * 14),
    y: Math.sin(idx * 0.7) * (140 + idx * 14),
  }));
  const simLinks = rawEdges.map((e) => ({
    source: e.source_node_id,
    target: e.target_node_id,
  }));

  const sim = d3
    .forceSimulation(simNodes)
    .force(
      'link',
      d3
        .forceLink<SimNode, { source: string; target: string }>(simLinks)
        .id((d) => d.id)
        .distance(190)
    )
    .force('charge', d3.forceManyBody().strength(-520))
    .force('center', d3.forceCenter(0, 0))
    .force('collide', d3.forceCollide(95))
    .stop();

  for (let i = 0; i < 160; i++) {
    sim.tick();
  }

  for (const sn of simNodes) {
    posMap.set(sn.id, { x: Math.round(sn.x ?? 0), y: Math.round(sn.y ?? 0) });
  }
  return posMap;
}

const EMPTY_NODES: ApiGraphNode[] = [];
const EMPTY_EDGES: ApiGraphEdge[] = [];

function GraphCanvasInner() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const reactFlow = useReactFlow();
  const reactFlowRef = useRef(reactFlow);
  reactFlowRef.current = reactFlow;
  const containerRef = useRef<HTMLDivElement | null>(null);

  const citedDocId = searchParams.get('docId');
  const citedLoc = searchParams.get('loc');
  const citedPage = Number(searchParams.get('page') || 1);

  const [search, setSearch] = useState('');
  const [showConcepts, setShowConcepts] = useState(true);
  const [showEntities, setShowEntities] = useState(true);
  const [showTopics, setShowTopics] = useState(true);
  const [layoutMode, setLayoutMode] = useState<'force' | 'hierarchical' | 'radial'>('force');
  const [layoutResetCounter, setLayoutResetCounter] = useState(0);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const graphQuery = useQuery({
    queryKey: ['knowledge-graph', search, showConcepts, showEntities, showTopics],
    queryFn: () =>
      apiFetch<{ nodes: ApiGraphNode[]; edges: ApiGraphEdge[]; totalNodes: number }>(
        `/api/graph?search=${encodeURIComponent(search)}&concepts=${showConcepts}&entities=${showEntities}&topics=${showTopics}`
      ),
  });

  const rebuildMutation = useMutation({
    mutationFn: () => apiFetch('/api/graph/rebuild', { method: 'POST' }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['knowledge-graph'] });
    },
  });

  const rawNodes = graphQuery.data?.nodes ?? EMPTY_NODES;
  const rawEdges = graphQuery.data?.edges ?? EMPTY_EDGES;

  const focusNodeId = useMemo(() => {
    if (selectedNodeId && rawNodes.some((n) => n.id === selectedNodeId)) return selectedNodeId;
    if (citedDocId) {
      const cited = rawNodes.find((n) => n.documentId === citedDocId);
      if (cited) return cited.id;
    }
    return null;
  }, [selectedNodeId, citedDocId, rawNodes]);

  const connectedNodeIds = useMemo(() => {
    const set = new Set<string>();
    if (!focusNodeId) return set;
    set.add(focusNodeId);
    for (const e of rawEdges) {
      if (e.source_node_id === focusNodeId) set.add(e.target_node_id);
      if (e.target_node_id === focusNodeId) set.add(e.source_node_id);
    }
    return set;
  }, [focusNodeId, rawEdges]);

  const [nodes, setNodes, onNodesChange] = useNodesState<Node<GraphNodeData>>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);

  const positions = useMemo(
    () => compute2DPositions(rawNodes, rawEdges, layoutMode),
    // layoutResetCounter intentionally recomputes fresh coordinates on Reset Layout
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rawNodes, rawEdges, layoutMode, layoutResetCounter]
  );

  // Build/reset nodes and edges only when underlying graph data or layout changes
  useEffect(() => {
    if (rawNodes.length === 0) {
      setNodes([]);
      setEdges([]);
      return;
    }

    const rfNodes: Array<Node<GraphNodeData>> = rawNodes.map((n) => {
      const pos = positions.get(n.id) || { x: 0, y: 0 };
      return {
        id: n.id,
        type: 'knowledgeNode',
        position: pos,
        data: {
          label: n.label,
          nodeType: n.nodeType,
          isHighlighted: false,
          isDimmed: false,
        },
      };
    });

    const rfEdges: Edge[] = rawEdges.map((e) => ({
      id: e.id,
      source: e.source_node_id,
      target: e.target_node_id,
      label: e.relationship,
      animated: false,
      style: {
        stroke: '#94A3B8',
        strokeWidth: 1.2,
        opacity: 0.85,
      },
      labelStyle: { fontSize: 10, fill: '#64748B' },
      markerEnd: { type: MarkerType.ArrowClosed, color: '#94A3B8' },
    }));

    setNodes(rfNodes);
    setEdges(rfEdges);

    if (citedDocId) {
      const citedNode = rfNodes.find((n) => n.id === `gn_doc_${citedDocId}`);
      if (citedNode) {
        setSelectedNodeId(citedNode.id);
        const timer = setTimeout(() => {
          void reactFlowRef.current.setCenter(citedNode.position.x + 90, citedNode.position.y + 30, {
            zoom: 1.05,
            duration: 500,
          });
        }, 120);
        return () => clearTimeout(timer);
      }
    }

    const timer = setTimeout(() => {
      void reactFlowRef.current.fitView({ padding: 0.25, duration: 350 });
    }, 100);
    return () => clearTimeout(timer);
  }, [rawNodes, rawEdges, positions, citedDocId, setNodes, setEdges]);

  // Update highlight/dimming styling without resetting node positions or triggering layout loops
  useEffect(() => {
    if (rawNodes.length === 0) return;

    setNodes((prev) => {
      let changed = false;
      const next = prev.map((node) => {
        const isHighlighted = focusNodeId === node.id;
        const isDimmed = Boolean(focusNodeId) && !connectedNodeIds.has(node.id);
        if (node.data.isHighlighted === isHighlighted && node.data.isDimmed === isDimmed) {
          return node;
        }
        changed = true;
        return {
          ...node,
          data: {
            ...node.data,
            isHighlighted,
            isDimmed,
          },
        };
      });
      return changed ? next : prev;
    });

    setEdges((prev) => {
      let changed = false;
      const next = prev.map((edge) => {
        const touchesFocus =
          Boolean(focusNodeId) && (edge.source === focusNodeId || edge.target === focusNodeId);
        const targetColor = touchesFocus ? '#7C3AED' : '#94A3B8';
        const targetOpacity = focusNodeId && !touchesFocus ? 0.25 : 0.85;
        if (
          Boolean(edge.animated) === touchesFocus &&
          edge.style?.stroke === targetColor &&
          edge.style?.opacity === targetOpacity
        ) {
          return edge;
        }
        changed = true;
        return {
          ...edge,
          animated: touchesFocus,
          style: {
            stroke: targetColor,
            strokeWidth: touchesFocus ? 2.5 : 1.2,
            opacity: targetOpacity,
          },
          markerEnd: { type: MarkerType.ArrowClosed, color: targetColor },
        };
      });
      return changed ? next : prev;
    });
  }, [rawNodes.length, focusNodeId, connectedNodeIds, setNodes, setEdges]);

  const computeAndSetLayout = useCallback(() => {
    setLayoutResetCounter((c) => c + 1);
  }, []);

  const toggleFullscreen = () => {
    if (!document.fullscreenElement && containerRef.current) {
      void containerRef.current.requestFullscreen();
      setIsFullscreen(true);
    } else if (document.fullscreenElement) {
      void document.exitFullscreen();
      setIsFullscreen(false);
    }
  };

  const selectedApiNode = rawNodes.find((n) => n.id === focusNodeId) || null;
  const relatedEdges = useMemo(() => {
    if (!selectedApiNode) return [];
    return rawEdges
      .filter((e) => e.source_node_id === selectedApiNode.id || e.target_node_id === selectedApiNode.id)
      .map((e) => {
        const otherId = e.source_node_id === selectedApiNode.id ? e.target_node_id : e.source_node_id;
        const other = rawNodes.find((n) => n.id === otherId);
        return { edge: e, other };
      })
      .filter((item) => Boolean(item.other));
  }, [selectedApiNode, rawEdges, rawNodes]);

  return (
    <div ref={containerRef} className="max-w-[1440px] mx-auto space-y-4">
      {/* Controls Bar */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative w-56">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search nodes..."
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
            />
          </div>

          <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
            <input type="checkbox" checked={showConcepts} onChange={(e) => setShowConcepts(e.target.checked)} className="accent-violet-600" />
            <span>Concepts</span>
          </label>
          <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
            <input type="checkbox" checked={showEntities} onChange={(e) => setShowEntities(e.target.checked)} className="accent-violet-600" />
            <span>Entities</span>
          </label>
          <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
            <input type="checkbox" checked={showTopics} onChange={(e) => setShowTopics(e.target.checked)} className="accent-violet-600" />
            <span>Topics</span>
          </label>

          <select
            value={layoutMode}
            onChange={(e) => setLayoutMode(e.target.value as 'force' | 'hierarchical' | 'radial')}
            className="px-2.5 py-1.5 text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg"
            aria-label="Graph layout mode"
          >
            <option value="force">2D Force Network</option>
            <option value="hierarchical">2D Hierarchical Tiers</option>
            <option value="radial">2D Radial Cluster</option>
          </select>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => computeAndSetLayout()}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Reset Layout</span>
          </button>
          <button
            type="button"
            onClick={() => void reactFlow.fitView({ padding: 0.25, duration: 300 })}
            className="px-2.5 py-1.5 text-xs font-medium border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            Fit Screen
          </button>
          <button
            type="button"
            onClick={() => rebuildMutation.mutate()}
            disabled={rebuildMutation.isPending}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${rebuildMutation.isPending ? 'animate-spin' : ''}`} />
            <span>Rebuild</span>
          </button>
          <button
            type="button"
            onClick={toggleFullscreen}
            className="p-1.5 border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800"
            aria-label="Toggle fullscreen"
          >
            {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {/* Main Graph + Node Details Split */}
      {graphQuery.isLoading ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-14 text-center text-sm text-slate-500">
          Loading 2D knowledge network...
        </div>
      ) : rawNodes.length === 0 ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-14 text-center">
          <Network className="w-11 h-11 text-slate-300 dark:text-slate-700 mx-auto" />
          <h3 className="mt-3 text-base font-semibold text-slate-900 dark:text-white">
            No knowledge graph nodes yet
          </h3>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
            Upload and index documents to automatically extract real concepts, entities, topics, and cross-document relationships in this 2D knowledge network.
          </p>
          <button
            type="button"
            onClick={() => navigate('/documents')}
            className="mt-5 inline-flex items-center gap-2 px-4 py-2.5 bg-violet-600 hover:bg-violet-700 text-white text-xs font-medium rounded-lg"
          >
            <Upload className="w-4 h-4" />
            <span>Upload Documents</span>
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 h-[calc(100vh-13.5rem)] min-h-[500px]">
          {/* Interactive 2D React Flow Canvas */}
          <div className="lg:col-span-8 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden relative">
            <ReactFlow
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onNodeClick={(_e, node) => setSelectedNodeId(node.id)}
              onPaneClick={() => setSelectedNodeId(null)}
              fitView
              minZoom={0.2}
              maxZoom={2}
            >
              <Background gap={22} size={1} color="#E2E8F0" />
              <Controls />
            </ReactFlow>
          </div>

          {/* Right: Node Inspector & Citation Location Panel */}
          <div className="lg:col-span-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 overflow-y-auto space-y-4">
            {citedDocId && citedLoc && (
              <div className="p-3 rounded-lg bg-violet-50 dark:bg-violet-950/40 border border-violet-200 dark:border-violet-800 space-y-1.5">
                <p className="text-xs font-semibold text-violet-900 dark:text-violet-200">
                  Citation Verification Target
                </p>
                <p className="text-xs text-violet-700 dark:text-violet-300">
                  Cited source location: <span className="font-mono font-semibold">{citedLoc}</span>
                </p>
                <button
                  type="button"
                  onClick={() => navigate(`/documents?preview=${citedDocId}&page=${citedPage}`)}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-violet-700 dark:text-violet-300 hover:underline"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Open Original Document at {citedLoc}</span>
                </button>
              </div>
            )}

            {!selectedApiNode ? (
              <div className="py-12 text-center text-xs text-slate-500 dark:text-slate-400">
                Click any Document, Concept, Entity, or Topic node in the 2D network to inspect extracted metadata and connected references.
              </div>
            ) : (
              <div className="space-y-4">
                <div>
                  <span className="text-[11px] font-mono uppercase text-violet-600 dark:text-violet-400">
                    {selectedApiNode.nodeType} node
                  </span>
                  <h3 className="mt-1 text-base font-semibold text-slate-900 dark:text-white break-words">
                    {selectedApiNode.label}
                  </h3>
                </div>

                {selectedApiNode.nodeType === 'document' && selectedApiNode.documentId && (
                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2 text-xs">
                    <div className="flex justify-between">
                      <span className="text-slate-500">Format</span>
                      <span className="font-mono uppercase">{String(selectedApiNode.metadata.format || '—')}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">Segments / Pages</span>
                      <span className="tabular-nums">{String(selectedApiNode.metadata.pageCount || 1)}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        navigate(
                          `/documents?preview=${selectedApiNode.documentId}&page=${
                            citedDocId === selectedApiNode.documentId ? citedPage : 1
                          }`
                        )
                      }
                      className="w-full mt-2 py-2 px-3 bg-violet-600 hover:bg-violet-700 text-white text-xs font-medium rounded-lg inline-flex items-center justify-center gap-1.5"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>Open Document</span>
                    </button>
                  </div>
                )}

                <div>
                  <p className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-2">
                    Connected Nodes &amp; Relationships ({relatedEdges.length})
                  </p>
                  <div className="space-y-2">
                    {relatedEdges.map(({ edge, other }) => (
                      <button
                        key={edge.id}
                        type="button"
                        onClick={() => other && setSelectedNodeId(other.id)}
                        className="w-full p-2.5 rounded-lg border border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/50 text-left space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-medium text-slate-900 dark:text-white truncate">{other?.label}</span>
                          <span className="text-[10px] uppercase font-mono text-slate-500 shrink-0">
                            {other?.nodeType}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          {edge.relationship} {edge.evidence_location ? `· ${edge.evidence_location}` : ''}
                        </p>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function GraphPage() {
  return (
    <ReactFlowProvider>
      <GraphCanvasInner />
    </ReactFlowProvider>
  );
}
