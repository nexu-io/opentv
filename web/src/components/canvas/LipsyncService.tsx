import type { CanvasNode, ModelDescriptor, ProviderConfig } from '@shared/types';
import { reconcileNodeParamsForModel } from '@shared/model-capabilities';
import { syncDestination } from '@shared/sync-lipsync';
import { SelectDropdown } from '../common/SelectDropdown';
import { useI18n } from '../../store/useI18n';
import { lipsyncModel } from './nodeModeSelection';

export function lipsyncServicePatch(node: CanvasNode, model: ModelDescriptor) {
  const selection = { model: model.id, providerId: model.providerId };
  return model.compatible?.protocol === 'sync-lipsync' ? { ...selection, batchCount: 1, generateAudio: false }
    : { ...selection, ...reconcileNodeParamsForModel('video', node.data, model) };
}

export function LipsyncService({ node, currentModel, models, providers, disabled, onSelect }: {
  node: CanvasNode;
  currentModel?: ModelDescriptor;
  models: ModelDescriptor[];
  providers: ProviderConfig[];
  disabled: boolean;
  onSelect: (model: ModelDescriptor) => void;
}) {
  const t = useI18n().lipSync;
  const providerId = node.data.providerId ?? currentModel?.providerId ?? 'atlascloud';
  const choices = providers.flatMap(provider => {
    const model = lipsyncModel(provider, { ...node.data, providerId }, models);
    return model ? [{ value: provider.id, shortLabel: provider.name,
      label: [provider.name, provider.baseUrl && URL.parse(provider.baseUrl)?.host].filter(Boolean).join(' · '), model, destination: syncDestination(provider, model) }] : [];
  });
  const selected = choices.find(c => c.value === providerId && c.model.id === (currentModel?.id ?? node.data.model));
  return (
    <div className="otv-dock-status-banner" data-testid="lip-service">
      <SelectDropdown testId="lip-service-picker" size="xs" style={{ flexShrink: 0, maxWidth: 180 }} ariaLabel={t.service} placeholder={t.service} disabled={disabled || !choices.length}
        options={choices} value={selected?.value ?? ''} onValueChange={id => {
          const choice = choices.find(c => c.value === id);
          if (choice) onSelect(choice.model);
        }} />
      {selected?.destination ? (
        <span>{selected.destination.host} · {selected.destination.replicate ? t.replicateStorage : t.storage} {t.trim}</span>
      ) : !selected && <span>{t.unavailable}</span>}
    </div>
  );
}
