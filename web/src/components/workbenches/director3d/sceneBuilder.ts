import type { Director3DLabels } from '../../../i18n/director3d.ts';
import { ACTOR_SWATCH_COLORS } from '../../../utils/stage3dActors.ts';
import * as THREE from 'three';
import type {
  Stage3DActor,
  Stage3DCameraPin,
  Stage3DPosePreset,
  Stage3DProp,
  Stage3DPropKind,
} from '../../../../../shared/types.ts';

export type DirectorLightingPreset = 'studio' | 'cyber' | 'golden';
export type DirectorAspectRatio = '16:9' | '9:16' | '1:1' | '2.39:1';
export type DirectorFormationId = 'dialogue' | 'chase' | 'standoff' | 'trio';

export interface ShotPresetSpec {
  id: keyof Director3DLabels['focalLengths'];
  focalLengthMm: number;
}

export const SHOT_PRESETS: ShotPresetSpec[] = [
  { id: 'ews', focalLengthMm: 16 },
  { id: 'ws', focalLengthMm: 24 },
  { id: 'ms', focalLengthMm: 35 },
  { id: 'std', focalLengthMm: 50 },
  { id: 'cu', focalLengthMm: 85 },
  { id: 'tele', focalLengthMm: 135 },
];

export const ASPECT_RATIO_OPTIONS: Array<{
  value: DirectorAspectRatio;
  label: string;
  ratio: number;
}> = [
  { value: '16:9', label: '16:9', ratio: 16 / 9 },
  { value: '9:16', label: '9:16', ratio: 9 / 16 },
  { value: '1:1', label: '1:1', ratio: 1 },
  { value: '2.39:1', label: '2.39:1', ratio: 2.39 },
];

export const PROP_SWATCH_COLORS = [
  '#64748b',
  '#94a3b8',
  '#78716c',
  '#475569',
  '#0ea5e9',
  '#f59e0b',
];

export interface PropCatalogItem {
  kind: Exclude<Stage3DPropKind, 'glb'>;
  defaultColor: string;
  defaultScale: [number, number, number];
}

export const PROP_CATALOG: PropCatalogItem[] = [
  { kind: 'box', defaultColor: '#64748b', defaultScale: [1, 1, 1] },
  { kind: 'cylinder', defaultColor: '#64748b', defaultScale: [1, 1, 1] },
  { kind: 'sphere', defaultColor: '#94a3b8', defaultScale: [1, 1, 1] },
  { kind: 'wall', defaultColor: '#475569', defaultScale: [1, 1, 1] },
  { kind: 'floor', defaultColor: '#334155', defaultScale: [1, 1, 1] },
  { kind: 'desk', defaultColor: '#78716c', defaultScale: [1, 1, 1] },
  { kind: 'chair', defaultColor: '#57534e', defaultScale: [1, 1, 1] },
  { kind: 'pillar', defaultColor: '#94a3b8', defaultScale: [1, 1, 1] },
  { kind: 'stairs', defaultColor: '#64748b', defaultScale: [1, 1, 1] },
  { kind: 'arch', defaultColor: '#94a3b8', defaultScale: [1, 1, 1] },
];

const SENSOR_HEIGHT_MM = 24;

/**
 * Converts 35mm full-frame focal length (mm) to vertical FOV (degrees).
 */
export function focalLengthToFov(mm: number): number {
  const safeMm = Math.max(10, Math.min(240, Number.isFinite(mm) ? mm : 35));
  const fovRad = 2 * Math.atan(SENSOR_HEIGHT_MM / (2 * safeMm));
  const deg = (fovRad * 180) / Math.PI;
  return Math.round(Math.max(10, Math.min(110, deg)) * 10) / 10;
}

/**
 * Converts vertical FOV (degrees) to approximate 35mm focal length (mm).
 */
export function fovToFocalLength(fovDeg: number): number {
  const safeFov = Math.max(10, Math.min(115, Number.isFinite(fovDeg) ? fovDeg : 40));
  const fovRad = (safeFov * Math.PI) / 180;
  const mm = SENSOR_HEIGHT_MM / (2 * Math.tan(fovRad / 2));
  return Math.round(Math.max(12, Math.min(200, mm)));
}

