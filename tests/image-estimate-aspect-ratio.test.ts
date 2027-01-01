import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTv104Fixture } from './helpers/opendesign-workspace-fixture.ts';
import { resolveEffectiveNodeSpecs } from '../shared/canvas-node-specs.ts';
import { buildMediaEstimateRequest } from '../shared/media-estimate.ts';
import type { AspectRatio } from '../shared/types.ts';
import { dockEstimateNode, dockSpecChoices } from '../web/src/components/canvas/dockSpecChoices.ts';
import {
  clearOpenDesignCaches,
  getAccountStatus,
  normalizeOpenDesignRow,
} from '../server/providers/opendesign.ts';

const NANO_BANANA_3_ROW = {
  model: 'nano-banana-3',
  kind: 'image',
  display_name: 'Nano Banana 3',
  capabilities: {
    edits: true,
    max_input_images: 14,
    sizes: { values: ['1K', '2K', '4K'], default: '1K' },
    profiles: {
      generations: {
        profiles: [
          { aspect_ratio: '16:9', resolution: '1K' },
          { aspect_ratio: '16:9', resolution: '2K' },
          { aspect_ratio: '9:16', resolution: '1K' },
        ],
        default: { aspect_ratio: '16:9', resolution: '1K' },
      },
    },
  },
};

const SEEDREAM_FLASH_ROW = {
  model: 'seedream-5.0-flash',
  kind: 'image',
  display_name: 'Seedream 5.0 Flash',
  capabilities: {
    edits: true,
    max_input_images: 10,
    sizes: { values: ['1K', '1.5K', '2K'], default: '1K' },
  },
};

const RATIOS_ONLY_ROW = {
  model: 'img-ratios-only',
  kind: 'image',
  capabilities: {
    sizes: { values: ['1K', '2K'], default: '1K' },
    ratios: { values: ['16:9', '1:1'], default: '16:9' },
  },
};

const RATIOS_ADAPTIVE_ROW = {
  model: 'img-adaptive',
  kind: 'image',
  capabilities: {
    sizes: { values: ['1K', '2K'], default: '1K' },
    ratios: { values: ['16:9', '1:1', 'adaptive'], default: 'adaptive' },
  },
};

