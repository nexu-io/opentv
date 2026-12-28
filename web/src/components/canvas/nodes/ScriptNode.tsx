import React, { useState } from 'react';
import type { NodeProps } from '@xyflow/react';
import RiAddLine from 'open-design-ui/icons/add-line';
import RiAlignLeft from 'open-design-ui/icons/align-left';
import RiArrowRightSLine from 'open-design-ui/icons/arrow-right-s-line';
import RiEditLine from 'open-design-ui/icons/edit-line';
import RiFilmLine from 'open-design-ui/icons/film-line';
import RiGroupLine from 'open-design-ui/icons/group-line';
import RiSparkling2Line from 'open-design-ui/icons/sparkling-2-line';
import RiUserLine from 'open-design-ui/icons/user-line';
import { Button } from 'open-design-ui/button';
import type { CanvasNodeData, ScriptShot } from '@shared/types';
import { getMaterialCategoryIcon } from '@/components/common/MaterialVisualPreview';
import { useAppStore } from '@/store/useAppStore';
import shotNames from '@shared/shot-names.json';
import { useI18n } from '@/store/useI18n';
import { ScriptShotDialog } from './ScriptShotDialog';
import { hasShotConflict, scriptShotPatch, shotDialogue, shotScene } from './scriptShotEdit';
import { NodeFrame } from './NodeFrame';

