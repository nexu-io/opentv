import { useEffect, useRef } from 'react';
import { Alert } from 'open-design-ui/alert';
import { useI18n } from '../../store/useI18n';

export function CreationFailure({ message, detail }: { message: string; detail?: string }) {
  const t = useI18n().creationFailure;
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    notice.current?.scrollIntoView({ block: 'nearest' });
  }, [message, detail]);
  return (
    <div ref={notice}>
      <Alert variant="error" title={message}>
        {detail && detail !== message && (
          <details style={{ overflowWrap: 'anywhere' }}>
            <summary style={{ cursor: 'pointer' }}>{t.details}</summary>
            <div style={{ whiteSpace: 'pre-wrap', userSelect: 'text' }}>{detail}</div>
          </details>
        )}
      </Alert>
    </div>
  );
}
