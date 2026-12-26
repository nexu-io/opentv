import { Alert } from 'open-design-ui/alert';
import { remakeErrorMessage } from '../../api/remake';
import { useI18n } from '../../store/useI18n';
import { CreationFailure } from '../common/CreationFailure';

export function AnalysisFailure({ failure }: { failure: string | { error: unknown } }) {
  const { creationFailure, remake: { studio } } = useI18n();
  if (typeof failure === 'string') return <Alert variant="error" description={failure} />;
  const { error } = failure;
  const detail = error instanceof Error ? error.message : undefined;
  const hint = remakeErrorMessage(error, creationFailure.analysis, studio.linkErrors);
  return <CreationFailure message={hint === detail ? creationFailure.analysis : hint} detail={detail} />;
}