export const ScriptNode: React.FC<NodeProps> = ({ id, data, selected }) => {
  const nodeData = data as CanvasNodeData;
  const locale = useAppStore((s) => s.locale);
  const project = useAppStore((s) => s.getActiveProject());
  const updateNode = useAppStore((s) => s.updateNode);
  const runNode = useAppStore((s) => s.runNode);
  const selectNode = useAppStore((s) => s.selectNode);
  const extractEntities = useAppStore((s) => s.extractEntities);
  const [extracting, setExtracting] = useState(false);

  const copy = useI18n().scriptShots;
  const [editor, setEditor] = useState<{ shot: ScriptShot; position?: number }>();
  const busy = nodeData.status === 'running' || nodeData.status === 'queued';
  React.useEffect(() => {
    if (busy) setEditor(undefined);
  }, [busy]);
  const shots = nodeData.scriptShots ?? [];
  const conflict = !!editor && hasShotConflict(shots, editor);
  const entities = project?.entities ?? [];
  const promptTrim = (nodeData.prompt ?? '').trim();
  const outputTrim = (nodeData.outputText ?? '').trim();
  const showEmptyTry = shots.length === 0 && !promptTrim && !outputTrim;

  const handleExtract = async (overrideText?: string) => {
    const sourceText =
      overrideText?.trim() ||
      (nodeData.mode === 'manual' && outputTrim) ||
      promptTrim ||
      outputTrim ||
      shots.map((s) => `${s.title}: ${s.visualPrompt || s.scene} ${s.dialogue ?? ''}`).join('\n');
    if (!sourceText.trim() || extracting) return;
    setExtracting(true);
    try {
      await extractEntities({ text: sourceText, createCharacterNodes: true });
    } finally {
      setExtracting(false);
    }
  };

  const addShot = () => {
    const index = shots.reduce((max, shot) => Math.max(max, shot.index), 0) + 1;
    setEditor({ shot: {
      id: 'shot-' + (globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)),
      index, title: shotNames[locale].shot + ' ' + index,
      scene: '', visualPrompt: '', dialogue: '', durationSec: 5,
    } });
  };

  const saveShot = (shot: ScriptShot) => {
    if (!editor || conflict) return;
    const patch = scriptShotPatch(shots, editor, shot);
    if (patch) updateNode(id, patch, true, true);
    setEditor(undefined);
  };

  const manualButton = (
    <Button type="button" variant="plain" size="xs" className="otv-empty-try-row" disabled={busy}
      onClick={e => { e.stopPropagation(); addShot(); }}>
      <RiAddLine size={13} aria-hidden="true" />
      <span className="otv-empty-try-label">{copy.add}</span>
      <RiArrowRightSLine size={12} className="otv-empty-try-arrow" aria-hidden="true" />
    </Button>
  );

  const handleGenerateShotsFromScript = () => {
    if (!promptTrim) {
      const starter = copy.sampleScript;
      updateNode(id, { prompt: starter });
      selectNode(id);
      return;
    }
    void runNode(id);
  };

  const handleQuickExtract = () => {
    const existing = promptTrim || outputTrim;
    if (!existing) {
      const starter = copy.sampleScript;
      updateNode(id, { prompt: starter });
      void handleExtract(starter);
      return;
    }
    void handleExtract(existing);
  };

  return (
    <NodeFrame
      id={id}
      nodeType="script"
      data={nodeData}
      selected={selected}
      wide={!showEmptyTry}
      mediaFrameless={showEmptyTry}
      widthOverride={showEmptyTry ? 292 : undefined}
      layoutSignature={showEmptyTry ? 'empty' : shots.length > 0 ? `shots-${shots.length}` : 'text'}
      eyebrowRight={shots.length > 0 ? copy.count(shots.length) : undefined}
    >
      {shots.length > 0 ? (
        <div className="nodrag nowheel" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-6)', maxHeight: 224, overflowY: 'auto' }}>
          {shots.map((shot, position) => {
            const dialogue = shotDialogue(shot);
            return (
              <Button key={shot.id + ':' + position} type="button" variant="plain" className="otv-shot-mini" disabled={busy}
                title={copy.edit} onClick={() => setEditor({ shot, position })}>
                <span className="otv-shot-header">
                  <strong>#{shot.index} {shot.title}</strong>
                  <span>{shot.durationSec}s</span>
                  <RiEditLine size={13} aria-hidden="true" />
                </span>
                {shot.camera && <span className="otv-subtle">{shot.camera}</span>}
                <span className="otv-muted">{shotScene(shot)}</span>
                {dialogue && <span className="otv-subtle">{dialogue}</span>}
              </Button>
            );
          })}
        </div>
      ) : showEmptyTry ? (
        <div className="otv-media-empty otv-media-empty-rich otv-script-empty-rich" style={{ minHeight: 236 }}>
          <div className="otv-empty-stage-center">
            <span className="otv-empty-stage-glyph" aria-hidden="true">
              <RiAlignLeft size={44} />
            </span>
          </div>

          <div className="otv-empty-try-section nodrag">
            <span className="otv-empty-try-kicker">{copy.tryLabel}</span>
            <div className="otv-empty-try-list">
              {manualButton}
              <Button
                type="button"
                variant="plain"
                size="xs"
                className="otv-empty-try-row"
                onClick={(e) => {
                  e.stopPropagation();
                  updateNode(id, { prompt: copy.sampleScript });
                  selectNode(id);
                }}
              >
                <RiSparkling2Line size={13} aria-hidden="true" />
                <span className="otv-empty-try-label">
                  {copy.fromScript}
                </span>
                <RiArrowRightSLine size={12} className="otv-empty-try-arrow" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="plain"
                size="xs"
                className="otv-empty-try-row"
                onClick={(e) => {
                  e.stopPropagation();
                  updateNode(id, { prompt: copy.sampleCharacters });
                  selectNode(id);
                }}
              >
                <RiUserLine size={13} aria-hidden="true" />
                <span className="otv-empty-try-label">
                  {copy.fromCharacter}
                </span>
                <RiArrowRightSLine size={12} className="otv-empty-try-arrow" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="plain"
                size="xs"
                className="otv-empty-try-row"
                onClick={(e) => {
                  e.stopPropagation();
                  updateNode(id, { prompt: copy.sampleDrama });
                  selectNode(id);
                }}
              >
                <RiFilmLine size={13} aria-hidden="true" />
                <span className="otv-empty-try-label">
                  {copy.fromDrama}
                </span>
                <RiArrowRightSLine size={12} className="otv-empty-try-arrow" aria-hidden="true" />
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <>
          <textarea
            className="otv-node-clean-textarea nodrag nowheel"
            rows={4}
            value={nodeData.prompt ?? ''}
            onChange={(e) => updateNode(id, { prompt: e.target.value })}
            placeholder={copy.scriptHint}
          />

          {outputTrim && outputTrim !== promptTrim && (
            <div className="otv-node-output-note nodrag nowheel">
              {nodeData.outputText}
            </div>
          )}

          <div className="otv-empty-try-list nodrag">
            <Button
              type="button"
              variant="plain"
              size="xs"
              className="otv-empty-try-row"
              onClick={(e) => {
                e.stopPropagation();
                handleGenerateShotsFromScript();
              }}
            >
              <RiSparkling2Line size={13} aria-hidden="true" />
              <span className="otv-empty-try-label">
                {copy.generate}
              </span>
              <RiArrowRightSLine size={12} className="otv-empty-try-arrow" aria-hidden="true" />
            </Button>

            {manualButton}

            <Button
              type="button"
              variant="plain"
              size="xs"
              className="otv-empty-try-row"
              loading={extracting}
              onClick={(e) => {
                e.stopPropagation();
                handleQuickExtract();
              }}
            >
              {!extracting && getMaterialCategoryIcon('character', 13)}
              <span className="otv-empty-try-label">
                {copy.extractSheet}
              </span>
              <RiArrowRightSLine size={12} className="otv-empty-try-arrow" aria-hidden="true" />
            </Button>
          </div>
        </>
      )}

      {entities.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-4)', flexWrap: 'wrap' }}>
          {entities.slice(0, 6).map((ent) => (
            <span
              key={ent.id}
              className="otv-node-entity-tag"
              title={ent.description}
            >
              {ent.name}
            </span>
          ))}
        </div>
      )}

      {shots.length > 0 && (
        <div className="otv-node-footer-actions nodrag">
          <Button type="button" variant="secondary" size="sm" onClick={addShot} disabled={busy} style={{ flex: '1 1 0', height: 32 }}>
            <RiAddLine size={12} aria-hidden="true" />
            <span>{copy.append} ({shots.length})</span>
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={extracting}
            style={{ flex: '0 0 auto', height: 32 }}
            onClick={() => void handleExtract()}
          >
            {!extracting && <RiGroupLine size={12} aria-hidden="true" />}
            <span>{copy.entities}</span>
          </Button>
        </div>
      )}
      {editor && !busy && (
        <ScriptShotDialog shot={editor.shot} adding={editor.position === undefined} story={promptTrim}
          conflict={conflict} onSave={saveShot} onCancel={() => setEditor(undefined)} />
      )}
    </NodeFrame>
  );
};
