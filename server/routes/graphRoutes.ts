import { Router } from 'express';
import db from '../db/database.ts';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.ts';
import { rebuildUserKnowledgeGraph } from '../services/knowledgeGraphBuilder.ts';

const router = Router();
router.use(requireAuth);

router.get('/', (req: AuthenticatedRequest, res) => {
  const userId = req.user!.id;
  const search = String(req.query.search || '').trim().toLowerCase();
  const showConcepts = req.query.concepts !== 'false';
  const showEntities = req.query.entities !== 'false';
  const showTopics = req.query.topics !== 'false';

  const allowedTypes = new Set<string>(['document']);
  if (showConcepts) allowedTypes.add('concept');
  if (showEntities) allowedTypes.add('entity');
  if (showTopics) allowedTypes.add('topic');

  const rawNodes = db.prepare(`
    SELECT id, document_id, node_type, label, metadata_json, created_at
    FROM graph_nodes
    WHERE user_id = ?
  `).all(userId) as Array<{
    id: string;
    document_id: string | null;
    node_type: string;
    label: string;
    metadata_json: string;
    created_at: string;
  }>;

  const rawEdges = db.prepare(`
    SELECT id, source_node_id, target_node_id, relationship, weight, evidence_location
    FROM graph_edges
    WHERE user_id = ?
  `).all(userId) as Array<{
    id: string;
    source_node_id: string;
    target_node_id: string;
    relationship: string;
    weight: number;
    evidence_location: string | null;
  }>;

  const filteredNodes = rawNodes.filter((n) => {
    if (!allowedTypes.has(n.node_type)) return false;
    if (search && !n.label.toLowerCase().includes(search)) {
      // Keep nodes directly connected to matching nodes via second pass below if needed
      return false;
    }
    return true;
  });

  // If searching, also preserve nodes connected to matched nodes so context remains intact
  let finalNodeIds = new Set(filteredNodes.map((n) => n.id));
  if (search) {
    for (const e of rawEdges) {
      if (finalNodeIds.has(e.source_node_id) || finalNodeIds.has(e.target_node_id)) {
        const s = rawNodes.find((n) => n.id === e.source_node_id);
        const t = rawNodes.find((n) => n.id === e.target_node_id);
        if (s && allowedTypes.has(s.node_type)) finalNodeIds.add(s.id);
        if (t && allowedTypes.has(t.node_type)) finalNodeIds.add(t.id);
      }
    }
  }

  const nodes = rawNodes
    .filter((n) => finalNodeIds.has(n.id))
    .map((n) => {
      let metadata: Record<string, unknown> = {};
      try {
        metadata = JSON.parse(n.metadata_json) as Record<string, unknown>;
      } catch {
        metadata = {};
      }
      return {
        id: n.id,
        documentId: n.document_id,
        nodeType: n.node_type,
        label: n.label,
        metadata,
      };
    });

  const edges = rawEdges.filter((e) => finalNodeIds.has(e.source_node_id) && finalNodeIds.has(e.target_node_id));

  res.json({
    nodes,
    edges,
    totalNodes: rawNodes.length,
    totalEdges: rawEdges.length,
  });
});

router.post('/rebuild', (req: AuthenticatedRequest, res) => {
  rebuildUserKnowledgeGraph(req.user!.id);
  res.json({ ok: true });
});

export default router;
