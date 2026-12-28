import { Component, lazy, Suspense, type ReactNode } from 'react';
import type { NodeProps } from '@xyflow/react';
import { Button } from 'open-design-ui/button';
import type { CanvasNodeData } from '@shared/types';
import { useI18n } from '@/store/useI18n';
import { NodeFrame } from './NodeFrame';

function loadStage() {
  return lazy(() => import('./Stage3DNode').then(module => ({ default: module.Stage3DNode })));
}

// Keep both handles mounted so React Flow can measure and connect the node.
function StagePlaceholder({ node, retry }: { node: NodeProps; retry?: () => void }) {
  const desk = useI18n().director3d;
  return (
    <NodeFrame id={node.id} nodeType="stage3d" data={node.data as CanvasNodeData}
      selected={node.selected} wide widthOverride={380}>
      <div role="status" className="otv-stage3d-placeholder">
        {retry ? (
          <Button className="nodrag" onClick={retry}>
            {desk.retryStage}
          </Button>
        ) : (desk.loadingStage)}
      </div>
    </NodeFrame>
  );
}

export class Stage3DNode extends Component<NodeProps> {
  state = { failed: false, Stage: loadStage() };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render(): ReactNode {
    const { failed, Stage } = this.state;
    if (failed) {
      // React.lazy caches rejections. Retry with a fresh lazy type, locally.
      return <StagePlaceholder node={this.props} retry={() => this.setState({ failed: false, Stage: loadStage() })} />;
    }
    return (
      <Suspense fallback={<StagePlaceholder node={this.props} />}>
        <Stage {...this.props} />
      </Suspense>
    );
  }
}
