import { Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import { shownEdges } from '../lib/claimHolds';
import { greyClaimNode, withPrivateClaims } from '../lib/exposure';

// Get claim graph - returns nodes directly connected to a claim
export async function getClaimGraph(req: Request, res: Response): Promise<Response | void> {
  try {
    const { claimId } = req.params;
    const numericClaimId = parseInt(claimId, 10);
    
    if (isNaN(numericClaimId)) {
      return res.status(400).json({ error: 'Invalid claim ID' });
    }

    // First get edges for this claim to find connected nodes
    const claimEdges = await prisma.edge.findMany({
      where: { claimId: numericClaimId },
      select: { startNodeId: true, endNodeId: true }
    });

    // Extract unique node IDs
    const nodeIds = new Set<number>();
    claimEdges.forEach(e => {
      nodeIds.add(e.startNodeId);
      if (e.endNodeId !== null) {
        nodeIds.add(e.endNodeId);
      }
    });
    // A private claim: greyed, between the public nodes it connects
    const grey = nodeIds.size === 0 ? await greyClaimNode(numericClaimId) : null;
    if (grey && !grey.edgesFrom.length) {
      return res.json({ nodes: [grey], count: 1 });
    }
    grey?.edgesFrom.forEach(e => nodeIds.add(e.endNodeId));

    if (nodeIds.size === 0) {
      return res.json({ nodes: [], count: 0 });
    }

    // Get all nodes and their edges
    const shown = await shownEdges(numericClaimId);
    const nodes = await prisma.node.findMany({
      where: {
        id: { in: Array.from(nodeIds) }
      },
      include: {
        edgesFrom: {
          where: shown,
          include: {
            startNode: true,
            endNode: true,
          },
          take: 50
        },
        edgesTo: {
          where: shown,
          include: {
            startNode: true,
            endNode: true,
          },
          take: 50
        },
      },
    });

    const shownNodes = [...(grey ? [grey] : []), ...(await withPrivateClaims(nodes, 50, numericClaimId))];
    return res.json({
      nodes: shownNodes,
      count: shownNodes.length,
    });
  } catch (error) {
    console.error('Error fetching claim graph:', error);
    return res.status(500).json({ error: 'Failed to fetch claim graph' });
  }
}