function parseColorSafe(hex: string, fallback = '#64748b'): THREE.Color {
  try {
    return new THREE.Color(hex || fallback);
  } catch {
    return new THREE.Color(fallback);
  }
}

function makePropMaterial(colorHex: string, roughness = 0.65, metalness = 0.14): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: parseColorSafe(colorHex),
    roughness,
    metalness,
  });
}

function finalizePropGroup(group: THREE.Group, prop: Stage3DProp): THREE.Group {
  group.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.isMesh) {
      mesh.castShadow = prop.kind !== 'floor';
      mesh.receiveShadow = true;
    }
    child.userData = { entityKind: 'prop', entityId: prop.id };
  });
  group.userData = { entityKind: 'prop', entityId: prop.id };
  group.name = `stage-prop-${prop.id}`;
  group.position.set(prop.position[0], prop.position[1], prop.position[2]);
  group.rotation.set(prop.rotation[0], prop.rotation[1], prop.rotation[2]);
  group.scale.set(prop.scale[0], prop.scale[1], prop.scale[2]);
  group.visible = prop.visible !== false;
  return group;
}

/**
 * Builds procedural studio geometry for every Stage3DPropKind, grounded at local y = 0.
 */
export function createProceduralPropMesh(prop: Stage3DProp): THREE.Group {
  const group = new THREE.Group();
  const baseMat = makePropMaterial(prop.color, 0.62, 0.16);
  const trimMat = makePropMaterial(prop.color, 0.48, 0.25);
  trimMat.color.multiplyScalar(0.75);

  switch (prop.kind) {
    case 'box': {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), baseMat);
      mesh.position.y = 0.5;
      group.add(mesh);
      break;
    }
    case 'cylinder': {
      const mesh = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.45, 1, 24), baseMat);
      mesh.position.y = 0.5;
      group.add(mesh);
      break;
    }
    case 'sphere': {
      const mesh = new THREE.Mesh(new THREE.SphereGeometry(0.5, 24, 18), baseMat);
      mesh.position.y = 0.5;
      group.add(mesh);
      break;
    }
    case 'wall': {
      const wall = new THREE.Mesh(new THREE.BoxGeometry(4.2, 2.8, 0.18), baseMat);
      wall.position.y = 1.4;
      group.add(wall);
      const baseboard = new THREE.Mesh(new THREE.BoxGeometry(4.22, 0.12, 0.21), trimMat);
      baseboard.position.y = 0.06;
      group.add(baseboard);
      break;
    }
    case 'floor': {
      const slab = new THREE.Mesh(new THREE.BoxGeometry(7.5, 0.08, 7.5), baseMat);
      slab.position.y = -0.04;
      group.add(slab);
      break;
    }
    case 'desk': {
      const top = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.07, 0.85), baseMat);
      top.position.y = 0.75;
      group.add(top);
      const apron = new THREE.Mesh(new THREE.BoxGeometry(1.42, 0.08, 0.68), trimMat);
      apron.position.y = 0.68;
      group.add(apron);
      const legOffsets: Array<[number, number]> = [
        [-0.72, -0.34],
        [0.72, -0.34],
        [-0.72, 0.34],
        [0.72, 0.34],
      ];
      for (const [lx, lz] of legOffsets) {
        const leg = new THREE.Mesh(new THREE.BoxGeometry(0.065, 0.72, 0.065), trimMat);
        leg.position.set(lx, 0.36, lz);
        group.add(leg);
      }
      break;
    }
    case 'chair': {
      const seat = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.06, 0.48), baseMat);
      seat.position.y = 0.46;
      group.add(seat);
      const back = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.48, 0.06), baseMat);
      back.position.set(0, 0.72, -0.21);
      group.add(back);
      const legOffsets: Array<[number, number]> = [
        [-0.19, -0.19],
        [0.19, -0.19],
        [-0.19, 0.19],
        [0.19, 0.19],
      ];
      for (const [lx, lz] of legOffsets) {
        const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.02, 0.44, 10), trimMat);
        leg.position.set(lx, 0.22, lz);
        group.add(leg);
      }
      break;
    }
    case 'pillar': {
      const plinth = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.18, 0.68), trimMat);
      plinth.position.y = 0.09;
      group.add(plinth);
      const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.25, 2.8, 18), baseMat);
      shaft.position.y = 1.58;
      group.add(shaft);
      const capital = new THREE.Mesh(new THREE.BoxGeometry(0.64, 0.18, 0.64), trimMat);
      capital.position.y = 3.07;
      group.add(capital);
      break;
    }
    case 'stairs': {
      const steps = 6;
      const totalDepth = 2.0;
      const totalHeight = 1.5;
      const width = 1.5;
      const stepD = totalDepth / steps;
      const stepH = totalHeight / steps;
      for (let i = 0; i < steps; i += 1) {
        const h = stepH * (i + 1);
        const step = new THREE.Mesh(
          new THREE.BoxGeometry(width, h, stepD),
          i % 2 === 0 ? baseMat : trimMat,
        );
        step.position.set(0, h / 2, -totalDepth / 2 + stepD * (i + 0.5));
        group.add(step);
      }
      break;
    }
    case 'arch': {
      const leftCol = new THREE.Mesh(new THREE.BoxGeometry(0.38, 2.3, 0.42), baseMat);
      leftCol.position.set(-1.05, 1.15, 0);
      group.add(leftCol);
      const rightCol = new THREE.Mesh(new THREE.BoxGeometry(0.38, 2.3, 0.42), baseMat);
      rightCol.position.set(1.05, 1.15, 0);
      group.add(rightCol);
      const archCurve = new THREE.Mesh(
        new THREE.TorusGeometry(1.05, 0.2, 10, 24, Math.PI),
        trimMat,
      );
      archCurve.position.set(0, 2.3, 0);
      group.add(archCurve);
      const lintel = new THREE.Mesh(new THREE.BoxGeometry(2.65, 0.24, 0.46), baseMat);
      lintel.position.set(0, 3.45, 0);
      group.add(lintel);
      break;
    }
    case 'glb':
    default: {
      const placeholder = new THREE.Mesh(
        new THREE.BoxGeometry(0.6, 0.6, 0.6),
        new THREE.MeshStandardMaterial({
          color: parseColorSafe(prop.color, '#22d3ee'),
          wireframe: true,
        }),
      );
      placeholder.position.y = 0.3;
      group.add(placeholder);
      break;
    }
  }

  return finalizePropGroup(group, prop);
}

