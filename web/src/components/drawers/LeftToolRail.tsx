import React from 'react';
import { useI18n } from '@/store/useI18n';
import RiAddBoxLine from 'open-design-ui/icons/add-box-line';
import RiBox3Line from 'open-design-ui/icons/box-3-line';
import RiFunctionLine from 'open-design-ui/icons/function-line';
import RiKeyboardBoxLine from 'open-design-ui/icons/keyboard-box-line';
import RiListIndefinite from 'open-design-ui/icons/list-indefinite';
import RiMultiImageLine from 'open-design-ui/icons/multi-image-line';
import RiQuestionLine from 'open-design-ui/icons/question-line';
import RiSettings3Line from 'open-design-ui/icons/settings-3-line';
import RiShapesLine from 'open-design-ui/icons/shapes-line';
import { Button } from 'open-design-ui/button';
import { cn } from 'open-design-ui/cn';
import { IconButton } from 'open-design-ui/icon-button';
import { useAppStore, type DrawerKind } from '@/store/useAppStore';
import { trackUiClick } from '@/tracking/tracert';
import { useElementViewed } from '@/tracking/useElementViewed';
import { AddNodeDrawer } from './AddNodeDrawer';
import { AllToolsDrawer } from './AllToolsDrawer';
import { AssetLibraryDrawer } from './AssetLibraryDrawer';
import { MaterialSquareDrawer } from './MaterialSquareDrawer';
import { NodeListDrawer } from './NodeListDrawer';
import { LazyStyle } from '../common/LazyStyle';
import floatingDrawersCss from './floating-drawers.css?inline';

export { NodeListDrawer, MaterialSquareDrawer, AssetLibraryDrawer, AddNodeDrawer, AllToolsDrawer };

export const LeftToolRail: React.FC = () => {
  const rail = useI18n().canvasRail;
  const [grids, setGrids] = React.useState<Set<string>>(() => new Set());
  const [folded, setFolded] = React.useState<Set<string>>(() => new Set());
  const activeDrawer = useAppStore((s) => s.activeDrawer);
  const toggleDrawer = useAppStore((s) => s.toggleDrawer);
  const openModal = useAppStore((s) => s.openModal);
  const addNode = useAppStore((s) => s.addNode);
  const requestFocusNode = useAppStore((s) => s.requestFocusNode);
  const pushToast = useAppStore((s) => s.pushToast);

  useElementViewed(
    Boolean(activeDrawer),
    activeDrawer ? `canvas_left_rail:drawer:${activeDrawer}` : null,
    'canvas_left_rail',
    'drawer',
    activeDrawer ? { option_value: activeDrawer } : undefined,
  );

  const handleAddStage3D = () => {
    const pid = useAppStore.getState().activeProjectId;
    const created = addNode('stage3d');
    if (created) {
      trackUiClick('stage3d', 'add_stage3d', {
        trigger: 'left_rail',
        ...(pid ? { work_id: pid } : {}),
      });
      requestFocusNode(created.id);
      pushToast(rail.stageAdded, 'success');
    } else {
      trackUiClick('stage3d', 'open_sculta', {
        trigger: 'left_rail',
        ...(pid ? { work_id: pid } : {}),
      });
      openModal('sculta-3d');
    }
  };

  const topItems: Array<{ id: Exclude<DrawerKind, null>; label: string; icon: React.ReactNode }> = [
    { id: 'nodes', label: rail.nodes, icon: <RiListIndefinite size={16} aria-hidden="true" /> },
    { id: 'materials', label: rail.materials, icon: <RiShapesLine size={16} aria-hidden="true" /> },
    { id: 'assets', label: rail.assets, icon: <RiMultiImageLine size={16} aria-hidden="true" /> },
    { id: 'add', label: rail.add, icon: <RiAddBoxLine size={16} aria-hidden="true" /> },
    { id: 'tools', label: rail.tools, icon: <RiFunctionLine size={16} aria-hidden="true" /> },
  ];

  return (
    <>
      <LazyStyle id="floating-drawers" css={floatingDrawersCss} />
      <nav className="otv-rail" aria-label={rail.label}>
        <div className="otv-rail-group">
          {topItems.map((item) => {
            const active = activeDrawer === item.id;
            return (
              <React.Fragment key={item.id}>
                {item.id === 'add' && (
                  <div className="otv-rail-sep" role="separator" aria-orientation="horizontal" />
                )}
                <Button
                  type="button"
                  variant="plain"
                  className={cn('otv-rail-btn', active && 'active')}
                  onClick={() => {
                    trackUiClick('canvas_left_rail', 'toggle_drawer', {
                      option_value: item.id,
                      trigger: active ? 'close' : 'open',
                    });
                    toggleDrawer(item.id);
                  }}
                  title={item.label}
                  aria-label={item.label}
                  aria-pressed={active}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </Button>
              </React.Fragment>
            );
          })}
          <Button
            type="button"
            variant="plain"
            className="otv-rail-btn"
            onClick={handleAddStage3D}
            title={
              rail.stageHint
            }
            aria-label={rail.stage}
            data-testid="rail-sculta-3d-btn"
          >
            <RiBox3Line size={17} aria-hidden="true" />
            <span>{rail.stageShort}</span>
          </Button>
        </div>

        <div className="otv-rail-group otv-rail-group-bottom">
          <IconButton
            type="button"
            variant="ghost"
            size="xs"
            title={rail.settings}
            aria-label={rail.settings}
            icon={<RiSettings3Line size={15} aria-hidden="true" />}
            onClick={() => {
              trackUiClick('canvas_left_rail', 'open_settings');
              openModal('settings', 'general');
            }}
            data-testid="rail-settings-btn"
          />
          <IconButton
            type="button"
            variant="ghost"
            size="xs"
            title={rail.shortcuts}
            aria-label={rail.shortcuts}
            icon={<RiKeyboardBoxLine size={15} aria-hidden="true" />}
            onClick={() => {
              trackUiClick('canvas_left_rail', 'open_shortcuts');
              openModal('shortcuts');
            }}
          />
          <IconButton
            type="button"
            variant="ghost"
            size="xs"
            title={rail.help}
            aria-label={rail.help}
            icon={<RiQuestionLine size={15} aria-hidden="true" />}
            onClick={() => {
              trackUiClick('canvas_left_rail', 'open_help');
              openModal('help');
            }}
          />
        </div>
      </nav>

      {activeDrawer === 'nodes' && <NodeListDrawer folded={folded} setFolded={setFolded} grids={grids} setGrids={setGrids} />}
      {activeDrawer === 'materials' && <MaterialSquareDrawer />}
      {activeDrawer === 'assets' && <AssetLibraryDrawer />}
      {activeDrawer === 'add' && <AddNodeDrawer />}
      {activeDrawer === 'tools' && <AllToolsDrawer />}
    </>
  );
};
