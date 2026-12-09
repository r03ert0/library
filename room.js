import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DoubleSide, Mesh, MeshBasicMaterial, PlaneGeometry } from 'three';

// In passthrough the room is only a 1 m x 1 m floor tile (floor.glb): too small to aim a teleport at.
// Teleportation aims at a large invisible floor instead (rays hit invisible meshes).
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
  // room
  const loader = new GLTFLoader();
  const roomPath = usePassthrough?'./assets/floor.glb':'./assets/room.glb';

  const floor = await new Promise((resolve) => {
    loader.load(roomPath, ( gltf ) => {
      scene.add(gltf.scene);
      const res = gltf.scene.getObjectByName("floor");
      resolve(res);
    });
  });

  if (usePassthrough) {
    const big = teleportFloor();
    scene.add(big);

    return {floor: big};
  }

  return {floor};
};