/**
 * Builds a 3D director-view camera marker body + frustum cone wireframe oriented toward pin.target.
 */
export function createCameraMarkerMesh(
  pin: Stage3DCameraPin,
  isActive: boolean,
  isSelected: boolean,
): THREE.Group {
  const group = new THREE.Group();
  group.name = `stage-camera-${pin.id}`;
  group.position.set(pin.position[0], pin.position[1], pin.position[2]);

  const targetVec = new THREE.Vector3(pin.target[0], pin.target[1], pin.target[2]);
  group.lookAt(targetVec);

  const colorHex = isSelected ? '#f5b942' : isActive ? '#22d3ee' : '#94a3b8';
  const bodyMat = new THREE.MeshStandardMaterial({
    color: parseColorSafe(colorHex),
    emissive: parseColorSafe(colorHex),
    emissiveIntensity: isActive || isSelected ? 0.45 : 0.15,
    roughness: 0.35,
    metalness: 0.3,
  });

  // Camera body faces +Z in lookAt space
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.12, 0.22), bodyMat);
  group.add(body);

  const lens = new THREE.Mesh(
    new THREE.CylinderGeometry(0.048, 0.06, 0.09, 16),
    bodyMat,
  );
  lens.rotation.x = Math.PI / 2;
  lens.position.z = 0.14;
  group.add(lens);

  // Frustum wireframe pyramid pointing along +Z
  const fovDeg =
    pin.fov ?? (pin.focalLengthMm ? focalLengthToFov(pin.focalLengthMm) : 45);
  const zFar = 0.58;
  const halfH = Math.tan(THREE.MathUtils.degToRad(fovDeg / 2)) * zFar;
  const aspect =
    pin.aspectRatio === '9:16'
      ? 9 / 16
      : pin.aspectRatio === '1:1'
        ? 1
        : pin.aspectRatio === '2.39:1'
          ? 2.39
          : 16 / 9;
  const halfW = halfH * aspect;

  const verts = new Float32Array([
    0, 0, 0.15, -halfW, halfH, zFar,
    0, 0, 0.15, halfW, halfH, zFar,
    0, 0, 0.15, halfW, -halfH, zFar,
    0, 0, 0.15, -halfW, -halfH, zFar,
    -halfW, halfH, zFar, halfW, halfH, zFar,
    halfW, halfH, zFar, halfW, -halfH, zFar,
    halfW, -halfH, zFar, -halfW, -halfH, zFar,
    -halfW, -halfH, zFar, -halfW, halfH, zFar,
  ]);
  const frustumGeom = new THREE.BufferGeometry();
  frustumGeom.setAttribute('position', new THREE.BufferAttribute(verts, 3));
  const frustumMat = new THREE.LineBasicMaterial({
    color: parseColorSafe(colorHex),
    transparent: true,
    opacity: isActive || isSelected ? 0.92 : 0.45,
  });
  const frustum = new THREE.LineSegments(frustumGeom, frustumMat);
  group.add(frustum);

  group.userData = { entityKind: 'camera', entityId: pin.id };
  group.traverse((child) => {
    child.userData = { entityKind: 'camera', entityId: pin.id };
  });

  return group;
}

