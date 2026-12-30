"""Turns a Blender model of a car into cars/<name>/car.bin for the Modules page, and takes pictures of it to check.

    blender -b --factory-startup cars/my-car/model/car.blend --python-exit-code 1 -P blender_export.py -- --car my-car

Runs inside Blender 4.1 or newer. docs/3d-car.md explains how to build the model. The layout of car.bin is at the top of
cars/example/build_car.py. In Blender: metres, X forward, Y to the car's left, Z up, the ground at 0, one plain colour per material.
"""
import argparse
import os
import sys

import bpy
import numpy as np
from mathutils import Vector

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import garage


def material_look(m):
    """(red, green, blue as Blender stores them, shine) of a material."""
    if m is None:
        return 0.5, 0.5, 0.5, 0.3
    node = next((n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None) if m.node_tree else None
    if not node:
        return *m.diffuse_color[:3], 1 - m.roughness
    if node.inputs["Base Color"].is_linked:
        raise SystemExit(f"Material '{m.name}' uses a texture. car.bin holds one plain colour per material, so give it one.")
    return *node.inputs["Base Color"].default_value[:3], 1 - node.inputs["Roughness"].default_value


def as_bytes(look):
    c = np.clip(np.array(look, float), 0, 1)
    c[:3] = np.where(c[:3] <= 0.0031308, c[:3] * 12.92, 1.055 * c[:3] ** (1 / 2.4) - 0.055)  # the page shows sRGB
    return np.round(c * 255).astype("u1")


def collect():
    """Every triangle corner of every mesh that would render, modifiers applied: positions, normals, colours."""
    points, normals, colours = [], [], []
    graph = bpy.context.evaluated_depsgraph_get()
    for inst in graph.object_instances:
        ob = inst.object
        if ob.type not in ("MESH", "CURVE", "SURFACE", "FONT") or ob.original.hide_render:
            continue
        me = ob.to_mesh()
        if me and len(me.polygons):
            me.calc_loop_triangles()
            world = np.array(inst.matrix_world)
            co = np.empty(len(me.vertices) * 3, "f4"); me.vertices.foreach_get("co", co)
            no = np.empty(len(me.loops) * 3, "f4"); me.corner_normals.foreach_get("vector", no)
            tris = len(me.loop_triangles)
            vert, loop, mat = np.empty(tris * 3, "i4"), np.empty(tris * 3, "i4"), np.empty(tris, "i4")
            me.loop_triangles.foreach_get("vertices", vert)
            me.loop_triangles.foreach_get("loops", loop)
            me.loop_triangles.foreach_get("material_index", mat)
            looks = np.array([as_bytes(material_look(s.material)) for s in ob.material_slots] or [as_bytes(material_look(None))])
            points.append((co.reshape(-1, 3) @ world[:3, :3].T + world[:3, 3])[vert])
            normals.append((no.reshape(-1, 3) @ np.linalg.inv(world[:3, :3]))[loop])
            colours.append(np.repeat(looks[np.clip(mat, 0, len(looks) - 1)], 3, axis=0))
        ob.to_mesh_clear()
    if not points:
        raise SystemExit("There is no mesh to export. Check that the car is not hidden from renders.")
    return np.vstack(points), np.vstack(normals), np.vstack(colours)


def problems(p):
    low, high = p.min(0), p.max(0)
    size, middle = high - low, (high + low) / 2
    print(f"length {size[0]:.2f} m, width {size[1]:.2f} m (with mirrors), height {high[2]:.2f} m, lowest point {low[2]:.3f} m")
    if not (2 < size[0] < 7.5 and 1.2 < size[1] < 3 and 1 < size[2] < 3.5):
        yield "that is not the size of a car. Work in metres, with X along the car, Y across it and Z up"
    if abs(low[2]) > 0.03:
        yield "the tyres must touch the ground at Z = 0"
    if abs(middle[0]) > 0.3 or abs(middle[1]) > 0.05:
        yield f"the car must sit over the origin. Its middle is at X {middle[0]:.2f}, Y {middle[1]:.2f}"


def write(path, p, n, c):
    p = np.stack([p[:, 0], p[:, 2], -p[:, 1]], 1).astype("<f4")  # to the page's axes: Y up, Z to the car's right
    n = np.stack([n[:, 0], n[:, 2], -n[:, 1]], 1)
    n = np.round(n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-9) * 127).astype("i1")
    row = np.zeros(len(p), [("p", "<f4", 3), ("n", "i1", 4), ("c", "u1", 4)])
    row["p"], row["n"][:, :3], row["c"] = np.round(p, 5) + 0.0, n, c
    unique, index = np.unique(row.view("V20"), return_inverse=True)  # corners that are the same are stored once
    row = unique.view(row.dtype)
    with open(path + ".tmp", "wb") as f:
        f.write(np.array([0x31524143, len(row), index.size], "<u4").tobytes())
        for part in (row["p"], row["n"], row["c"], index.astype("<u4")):
            f.write(part.tobytes())
    os.replace(path + ".tmp", path)
    print(f"{path}: {index.size // 3} triangles, {os.path.getsize(path) / 1e6:.1f} MB")
    if index.size > 600_000:
        print("Over 200,000 triangles: this may be slow to open on a phone. Use fewer subdivisions.")


def pictures(folder, height):
    """Four plain views of the model. Faces that point inwards are left out, so a hole means a flipped face."""
    scene = bpy.context.scene
    for m in bpy.data.materials:
        *rgb, shine = material_look(m)
        m.diffuse_color, m.roughness = (*rgb, 1), 1 - shine
    scene.render.engine = "BLENDER_WORKBENCH"
    scene.view_settings.view_transform = "Standard"
    scene.display.shading.color_type = "MATERIAL"
    scene.display.shading.show_backface_culling = True
    scene.render.resolution_x, scene.render.resolution_y, scene.render.resolution_percentage = 1400, 800, 100
    scene.render.image_settings.file_format = "PNG"
    cam = bpy.data.objects.new("export camera", bpy.data.cameras.new("export camera"))
    scene.collection.objects.link(cam)
    scene.camera = cam
    aim = Vector((0, 0, height / 2))
    for name, spot, lens in (("side", (0, 30, height / 2), 190), ("front", (30, 0, height / 2), 330), ("front-corner", (8, 6, 2.6), 62),
                             ("rear-corner", (-8, -6, 2.6), 62)):
        cam.location, cam.data.lens = spot, lens
        cam.rotation_euler = (aim - Vector(spot)).to_track_quat("-Z", "Y").to_euler()
        scene.render.filepath = os.path.join(folder, f"check-{name}.png")
        bpy.ops.render.render(write_still=True)
    print(f"Pictures: {folder}/check-side.png, check-front.png, check-front-corner.png, check-rear-corner.png")


def main():
    ap = argparse.ArgumentParser(prog="blender_export.py")
    ap.add_argument("--car", required=True, help="folder name in cars/")
    a = ap.parse_args(sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else [])
    folder = os.path.join(garage.CARS, garage.valid_name(a.car))
    if a.car == garage.EXAMPLE or not os.path.exists(os.path.join(folder, "car.json")):
        raise SystemExit(f"'{a.car}' is not one of your cars. Set it up first; the example has its own build_car.py.")
    p, n, c = collect()
    wrong = list(problems(p))
    os.makedirs(os.path.join(folder, "model"), exist_ok=True)
    pictures(os.path.join(folder, "model"), p[:, 2].max())  # also when something is wrong, to help find it
    if wrong:
        raise SystemExit("Not exported: " + "; ".join(wrong) + ".")
    write(os.path.join(folder, "car.bin"), p, n, c)


main()
