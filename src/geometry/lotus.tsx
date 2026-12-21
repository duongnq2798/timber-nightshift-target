"use client";

import type {} from "@react-three/fiber";
import { useLayoutEffect, useMemo, useRef, type JSX } from "react";
import * as THREE from "three";
import { getBuilding, p } from "@/lib/data/load";
import { POND_BANK_THICKNESS, STEP_WALL_THICKNESS } from "./pond";
import { stepsSpec } from "./steps";
import { pillarSpec } from "./pillar";

/** Fixed seed for the committed scene; the layout itself stays seed-driven. */
export const LOTUS_SEED = 20261215;

export const LEAF_MIN_COUNT = 40;
export const LEAF_MAX_COUNT = 70;
export const LEAF_MIN_RADIUS = 0.25;
export const LEAF_MAX_RADIUS = 0.6;

export const FLOWER_MIN_COUNT = 6;
export const FLOWER_MAX_COUNT = 10;
/** Pink lotus petals, from the deeper bud to the pale open flower. */
export const FLOWER_COLORS = ["#E8A0B4", "#F4C6D2"] as const;

export type LotusLeaf = {
  x: number;
  z: number;
  radius: number;
  rotation: number;
};

export type LotusFlower = {
  x: number;
  z: number;
  size: number;
  color: string;
};

export type LotusLayout = {
  leaves: LotusLeaf[];
  flowers: LotusFlower[];
};

/**
 * Small, fast, seeded PRNG (mulberry32). Shared by the lotus and tree layouts
 * so the whole landscape is deterministic from a single integer seed.
 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = Math.trunc((state + 0x6d2b79f5) % 4294967296);
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function parseHex(hex: string): [number, number, number] {
  const value = hex.replace(/^#/, "");
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
  ];
}

function toHex([r, g, b]: [number, number, number]): string {
  return `#${[r, g, b]
    .map((channel) => Math.round(channel).toString(16).padStart(2, "0"))
    .join("")}`.toUpperCase();
}

/** Linear sRGB-space blend between two hex colours; used for petals and canopies. */
export function lerpHex(from: string, to: string, t: number): string {
  const a = parseHex(from);
  const b = parseHex(to);
  const clamped = Math.min(1, Math.max(0, t));
  return toHex([
    a[0] + (b[0] - a[0]) * clamped,
    a[1] + (b[1] - a[1]) * clamped,
    a[2] + (b[2] - a[2]) * clamped,
  ]);
}

/**
 * Layout for the lotus pond: 40–70 leaves of 0.25–0.6 m radius and 6–10 pink
 * flowers. Leaves stay in the water and clear of both the pillar and the
 * stair footprint, so nothing pokes through the masonry. Deterministic for a
 * given seed and pond side.
 */
