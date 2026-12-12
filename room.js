import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DoubleSide, Mesh, MeshBasicMaterial, PlaneGeometry } from 'three';

// In passthrough the real room is the room: nothing of it is drawn. Teleportation aims at a large
// invisible floor (rays hit invisible meshes).
const TELEPORT_FLOOR_SIZE = 60;
const teleportFloor = () => {
  const plane = new Mesh(
    new PlaneGeometry(TELEPORT_FLOOR_SIZE, TELEPORT_FLOOR_SIZE),
    new MeshBasicMaterial({ side: DoubleSide })
  );
  plane.rotation.x = -Math.PI / 2;
  plane.name = "teleportFloor";
  plane.visible = false;
  plane.updateMatrixWorld();

  return plane;
};

export const addRoom = async ({scene, usePassthrough }) => {
  if (usePassthrough) {
    const big = teleportFloor();
    scene.add(big);

    return {floor: big};
  }

  // room
  const loader = new GLTFLoader();

  const floor = await new Promise((resolve) => {
    loader.load('./assets/room.glb', ( gltf ) => {
      scene.add(gltf.scene);
      const res = gltf.scene.getObjectByName("floor");
      resolve(res);
    });
  });

  return {floor};
};
