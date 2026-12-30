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
  return input.updateProject(projectId, { characterLockRepair: {
    canvasId, nodeId, characterId,
    selected: selectedKey,
    candidates: matches.map(({ entity }) => lockCandidateKey(entity)).sort(),
    ...(sameVisual.length > 1 ? {
      selectedEntityId: sameVisual.filter(({ entity }) => entity.id === selected.id).length === 1 ? selected.id : undefined,
      selectedVoiceId: lockCandidateVoice(selected),
      candidateVoices: sameVisual.map(({ entity }) => lockCandidateVoice(entity)).sort(),
    } : {}),
    scope: confirmProject ? 'project' : 'shot',
  } });
}
