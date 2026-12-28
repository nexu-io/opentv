import React, { useMemo, useState } from 'react';
import type { NodeProps } from '@xyflow/react';
import RiFileTextLine from 'open-design-ui/icons/file-text-line';
import { Button } from 'open-design-ui/button';
import type { AssetRef, CanvasNode, CanvasNodeData } from '@shared/types';
import { api } from '@/api/client';
import { useI18n } from '@/store/useI18n';
import { useAppStore } from '@/store/useAppStore';
import { NodeFrame } from './NodeFrame';

export const DirectorNode: React.FC<NodeProps> = ({ id, data, selected }) => {
  const nodeData = data as CanvasNodeData;
  const copy = useI18n().scriptShots;
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const project = useAppStore((s) => s.getActiveProject());
  const canvas = useAppStore((s) => s.getActiveCanvas());
  const runNode = useAppStore((s) => s.runNode);
  const updateNode = useAppStore((s) => s.updateNode);
  const extractEntities = useAppStore((s) => s.extractEntities);
  const [extracting, setExtracting] = useState(false);

  const isRunning = nodeData.status === 'running' || nodeData.status === 'queued';
  const shotCount = nodeData.scriptShots?.length ?? 0;
  const entities = project?.entities ?? [];

  const { upstreamText, upstreamRefImages } = useMemo(() => {
    if (!canvas) {
      return {
        upstreamText: '',
        upstreamRefImages: [] as Array<{ nodeId: string; label: string; url: string }>,
      };
    }
    const byId = new Map<string, CanvasNode>(canvas.nodes.map((n) => [n.id, n]));
    const incoming = canvas.edges
      .filter((e) => e.target === id)
      .map((e) => byId.get(e.source))
      .filter((n): n is CanvasNode => Boolean(n));

    const textParts: string[] = [];
    const seenText = new Set<string>();
    const refImages: Array<{ nodeId: string; label: string; url: string }> = [];
    const seenImgs = new Set<string>();

    for (const up of incoming) {
      if ((up.type === 'text' || up.type === 'script' || up.type === 'director') && !seenText.has(up.id)) {
        seenText.add(up.id);
        const txt = (up.data.outputText || up.data.prompt || '').trim();
        if (txt) textParts.push(txt);
      }
      if ((up.type === 'image' || up.type === 'stage3d') && !seenImgs.has(up.id)) {
        const asset: AssetRef | undefined =
          up.data.outputAssets?.find((a) => a.kind === 'image') ??
          up.data.inputAssets?.find((a) => a.kind === 'image');
        if (asset) {
          seenImgs.add(up.id);
          refImages.push({
            nodeId: up.id,
            label: up.data.label || asset.name,
            url: api.getAssetFileUrl(activeProjectId, asset),
          });
        }
      }
    }

    return { upstreamText: textParts.join('\n\n'), upstreamRefImages: refImages };
  }, [canvas, id, activeProjectId]);

  const handleExtract = async () => {
    const sourceText = nodeData.prompt?.trim() || nodeData.outputText?.trim() || upstreamText;
    if (!sourceText || extracting) return;
    setExtracting(true);
    try {
      await extractEntities({ text: sourceText, createCharacterNodes: true });
    } finally {
      setExtracting(false);
    }
  };

  return (
    <NodeFrame
      id={id}
      nodeType="director"
      data={nodeData}
      selected={selected}
      wide
      eyebrowRight={shotCount > 0 ? copy.count(shotCount) : undefined}
    >
      <textarea
        className="otv-node-clean-textarea nodrag nowheel"
        rows={3}
        value={nodeData.prompt ?? ''}
        onChange={(e) => updateNode(id, { prompt: e.target.value })}
        placeholder={copy.directorHint}
      />

      <label className="nodrag" style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--od-space-6)', fontSize: 'var(--od-text-xs)', cursor: 'pointer' }}>
        <input
          type="checkbox"
          checked={nodeData.autoCreateWorkflow !== false}
          onChange={(e) => updateNode(id, { autoCreateWorkflow: e.target.checked })}
        />
        <span className="otv-muted">{copy.keepBranches}</span>
      </label>

      {(upstreamText || upstreamRefImages.length > 0) && (
        <div className="otv-node-inputs-strip nodrag">
          {upstreamText && (
            <span className="otv-node-input-chip" title={upstreamText}>
              <RiFileTextLine size={11} aria-hidden="true" />
              <span>{copy.brief}</span>
            </span>
          )}
          {upstreamRefImages.map((img) => (
            <span key={img.nodeId} className="otv-node-input-chip" title={img.label}>
              {img.url && <img src={img.url} alt={img.label} className="otv-node-input-thumb" />}
              <span>{img.label}</span>
            </span>
          ))}
        </div>
      )}

      {entities.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-6)', flexWrap: 'wrap' }}>
          {entities.slice(0, 6).map((ent) => (
            <span key={ent.id} className="otv-node-entity-tag" title={ent.description}>
              {ent.name}
            </span>
          ))}
        </div>
      )}

      <div className="otv-node-footer-actions nodrag">
        <Button
          type="button"
          variant="primary"
          size="sm"
          loading={isRunning}
          onClick={() => void runNode(id, { autoCreateWorkflow: nodeData.autoCreateWorkflow !== false })}
          style={{ flex: '1 1 0', height: 32, fontSize: 'var(--od-text-sm)' }}
        >
          <span>{copy.build}</span>
        </Button>

        <Button
          type="button"
          variant="secondary"
          size="sm"
          loading={extracting}
          disabled={!nodeData.prompt?.trim() && !nodeData.outputText?.trim() && !upstreamText}
          style={{ flex: '0 0 auto', height: 32, fontSize: 'var(--od-text-xs)' }}
          onClick={() => void handleExtract()}
          title={copy.extractHint}
        >
          <span>{copy.characters}</span>
        </Button>
      </div>
    </NodeFrame>
  );
};
