import { useState } from 'react';
import { Button } from 'open-design-ui/button';
import { savedRecoveryKey } from '../../store/homeRecovery';
import { homeOwnerUnknown } from '../../store/draftScope';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';

export function HomeRecovery() {
  const key = useAppStore(s => {
    if (!s.standalone) return;
    // A locked composer already displays the unassigned draft after reopening.
    if (s.accountStatus && homeOwnerUnknown(s.accountStatus)) return;
    return savedRecoveryKey(s.accountStatus);
  });
  return key ? <SavedRecovery key={key} storageKey={key} /> : null;
}

function SavedRecovery({ storageKey }: { storageKey: string }) {
  const preferences = useAppStore(s => s.preferences);
  const read = () => preferences.get(storageKey) ?? '';
  const [text, setText] = useState(() => {
    try { return read(); }
    catch { // fail-open: Unavailable storage must not block the composer.
      return '';
    }
  });
  if (!text) return null;
  function dismiss() {
    if (savedRecoveryKey(useAppStore.getState().accountStatus) !== storageKey) return;
    try {
      const latest = read();
      if (latest !== text) return setText(latest);
      preferences.set(storageKey, '');
      setText('');
    } catch {
      // fail-open: Keep the recovered text visible if storage is unavailable.
      return;
    }
  }
  return <RecoveredCopy text={text} onDismiss={dismiss} />;
}

function RecoveredCopy({ text, onDismiss }: { text: string; onDismiss: () => void }) {
  const t = useI18n().home;
  return (
    <details className="otv-card otv-card-pad">
      <summary>{t.recoveredWriting}</summary>
      <textarea readOnly aria-label={t.recoveredWriting} value={text} data-testid="home-recovered-draft" />
      <Button type="button" size="sm" variant="secondary" onClick={onDismiss} data-testid="home-dismiss-recovery">
        {t.removeRecovery}
      </Button>
    </details>
  );
}
