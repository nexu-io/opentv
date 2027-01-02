import { useEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { agentModelRequest } from '@shared/agent-model-id';
import type { AgentSession, AgentTextTarget, CanvasNode, ModelDescriptor } from '@shared/types';
import { api } from '@/api/client';
import { useAppStore } from '@/store/useAppStore';
import { useI18n } from '@/store/useI18n';
import { SelectDropdown } from '../common/SelectDropdown';

export function textServiceId(modelId: string) {
  return modelId.startsWith('opendesign:') ? 'opendesign-account' : agentModelRequest(modelId).providerId;
}

// A result from the previous provider or account must never enable confirmation.
export function useTextTarget(providerId?: string) {
  const providers = useAppStore(s => s.providers);
  const account = useAppStore(s => s.accountStatus);
  const [result, setResult] = useState<{
    providerId: string; providers: typeof providers; account: typeof account; target: AgentTextTarget | null;
  }>();
  useEffect(() => {
    if (!providerId) return;
    let seq = 0;
    const refresh = async () => {
      const request = ++seq;
      const target = await api.getTextTarget(providerId).catch(() => null);
      if (seq === request) setResult({ providerId, providers, account, target: target ?? null });
    };
    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      seq++;
      window.removeEventListener('focus', refresh);
    };
  }, [providerId, providers, account]);
  return result && result.providerId === providerId && result.providers === providers && result.account === account
    ? result.target : undefined;
}

export function TextTargetLabel({ target, isZh }: { target?: AgentTextTarget | null; isZh: boolean }) {
  return <span className="otv-text-target">{target
    ? <>{target.host} · {isZh ? '接入' : 'Endpoint'} {target.endpointId} · {isZh ? '账号' : 'Account'} {target.accountAlias}</>
    : (isZh ? '无法确认接收方' : 'Recipient unavailable')}</span>;
}

type TextModel = Pick<ModelDescriptor, 'id' | 'displayName'> & Partial<ModelDescriptor>;
interface Props {
  session: AgentSession;
  canvasId: string;
  models: TextModel[];
  isZh: boolean;
  nodes: CanvasNode[];
  draft: NonNullable<AgentSession['localDraft']>;
  setInput: (input: string) => void;
  switchTo?: string;
  onSwitch: (id?: string) => void;
  paused: boolean;
  onReturn?: () => void;
}

