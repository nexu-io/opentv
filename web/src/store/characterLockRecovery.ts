import { entitiesForId, lockCandidateKey, lockCandidateVoice } from '@shared/entity-references';
import type { StoryEntity } from '@shared/types';
import type { AppState } from './useAppStore';

export async function recoverAmbiguousCharacterLock(input: {
  projectId: string | null;
  canvasId: string;
  nodeId: string;
  entities: readonly StoryEntity[] | undefined;
  characterId: string;
  selected: StoryEntity;
  confirmProject?: () => Promise<boolean>;
  updateProject: AppState['updateProject'];
}): Promise<boolean> {
  const { projectId, canvasId, nodeId, characterId, selected, confirmProject } = input;
  const matches = entitiesForId(input.entities, characterId, canvasId, nodeId);
  if (!projectId || matches.length < 2 || !matches.some(match => match.entity === selected)) return false;
  if (confirmProject && !await confirmProject()) return false;
  const selectedKey = lockCandidateKey(selected);
  const sameVisual = matches.filter(({ entity }) => lockCandidateKey(entity) === selectedKey);
  const selectedVoiceId = lockCandidateVoice(selected);
  // Follow the ID only when the picker could show which character it belongs to.
  // Otherwise the server rejects the choice and the creator sees why.
  const identifiable = sameVisual.every(({ entity }) => entity === selected ||
    (entity.id !== selected.id && lockCandidateVoice(entity) !== selectedVoiceId));
  return input.updateProject(projectId, { characterLockRepair: {
    canvasId, nodeId, characterId,
    selected: selectedKey,
    candidates: matches.map(({ entity }) => lockCandidateKey(entity)).sort(),
    ...(sameVisual.length > 1 ? {
      selectedEntityId: identifiable ? selected.id : undefined,
      selectedVoiceId,
      candidateVoices: sameVisual.map(({ entity }) => lockCandidateVoice(entity)).sort(),
    } : {}),
    scope: confirmProject ? 'project' : 'shot',
  } });
}