export function lotusLayout(seed: number, pondSide: number): LotusLayout {
  const building = getBuilding();
  const stairs = stepsSpec(building);
  const pillarRadius = pillarSpec(building).radius;

  // Water is the pond interior, inside the brick bank.
  const inner = pondSide / 2 - POND_BANK_THICKNESS;
  // The stair runs in from -z with its side walls; clear its whole footprint.
  const stairHalfX = stairs.width / 2 + STEP_WALL_THICKNESS;
  const stairFarZ = stairs.startZ;
  const stairNearZ = stairs.startZ + stairs.count * stairs.tread;

  const clearOfPillar = (x: number, z: number, radius: number): boolean =>
    Math.hypot(x, z) >= pillarRadius + radius;
  const clearOfStairs = (x: number, z: number, radius: number): boolean =>
    !(
      x > -stairHalfX - radius &&
      x < stairHalfX + radius &&
      z > stairFarZ - radius &&
      z < stairNearZ + radius
    );
  const inWater = (x: number, z: number, radius: number): boolean =>
    Math.abs(x) <= inner - radius && Math.abs(z) <= inner - radius;

  const random = mulberry32(seed);
  const leafTarget =
    LEAF_MIN_COUNT +
    Math.floor(random() * (LEAF_MAX_COUNT - LEAF_MIN_COUNT + 1));

  const leaves: LotusLeaf[] = [];
  let attempts = 0;
  while (leaves.length < leafTarget && attempts < leafTarget * 500) {
    attempts += 1;
    const radius =
      LEAF_MIN_RADIUS + random() * (LEAF_MAX_RADIUS - LEAF_MIN_RADIUS);
    // Sample the water square; the radius keeps each pad off the bank.
    const x = (random() * 2 - 1) * (inner - radius);
    const z = (random() * 2 - 1) * (inner - radius);
    if (
      !inWater(x, z, radius) ||
      !clearOfPillar(x, z, radius) ||
      !clearOfStairs(x, z, radius)
    ) {
      continue;
    }
    leaves.push({ x, z, radius, rotation: random() * Math.PI * 2 });
  }

  // Flowers sit on leaves, so they inherit the same clearances. Pick distinct
  // leaves with a seeded partial shuffle.
  const flowerCount =
    FLOWER_MIN_COUNT +
    Math.floor(random() * (FLOWER_MAX_COUNT - FLOWER_MIN_COUNT + 1));
  const order = leaves.map((_, index) => index);
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const flowers: LotusFlower[] = order.slice(0, flowerCount).map((index, k) => {
    const leaf = leaves[index];
    const t = flowerCount === 1 ? 0 : k / (flowerCount - 1);
    return {
      x: leaf.x,
      z: leaf.z,
      size: 0.14 + random() * 0.06,
      color: lerpHex(FLOWER_COLORS[0], FLOWER_COLORS[1], t),
    };
  });

  return { leaves, flowers };
}

/**
 * Instanced lotus leaves and flowers. The layout is fixed at mount, so the
 * matrices are written once in a layout effect rather than every frame.
 */
export function Lotus(): JSX.Element {
  const building = getBuilding();
  const side = p(building, "pond.side");
  const layout = useMemo(() => lotusLayout(LOTUS_SEED, side), [side]);

  const leafGeometry = useMemo(() => new THREE.CircleGeometry(1, 14), []);
  const flowerGeometry = useMemo(() => new THREE.IcosahedronGeometry(1, 0), []);
  const leafMaterial = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: new THREE.Color("#16241C"),
        roughness: 0.8,
        metalness: 0,
      }),
    [],
  );
  // Muted pink lotus in daylight, reading against the dark green leaves.
  const flowerMaterial = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: "#7A4A58",
        roughness: 0.7,
        metalness: 0,
        emissive: new THREE.Color("#2A0E18"),
        emissiveIntensity: 0.3,
        flatShading: true,
      }),
    [],
  );

  const leavesRef = useRef<THREE.InstancedMesh>(null);
  const flowersRef = useRef<THREE.InstancedMesh>(null);

  useLayoutEffect(() => {
    const dummy = new THREE.Object3D();

    const leaves = leavesRef.current;
    if (leaves !== null) {
      layout.leaves.forEach((leaf, index) => {
        dummy.position.set(leaf.x, 0.03, leaf.z);
        dummy.rotation.set(-Math.PI / 2, 0, leaf.rotation);
        dummy.scale.setScalar(leaf.radius);
        dummy.updateMatrix();
        leaves.setMatrixAt(index, dummy.matrix);
      });
      leaves.instanceMatrix.needsUpdate = true;
    }

    const flowers = flowersRef.current;
    if (flowers !== null) {
      const color = new THREE.Color();
      layout.flowers.forEach((flower, index) => {
        dummy.position.set(flower.x, 0.1, flower.z);
        dummy.rotation.set(0, index * 1.7, 0);
        dummy.scale.setScalar(flower.size);
        dummy.updateMatrix();
        flowers.setMatrixAt(index, dummy.matrix);
        flowers.setColorAt(index, color.set(flower.color));
      });
      flowers.instanceMatrix.needsUpdate = true;
      if (flowers.instanceColor !== null) {
        flowers.instanceColor.needsUpdate = true;
      }
    }
  }, [layout]);

  return (
    <group name="lotus">
      <instancedMesh
        ref={leavesRef}
        args={[leafGeometry, leafMaterial, layout.leaves.length]}
      />
      <instancedMesh
        ref={flowersRef}
        args={[flowerGeometry, flowerMaterial, layout.flowers.length]}
      />
    </group>
  );
}