export function applyFormationActors(
  actors: Stage3DActor[],
  formation: DirectorFormationId,
): Stage3DActor[] {
  const templates: Record<
    DirectorFormationId,
    Array<{ position: [number, number, number]; rotationY: number; posePreset?: Stage3DPosePreset }>
  > = {
    dialogue: [
      { position: [-0.85, 0, 0.28], rotationY: 0.35, posePreset: 'dialogue' },
      { position: [0.85, 0, -0.28], rotationY: -2.75, posePreset: 'dialogue' },
      { position: [0.1, 0, -1.2], rotationY: -1.5, posePreset: 'idle' },
    ],
    chase: [
      { position: [-1.45, 0, 0.4], rotationY: 0.22, posePreset: 'run' },
      { position: [0.95, 0, -0.15], rotationY: 0.22, posePreset: 'run' },
      { position: [-2.4, 0, 0.65], rotationY: 0.25, posePreset: 'action' },
    ],
    standoff: [
      { position: [-1.55, 0, 0], rotationY: 0, posePreset: 'action' },
      { position: [1.55, 0, 0], rotationY: Math.PI, posePreset: 'action' },
      { position: [0, 0, -1.6], rotationY: -Math.PI / 2, posePreset: 'idle' },
    ],
    trio: [
      { position: [-1.1, 0, 0.65], rotationY: 0.55, posePreset: 'dialogue' },
      { position: [1.1, 0, 0.65], rotationY: Math.PI - 0.55, posePreset: 'dialogue' },
      { position: [0, 0, -1.1], rotationY: -Math.PI / 2, posePreset: 'point' },
    ],
  };

  const slots = templates[formation];
  return actors.map((actor, idx) => {
    const slot = slots[idx];
    if (slot) {
      return {
        ...actor,
        position: [...slot.position] as [number, number, number],
        rotationY: slot.rotationY,
        rotation: [0, slot.rotationY, 0],
        posePreset: slot.posePreset ?? actor.posePreset,
      };
    }
    const extraOffset = idx - slots.length + 1;
    return {
      ...actor,
      position: [0, 0, -1.4 - extraOffset * 0.7] as [number, number, number],
      rotationY: -Math.PI / 2,
      rotation: [0, -Math.PI / 2, 0],
    };
  });
}