export function TextService(props: Props) {
  const { session, canvasId, models, isZh, draft, switchTo, onSwitch, paused } = props;
  const t = useI18n().textService;
  const create = useAppStore(s => s.createSession);
  const update = useAppStore(s => s.updateAgentSession);
  const start = useAppStore(s => s.startAgentTurn);
  const stop = useAppStore(s => s.stopAgentSession);
  const toast = useAppStore(s => s.pushToast);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [quote, setQuote] = useState<{ id: string; text: string }>();
  const [preview, setPreview] = useState(false);
  const switching = switchTo !== undefined;
  const candidate = models.find(m => m.id === switchTo);
  const target = useTextTarget(candidate && textServiceId(candidate.id));
  // Text-only chats can only switch through a blank chat, so never resolve a
  // rebind recipient for them.
  const canContinue = !session.textOnly;
  // A paused conversation has no usable recipient yet. Resolve the recipient
  // of its saved model so the user can explicitly rebind and keep the history.
  const resumeTarget = useTextTarget(paused && canContinue && session.modelId ? textServiceId(session.modelId) : undefined);
  const running = session.state === 'running' || session.state === 'waiting';
  const content = draft.content.trim();
  // Keep the original draft even when the user cancels the switch and quits.
  const saveDraft = useRef<Promise<AgentSession | null> | undefined>(undefined);
  useEffect(() => {
    if (!switching && !paused) {
      saveDraft.current = undefined;
      return;
    }
    if (!running && !saveDraft.current && (content || draft.mentions?.length || draft.attachments?.length)) {
      saveDraft.current = update(session.projectId, session.id, { localDraft: draft });
    }
  }, [session.projectId, session.id, update, content, draft, switching, paused, running]);
  const references = props.nodes.flatMap(node => {
    const text = (node.data.outputText || node.data.dialogueText || node.data.prompt || '').trim();
    return text ? [{ id: node.id, label: node.data.label, text }] : [];
  });
  async function commit() {
    if (pending.current || running) return;
    pending.current = true;
    setBusy(true);
    try {
      if (switching) {
        if (!target || !candidate) return;
        if (saveDraft.current && !await saveDraft.current) {
          saveDraft.current = undefined;
          return;
        }
        await create(session.projectId, {
          canvasId, agentId: 'opentv-native', modelId: candidate.id, mode: 'plan',
          textOnlyTarget: target.id, returnSessionId: session.id,
          title: t.title,
        });
        onSwitch();
      } else if (preview && !paused && content) {
        const sent = await start(session.projectId, session.id, {
          canvasId, content, singleReference: quote?.text,
        });
        if (sent) {
          props.setInput('');
          setQuote(undefined);
          setPreview(false);
        }
      }
    } catch {
      toast(t.rebindError, 'error');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  // Explicit consent: keep this conversation (and its messages) and send them
  // to the recipient the preview above displayed.
  async function continueHere() {
    if (pending.current || running || !target || !candidate || !canContinue) return;
    pending.current = true;
    setBusy(true);
    try {
      if (saveDraft.current && !await saveDraft.current) {
        saveDraft.current = undefined;
        return;
      }
      const updated = await update(session.projectId, session.id, {
        modelId: candidate.id, confirmServiceSwitch: target.id,
      });
      if (!updated) throw new Error('Rebind failed');
      onSwitch();
    } catch {
      toast(t.rebindError, 'error');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  // Resume a paused conversation by binding it to the recipient that is
  // currently configured for its saved model.
  async function resume() {
    if (pending.current || running || !resumeTarget || !canContinue) return;
    pending.current = true;
    setBusy(true);
    try {
      if (saveDraft.current && !await saveDraft.current) {
        saveDraft.current = undefined;
        return;
      }
      const updated = await update(session.projectId, session.id, { confirmServiceSwitch: resumeTarget.id });
      if (!updated) throw new Error('Rebind failed');
    } catch {
      toast(t.rebindError, 'error');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  if (switching) {
    return <section className="otv-agent-composer otv-text-service">
      <strong>{t.switchTitle}</strong>
      <div>{t.previous} · <TextTargetLabel target={session.textTarget} isZh={isZh} /></div>
      <SelectDropdown value={candidate?.id ?? ''} onValueChange={onSwitch} disabled={busy}
        placeholder={t.selectModel} ariaLabel={t.newServiceAria}
        options={models.filter(m => textServiceId(m.id)).map(m => ({ value: m.id, label: m.displayName }))} />
      <div>{t.newService} · <TextTargetLabel target={target} isZh={isZh} /></div>
      <p>{canContinue ? t.switchConsent : t.textOnlySwitchNote}</p>
      <div className="otv-text-actions">
        <Button variant="plain" disabled={busy} onClick={() => onSwitch()}>{t.cancel}</Button>
        <Button variant="plain" disabled={!target || busy || running} onClick={() => void commit()}>
          {t.openBlankChat}
        </Button>
        {canContinue && <Button disabled={!target || busy || running} onClick={() => void continueHere()}>
          {t.continueHere}
        </Button>}
      </div>
    </section>;
  }
  return <section className="otv-agent-composer otv-text-service">
    <strong>{paused ? t.pausedTitle
      : preview ? t.reviewTitle : t.title}</strong>
    <div>{models.find(m => m.id === session.modelId)?.displayName} · <TextTargetLabel target={session.textTarget} isZh={isZh} /></div>
    {paused ? <>
      {content && <div>{t.originalDraft}<pre>{content}</pre></div>}
      {canContinue && <div>{t.currentRecipient} · <TextTargetLabel target={resumeTarget} isZh={isZh} /></div>}
      <p>{canContinue ? t.pausedConsent : t.pausedBlankChatOnly}</p></>
      : preview ? <>
        <div>{t.message}<pre>{content}</pre></div>
        <div>{t.oneTimeReference}<pre>{quote?.text || t.none}</pre></div>
        <p>{t.previewHint}</p>
      </> : <>
        <textarea rows={3} value={draft.content} disabled={busy} onChange={e => props.setInput(e.target.value)}
          placeholder={t.placeholder}
          aria-label={t.message} />
        {references.length > 0 && <SelectDropdown size="xs" value={quote?.id ?? ''} disabled={busy}
          ariaLabel={t.oneTimeReference}
          options={[{ value: '', label: t.noCanvasQuote },
            ...references.map(ref => ({ value: ref.id, label: ref.label, disabled: ref.text.length > 8000 }))]}
          onValueChange={id => setQuote(references.find(ref => ref.id === id))} />}
      </>}
    <div className="otv-text-actions">
      {!preview && props.onReturn && <Button variant="plain" disabled={busy} onClick={props.onReturn}>
        {t.backToOriginal}
      </Button>}
      {preview && !paused ? <Button variant="plain" disabled={busy} onClick={() => setPreview(false)}>
        {t.edit}
      </Button> : <Button variant="plain" disabled={busy || running} onClick={() => onSwitch(session.modelId)}>
        {t.selectService}
      </Button>}
      {running ? <Button onClick={() => void stop(session.projectId, session.id)}>{t.stop}</Button>
        : paused ? (canContinue && <Button disabled={!resumeTarget || busy} onClick={() => void resume()}>
          {t.continueInThisChat}
        </Button>)
        : <Button disabled={busy || !content} onClick={() => preview ? void commit() : setPreview(true)}>
          {preview ? t.sendMessage : t.review}
        </Button>}
    </div>
  </section>;
}