describe('Image estimate and generation aspect-ratio parity (#1340)', () => {
  it('aligns image-dock estimate and executor generation ratios for inherited, explicit, and adaptive ratios', async t => {
    const { studio, state } = await createTv104Fixture(t);
    await studio.providers.setActiveOpenDesignWorkspace('ws_free');
    const scopeOpts = { workspaceId: 'ws_free' };
    const cases: Array<{
      label: string;
      row: Record<string, unknown>;
      projectRatio: AspectRatio;
      aspectRatio: AspectRatio | undefined;
      resolution?: string;
      expectedRatio: string | undefined;
      expectedEstimateAspect: string;
    }> = [
      {
        label: 'seedream-5.0-flash inherits 4:3 project ratio',
        row: SEEDREAM_FLASH_ROW, projectRatio: '4:3', aspectRatio: undefined,
        expectedRatio: '4:3', expectedEstimateAspect: '4:3',
      },
      {
        label: 'ratios-only image model inherits 9:16 project ratio',
        row: RATIOS_ONLY_ROW, projectRatio: '9:16', aspectRatio: undefined,
        expectedRatio: '9:16', expectedEstimateAspect: '9:16',
      },
      {
        label: 'ratios-only image model inherits 4:3 project ratio',
        row: RATIOS_ONLY_ROW, projectRatio: '4:3', aspectRatio: undefined,
        expectedRatio: '4:3', expectedEstimateAspect: '4:3',
      },
      {
        label: 'ratios-only image model inherits 2.39:1 project ratio',
        row: RATIOS_ONLY_ROW, projectRatio: '2.39:1', aspectRatio: undefined,
        expectedRatio: '2.39:1', expectedEstimateAspect: '2.39:1',
      },
      {
        label: 'ratios-only image model keeps explicit 1:1 ratio',
        row: RATIOS_ONLY_ROW, projectRatio: '9:16', aspectRatio: '1:1',
        expectedRatio: '1:1', expectedEstimateAspect: '1:1',
      },
      {
        label: 'adaptive-default image model inherits 9:16 project ratio',
        row: RATIOS_ADAPTIVE_ROW, projectRatio: '9:16', aspectRatio: undefined,
        expectedRatio: '9:16', expectedEstimateAspect: '9:16',
      },
      {
        label: 'adaptive-default image model inherits adaptive project ratio',
        row: RATIOS_ADAPTIVE_ROW, projectRatio: 'adaptive' as AspectRatio, aspectRatio: undefined,
        expectedRatio: undefined, expectedEstimateAspect: 'auto',
      },
      {
        label: 'adaptive-default image model normalizes explicit adaptive ratio',
        row: RATIOS_ADAPTIVE_ROW, projectRatio: '16:9', aspectRatio: 'adaptive' as AspectRatio,
        expectedRatio: undefined, expectedEstimateAspect: 'auto',
      },
      {
        label: 'nano-banana-3 inherits 4:3 and falls back to default profile 16:9',
        row: NANO_BANANA_3_ROW, projectRatio: '4:3', aspectRatio: undefined,
        expectedRatio: '16:9', expectedEstimateAspect: '4:3',
      },
      {
        label: 'nano-banana-3 keeps explicit 2K with auto ratio',
        row: NANO_BANANA_3_ROW, projectRatio: '9:16', aspectRatio: 'auto', resolution: '2K',
        expectedRatio: '16:9', expectedEstimateAspect: 'auto',
      },
    ];

    for (const c of cases) {
      clearOpenDesignCaches();
      state.freeModels = [c.row];
      const descriptor = normalizeOpenDesignRow(c.row)!;
      const { accountScope } = await getAccountStatus(true, scopeOpts);

      const { project, canvas } = await studio.store.createProject({ name: c.label, aspectRatio: c.projectRatio });
      const { node, canvas: updatedCanvas } = await studio.store.addNode(project.id, canvas.id, {
        type: 'image',
        position: { x: 0, y: 0 },
        data: {
          label: 'Dock image',
          prompt: 'studio shot',
          model: descriptor.id,
          ...(c.aspectRatio !== undefined ? { aspectRatio: c.aspectRatio } : {}),
          ...(c.resolution !== undefined ? { resolution: c.resolution } : {}),
        },
      });

      const { autoSize, displayData: rawDisplayData } = dockSpecChoices(
        node, descriptor, updatedCanvas, undefined, c.projectRatio,
      );
      const effectiveSpecs = resolveEffectiveNodeSpecs(node, {
        canvas: updatedCanvas, model: descriptor, catalog: [descriptor],
        projectAspectRatio: c.projectRatio, preserveInvalidSaved: true,
      });
      const displayData = {
        ...rawDisplayData,
        ...(effectiveSpecs.mode !== undefined && !rawDisplayData.mode?.trim() ? { mode: effectiveSpecs.mode } : {}),
        ...(effectiveSpecs.aspectRatio !== undefined ? { aspectRatio: effectiveSpecs.aspectRatio } : {}),
        ...(!autoSize && effectiveSpecs.resolution !== undefined ? { resolution: effectiveSpecs.resolution } : {}),
      };
      const estimateNode = dockEstimateNode(node, { ...node, data: displayData });
      const estimateReq = buildMediaEstimateRequest(estimateNode, descriptor, updatedCanvas, c.projectRatio);
      assert.ok(estimateReq, `estimate request built: ${c.label}`);
      assert.equal(estimateReq.aspectRatio, c.expectedEstimateAspect, `estimate request aspect: ${c.label}`);
      const quote = await studio.providers.estimateMediaCostUsd(estimateReq, accountScope);
      assert.equal(quote, 0.001, c.label);
      const estimate = state.estimates.at(-1)!;

      await assert.rejects(
        () => studio.executor.runNode(project.id, canvas.id, node.id),
        /404/,
      );
      const submission = state.imageSubmissions.at(-1)!.body as { output?: { aspect_ratio?: string } };
      const submittedRatio = submission.output?.aspect_ratio;
      assert.equal('ratio' in estimate, c.expectedRatio !== undefined, `estimate ratio presence: ${c.label}`);
      assert.equal(estimate.ratio, c.expectedRatio, `estimate ratio: ${c.label}`);
      assert.equal(submittedRatio, c.expectedRatio, `submission ratio: ${c.label}`);
      assert.equal(estimate.ratio, submittedRatio, `ratio parity: ${c.label}`);
    }
  });
});