export interface PromptBuiltScene {
  props: Stage3DProp[];
  actors: Stage3DActor[];
  cameras: Stage3DCameraPin[];
  lightingPreset: DirectorLightingPreset;
  suggestedScultaPresetId: string;
}

/**
 * Parses natural-language scene descriptions (Chinese, English and Spanish) into a structured 3D set with
 * props, posed actors, cinema camera pins, lighting preset, and matching Sculta preset.
 */
export function buildSceneFromPrompt(
  prompt: string,
  desk: Director3DLabels,
): PromptBuiltScene {
  const lower = prompt.toLowerCase();
  const makeId = (prefix: string, idx: number) =>
    `${prefix}-${Date.now().toString(36)}-${idx}`;

  // 1. Detect environment archetype
  const isCyber = /calle|neón|lluvia|cyber|赛博|neon|霓虹|street|街|雨夜|alley|巷|rain/i.test(lower);
  const isPavilion = /pabellón|palacio|templo|pavilion|ancient|古风|亭|武侠|仙侠|palace|宫|temple|寺|江湖/i.test(lower);
  const isScifi = /ciencia ficción|esclusa|nave espacial|pasillo|sci-?fi|科幻|airlock|舱门|spaceship|飞船|lab|实验|机舱|corridor/i.test(lower);
  const isInterior = /habitación|despacho|oficina|interior|room|室内|房间|office|办公|desk|桌|sofa|沙发|cafe|咖啡|书房|会议/i.test(lower);

  let lightingPreset: DirectorLightingPreset = 'studio';
  let suggestedScultaPresetId = 'interior-stage-room';
  const props: Stage3DProp[] = [];

  if (isCyber) {
    lightingPreset = 'cyber';
    suggestedScultaPresetId = 'cyber-street-lamp';
    props.push(
      {
        id: makeId('prop', 1),
        label: desk.street,
        kind: 'floor',
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1.3, 1, 1.1],
        color: '#1e293b',
      },
      {
        id: makeId('prop', 2),
        label: desk.neonA,
        kind: 'pillar',
        position: [-2.6, 0, -2.0],
        rotation: [0, 0, 0],
        scale: [0.8, 1.2, 0.8],
        color: '#0ea5e9',
      },
      {
        id: makeId('prop', 3),
        label: desk.neonB,
        kind: 'pillar',
        position: [2.6, 0, -2.0],
        rotation: [0, 0, 0],
        scale: [0.8, 1.2, 0.8],
        color: '#fb7185',
      },
      {
        id: makeId('prop', 4),
        label: desk.alley,
        kind: 'wall',
        position: [0, 0, -3.2],
        rotation: [0, 0, 0],
        scale: [1.5, 1.1, 1],
        color: '#334155',
      },
    );
  } else if (isPavilion) {
    lightingPreset = 'golden';
    suggestedScultaPresetId = 'tang-pavilion-base';
    props.push(
      {
        id: makeId('prop', 1),
        label: desk.terrace,
        kind: 'floor',
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1.2, 1, 1.2],
        color: '#78716c',
      },
      {
        id: makeId('prop', 2),
        label: desk.leftPillar,
        kind: 'pillar',
        position: [-1.8, 0, -1.6],
        rotation: [0, 0, 0],
        scale: [0.9, 1, 0.9],
        color: '#991b1b',
      },
      {
        id: makeId('prop', 3),
        label: desk.rightPillar,
        kind: 'pillar',
        position: [1.8, 0, -1.6],
        rotation: [0, 0, 0],
        scale: [0.9, 1, 0.9],
        color: '#991b1b',
      },
      {
        id: makeId('prop', 4),
        label: desk.steps,
        kind: 'stairs',
        position: [0, 0, -2.6],
        rotation: [0, 0, 0],
        scale: [1.3, 0.8, 0.8],
        color: '#a8a29e',
      },
      {
        id: makeId('prop', 5),
        label: desk.pavilionArch,
        kind: 'arch',
        position: [0, 0, -1.8],
        rotation: [0, 0, 0],
        scale: [1.25, 1, 1],
        color: '#78716c',
      },
    );
  } else if (isScifi) {
    lightingPreset = 'cyber';
    suggestedScultaPresetId = 'scifi-airlock-door';
    props.push(
      {
        id: makeId('prop', 1),
        label: desk.deck,
        kind: 'floor',
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1.2, 1, 1.2],
        color: '#334155',
      },
      {
        id: makeId('prop', 2),
        label: desk.airlock,
        kind: 'arch',
        position: [0, 0, -2.1],
        rotation: [0, 0, 0],
        scale: [1.2, 1, 1.2],
        color: '#64748b',
      },
      {
        id: makeId('prop', 3),
        label: desk.console,
        kind: 'desk',
        position: [-1.6, 0, -0.8],
        rotation: [0, 0.4, 0],
        scale: [0.85, 1.15, 0.8],
        color: '#475569',
      },
      {
        id: makeId('prop', 4),
        label: desk.wall,
        kind: 'wall',
        position: [0, 0, -3.1],
        rotation: [0, 0, 0],
        scale: [1.4, 1.05, 1],
        color: '#475569',
      },
    );
  } else if (isInterior || true) {
    lightingPreset = 'studio';
    suggestedScultaPresetId = isInterior ? 'interior-stage-room' : 'hero-prop-pedestal';
    props.push(
      {
        id: makeId('prop', 1),
        label: desk.floor,
        kind: 'floor',
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1.1, 1, 1.1],
        color: '#475569',
      },
      {
        id: makeId('prop', 2),
        label: desk.backWall,
        kind: 'wall',
        position: [0, 0, -2.8],
        rotation: [0, 0, 0],
        scale: [1.35, 1, 1],
        color: '#64748b',
      },
      {
        id: makeId('prop', 3),
        label: desk.desk,
        kind: 'desk',
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1.1, 1, 1],
        color: '#78716c',
      },
      {
        id: makeId('prop', 4),
        label: desk.chairA,
        kind: 'chair',
        position: [-0.95, 0, 0.25],
        rotation: [0, Math.PI / 2, 0],
        scale: [1, 1, 1],
        color: '#57534e',
      },
      {
        id: makeId('prop', 5),
        label: desk.chairB,
        kind: 'chair',
        position: [0.95, 0, -0.25],
        rotation: [0, -Math.PI / 2, 0],
        scale: [1, 1, 1],
        color: '#57534e',
      },
    );
  }

  // Explicit lighting keyword overrides
  if (/atardecer|puesta de sol|luz cálida|sunset|golden|落日|黄昏|夕阳|暖光/i.test(lower)) {
    lightingPreset = 'golden';
  } else if (/noche|luna|neón|night|moon|月夜|夜晚|暗|neon|赛博/i.test(lower)) {
    lightingPreset = 'cyber';
  } else if (/estudio|de día|studio|棚拍|明亮|白天/i.test(lower)) {
    lightingPreset = 'studio';
  }

  // 2. Detect actor count & blocking pose
  const isOneActor = /una persona|un personaje|una actriz|un actor|solo|single|1\s*person|1\s*character|单人|独角|1人|一人/i.test(lower);
  const isThreeActors = /trío|tres (?:personas|personajes|actores|actrices)|trio|three|3\s*person|3\s*character|三人|3人|围合/i.test(lower);
  const actorCount = isThreeActors ? 3 : isOneActor ? 1 : 2;

  const isSit = /sentad[oa]|oficina|escritorio|café|sit|坐|谈判|桌|咖啡|office|desk|餐/i.test(lower);
  const isChase = /persecución|persigue|corriendo|chase|追逐|奔跑|run|逃/i.test(lower);
  const isStandoff = /enfrentamiento|duelo|pelea|standoff|对峙|决斗|fight|打斗|action|交锋/i.test(lower);
  const isCrouch = /agachad[oa]|en cuclillas|crouch|蹲|潜伏|隐蔽/i.test(lower);
  const isPoint = /señala|apunta|point|指|指挥/i.test(lower);

  const poseA: Stage3DPosePreset = isSit
    ? 'sit'
    : isChase
      ? 'run'
      : isStandoff
        ? 'action'
        : isCrouch
          ? 'crouch'
          : isPoint
            ? 'point'
            : 'dialogue';

  const actors: Stage3DActor[] = [];
  const letters = ['A', 'B', 'C'];
  for (let i = 0; i < actorCount; i += 1) {
    actors.push({
      id: makeId('actor', i + 1),
      label: desk.actorName(letters[i]),
      color: ACTOR_SWATCH_COLORS[i % ACTOR_SWATCH_COLORS.length],
      position: [0, 0, 0],
      rotationY: 0,
      height: i === 0 ? 1.74 : 1.7,
      posePreset: poseA,
    });
  }

  // Three people set the cast size. An explicit chase still needs moving poses.
  const formation: DirectorFormationId = isChase
    ? 'chase'
    : isThreeActors
      ? 'trio'
      : isStandoff
        ? 'standoff'
        : 'dialogue';
  const posedActors = applyFormationActors(actors, formation).map((actor, idx) => {
    if (isSit) {
      return {
        ...actor,
        position: idx === 0
          ? ([-0.9, 0, 0.25] as [number, number, number])
          : idx === 1
            ? ([0.9, 0, -0.25] as [number, number, number])
            : ([0, 0, -1.05] as [number, number, number]),
        posePreset: 'sit' as Stage3DPosePreset,
      };
    }
    if (isCrouch) {
      return { ...actor, posePreset: 'crouch' as Stage3DPosePreset };
    }
    return actor;
  });

  // 3. Cameras + active shot framing
  const preferLow = /contrapicado|ángulo bajo|low-?angle|低仰|仰拍|低机位/i.test(lower);
  const preferTop = /cenital|vista aérea|top-?down|俯拍|上帝视角|bird/i.test(lower);
  const preferCloseup = /primer plano|close-?up|特写|近景/i.test(lower);
  const preferWide = /plano general|gran angular|wide|全景|广角/i.test(lower);

  const cameras: Stage3DCameraPin[] = [
    {
      id: 'cam-1',
      label: desk.camWide,
      position: [3.8, 2.2, 4.2],
      target: [0, 1.0, 0],
      fov: focalLengthToFov(24),
      focalLengthMm: 24,
      aspectRatio: '16:9',
      shotPreset: 'ws',
    },
    {
      id: 'cam-2',
      label: desk.camReverse,
      position: [-1.8, 1.55, 2.1],
      target: [0.6, 1.25, -0.2],
      fov: focalLengthToFov(50),
      focalLengthMm: 50,
      aspectRatio: '16:9',
      shotPreset: 'std',
    },
    {
      id: 'cam-3',
      label: desk.camLow,
      position: [1.5, 0.45, 2.4],
      target: [0, 1.45, 0],
      fov: focalLengthToFov(35),
      focalLengthMm: 35,
      aspectRatio: '16:9',
      shotPreset: 'ms',
    },
    {
      id: 'cam-4',
      label: desk.camClose,
      position: [-0.2, 1.5, 1.85],
      target: [-0.65, 1.38, 0.25],
      fov: focalLengthToFov(85),
      focalLengthMm: 85,
      aspectRatio: '16:9',
      shotPreset: 'cu',
    },
  ];

  if (preferTop) {
    cameras[2] = {
      id: 'cam-3',
      label: desk.camHigh,
      position: [0.1, 5.4, 1.4],
      target: [0, 0.4, 0],
      fov: focalLengthToFov(24),
      focalLengthMm: 24,
      aspectRatio: '16:9',
      shotPreset: 'ws',
    };
  }

  return {
    props,
    actors: posedActors,
    cameras,
    lightingPreset,
    suggestedScultaPresetId,
  };
}
