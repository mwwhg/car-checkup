# Build a 3D model of someone's car

For a coding agent with [Blender](https://www.blender.org/download/) on the same computer. The result is `cars/<name>/car.bin`, which the
Modules page shows with a marker for each computer in the car. It is optional: without it, the page is a list.

Aim for a car its owner recognises at a glance: right proportions, right roofline, right lamps, right colour. It is about 700 pixels wide
on the page, so skip the interior, the badges and the engine.

Everything you make goes in `cars/<name>/model/`. Git ignores it.

## 1. Before you start

- **The car needs its own folder.** If `cars/<name>/car.json` is missing, do the setup in the [README](../README.md) first.
- **Find Blender 4.1 or newer.** Try `blender --version`. On macOS it is usually `/Applications/Blender.app/Contents/MacOS/Blender`, and on Windows
  `C:\Program Files\Blender Foundation\Blender <version>\blender.exe`. If it is missing, ask the user to install it. Below, `blender` means that program.
- **Read `vehicle` in `car.json`, then ask the user only for what is missing:** make, model, year, body shape (hatchback, saloon, wagon, SUV, van,
  ute), colour, and anything that changes the outline, such as roof rails, a towbar, a lift kit or different wheels.
- **Ask for their photos.** The best set is straight from the side, front and rear, plus one front corner and one rear corner, taken from
  a few metres back at about bonnet height. Wide-angle close-ups bend the shape.
- **Keep it private.** Never search the web for their VIN or number plate, or upload their photos anywhere. Leave the plate blank on the model.

## 2. Collect the measurements

Write these in `cars/<name>/model/references.md`, each with its source. Published specifications give most of them.

| Need | Used for |
|---|---|
| Length, height, and width without mirrors | Overall size |
| Wheelbase, front and rear overhang | Where the wheels go |
| Tyre size, for example 205/55R16 | Wheel size: rim inches × 25.4 + 2 × width × ratio, so 16 × 25.4 + 2 × 205 × 0.55 = 632 mm across |
| Ground clearance | Bottom of the body |

Check them against each other: front overhang + wheelbase + rear overhang = length. Make sure they are for the right generation and body shape. A
wagon and a saloon of the same model often differ.

Then measure the side photo. Use the wheelbase as the ruler, and note the height above the ground of the bonnet's edge, the bottom of the windows
and the roof at 8 to 12 points along the car. These curves matter more than any detail.

If a number is a guess, write "guess" next to it.

## 3. Build it with a script

Write the model as a Python script, `cars/<name>/model/build.py`, so that every correction is a changed number and a re-run. If you have a live
Blender connection (MCP), you can try things there first, but keep the script as the real one.

**Axes:** metres. X forward, Y to the car's **left**, Z up. The tyres touch the ground at Z = 0, and the middle of the car's length is at X = 0.

This starter runs as it is and makes a plain hatchback. Change the numbers to the car's own, then add to it.

```python
import math
import os

import bpy

HERE = os.path.dirname(os.path.abspath(__file__))
bpy.ops.wm.read_factory_settings(use_empty=True)


def material(name, hex_colour, shine):
    """hex_colour is what the page will show. shine: 0 is dull rubber, 1 is polished paint."""
    m = bpy.data.materials.new(name)
    if not m.node_tree:
        m.use_nodes = True
    srgb = [int(hex_colour[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    node = next(n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    node.inputs["Base Color"].default_value = [c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in srgb] + [1]
    node.inputs["Roughness"].default_value = 1 - shine
    return m


PAINT = material("paint", "#2e867a", 0.9)
GLASS = material("glass", "#1e2630", 0.9)
DARK = material("dark trim", "#121417", 0.2)
TYRE = material("tyre", "#18191c", 0.05)
RIM = material("rim", "#cdd0d4", 0.8)
LAMP = material("headlamp", "#e8eef4", 0.9)
TAIL = material("tail lamp", "#b0181c", 0.9)


def finish(ob, materials, mirror=True, smooth=2):
    bpy.context.scene.collection.objects.link(ob)
    for m in materials:
        ob.data.materials.append(m)
    if mirror:  # build the left half only
        mod = ob.modifiers.new("mirror", "MIRROR")
        mod.use_axis = (False, True, False)
        mod.use_clip = True
    if smooth:
        mod = ob.modifiers.new("smooth", "SUBSURF")
        mod.levels = mod.render_levels = smooth
    ob.data.shade_smooth()
    bpy.context.view_layer.objects.active = ob
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.mesh.normals_make_consistent(inside=False)
    bpy.ops.object.mode_set(mode="OBJECT")
    return ob


def skin(name, sections, materials, pick=lambda along, around: 0):
    """A half shell through cross-sections, rear to front. Each is (x, [(y, z), ...]) going from the centre line underneath,
    out around the side, to the centre line on top, always with the same number of points. pick() chooses the material of a panel."""
    n = len(sections[0][1])
    points = [(x, y, z) for x, ring in sections for y, z in ring]
    faces = [(a * n + i, (a + 1) * n + i, (a + 1) * n + i + 1, a * n + i + 1) for a in range(len(sections) - 1) for i in range(n - 1)]
    me = bpy.data.meshes.new(name)
    me.from_pydata(points, [], faces + [tuple(range(n)), tuple(range(len(points) - n, len(points)))])
    ob = finish(bpy.data.objects.new(name, me), materials)
    for f in range(len(faces)):
        me.polygons[f].material_index = pick(f // (n - 1), f % (n - 1))
    return ob


def disc(name, x, y, z, radius, width, mat):
    """A cylinder lying across the car. y is its middle. It is mirrored to the other side."""
    n = 40
    ring = [(radius * math.cos(i * math.tau / n), radius * math.sin(i * math.tau / n)) for i in range(n)]
    points = [(x + a, y + s * width / 2, z + b) for s in (-1, 1) for a, b in ring]
    me = bpy.data.meshes.new(name)
    me.from_pydata(points, [], [(i, (i + 1) % n, n + (i + 1) % n, n + i) for i in range(n)] + [tuple(range(n)), tuple(range(n, 2 * n))])
    ob = finish(bpy.data.objects.new(name, me), [mat], smooth=0)
    ob.data.set_sharp_from_angle(angle=math.radians(40))
    return ob


# Lower body: x, half width, bottom, top edge of the side, height at the centre line.
BODY = [(-2.03, .60, .42, .80, .84), (-1.98, .76, .32, .88, .93), (-1.55, .86, .21, .94, .97), (-1.30, .88, .19, .95, .98), (-.40, .88, .18, .95, .98),
        (.55, .88, .18, .94, .98), (1.05, .88, .19, .92, .97), (1.45, .87, .20, .86, .92), (1.85, .82, .23, .76, .81), (2.05, .70, .30, .66, .69),
        (2.09, .56, .38, .58, .60)]


def body_section(x, w, low, edge, centre):
    side = edge - low
    return x, [(0, low), (w * .80, low), (w * .97, low + side * .18), (w, low + side * .50), (w * .985, low + side * .82), (w * .90, edge), (w * .45, centre - .01), (0, centre)]


# Cabin: x, half width at the window line, half width at the roof, window line, roof height at the centre line.
CABIN = [(-1.98, .70, .62, .90, .96), (-1.72, .76, .58, .93, 1.33), (-1.35, .80, .59, .94, 1.44), (-.60, .82, .61, .95, 1.48), (-.50, .82, .61, .95, 1.48),
         (.15, .82, .60, .95, 1.45), (.45, .81, .58, .95, 1.36), (1.15, .76, .66, .93, .98)]


def cabin_section(x, w, r, line, roof):
    return x, [(0, line - .06), (w * .9, line - .06), (w, line), (r + (w - r) * .12, line + (roof - line) * .86), (r * .82, roof - .02), (0, roof)]


def cabin_material(along, around):
    if around == 2:  # the side windows, with a painted pillar behind the rear door and a dark one between the doors
        return {1: 0, 3: 2}.get(along, 1)
    return 1 if around > 2 and along in (0, 5, 6) else 0  # rear window and windscreen


skin("body", [body_section(*r) for r in BODY], [PAINT, LAMP, TAIL, DARK],
     lambda along, around: 3 if around == 0 else 1 if along == 8 and around == 3 else 2 if along == 1 and around == 3 else 0)
skin("cabin", [cabin_section(*r) for r in CABIN], [PAINT, GLASS, DARK], cabin_material)

WHEEL, TYRE_WIDTH, OUTER = .316, .205, .88  # wheel radius, tyre width, and how far out the tyre reaches
for x in (1.30, -1.32):
    disc("arch", x, OUTER - .17, WHEEL + .05, WHEEL + .045, .33, DARK)
    disc("tyre", x, OUTER - TYRE_WIDTH / 2 + .015, WHEEL, WHEEL, TYRE_WIDTH, TYRE)
    disc("rim", x, OUTER - TYRE_WIDTH / 2 + .020, WHEEL, WHEEL * .66, TYRE_WIDTH, RIM)
    disc("hub", x, OUTER - TYRE_WIDTH / 2 + .024, WHEEL, WHEEL * .18, TYRE_WIDTH, DARK)

os.makedirs(HERE, exist_ok=True)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(HERE, "car.blend"))
```

Run it from the project folder:

```bash
blender -b --factory-startup --python-exit-code 1 -P cars/my-car/model/build.py
```

## 4. Export it and look at it

```bash
blender -b --factory-startup cars/my-car/model/car.blend --python-exit-code 1 -P blender_export.py -- --car my-car
```

This prints the size, writes `car.bin`, and saves four pictures in `cars/my-car/model/`. It refuses a model that is the wrong size, turned the wrong way
or off the ground. It cannot tell front from back, so check that in the pictures.

**Open all four pictures and compare them with the photos.** Name what is wrong before you change anything. A hole in a picture means a face points
the wrong way.

## 5. Work from big to small

Do not start a step until the one before looks right in the pictures. Expect to export at least once per step.

1. **Size and wheels.** Length, height, wheelbase and wheel size within 2 cm of the published numbers.
2. **Side outline.** Bonnet, windscreen angle, roofline and tail. If this is wrong, nothing later will save it. For a saloon, end the cabin
   before the boot. For a ute or van, add a separate skin for the tray or load area.
3. **From the front and above.** How much the cabin leans in, and how much the nose and tail narrow.
4. **Windows and pillars.** Where the glass starts and stops, and which pillars are painted.
5. **Lamps and grille.** Their outlines are what people recognise first. Make them separate thin meshes that sit just proud of the body.
6. **Wheels.** The right number of spokes, and a gap between tyre and arch like the photo's.
7. **Small parts.** Mirrors, door gaps, roof rails, handles, bumper trim.

Useful limits: up to about 200,000 triangles and 5 MB. Textures do not work, so give each colour its own material. Flat areas that should look
smooth need more cross-sections, not more smoothing. For a crisp edge, put two cross-sections or points close together.

Do not add the maker's badge or name: they are trademarks. If you start from a model someone else made, check that its licence allows it, and note the
source and licence in `references.md`.

## 6. Move the markers to fit

The markers are placed for the example car. For another shape, add `locations` to `cars/<name>/car.json`:

```json
"locations": {
  "engine-bay": [[1.6, 0.75, 0.1], [1.4, 0.8, 0.5]],
  "dash": [[0.7, 0.95, 0.3]]
}
```

Each spot is `[forward, up, right]` in metres, so a point at X, Y, Z in Blender is `[X, Z, -Y]`. Give a few spots for a place that holds several
computers. The place names are listed in the README. Any you leave out stay where they are. Use spots inside the car's outline, and only change
where a place *is*. Do not claim to know where a computer is mounted if you do not.

## 7. Check it in the app

Run `python3 server.py --replay --car my-car`, open the Modules page, and turn the car all the way round.

- The shape, colour and lamps match the photos, and the front is at the front.
- No holes, black patches or flickering surfaces.
- Each marker sits on the right area of the car.
- It loads and turns smoothly.
- `git status` shows nothing from the car's folder.

Then show the user a picture, say which measurements were guesses, and ask what looks wrong. They know the car better than you do.

## If something goes wrong

| What you see | Likely cause |
|---|---|
| "not the size of a car" | Built in millimetres or feet, or along Y |
| The car drives backwards | Front and rear are swapped. The front is towards +X |
| A panel is missing in the pictures, or black in the app | Its faces point inwards. Recalculate the normals |
| Shimmering where two parts meet | Two surfaces in the same place. Move one out by 3 mm or more |
| Dents or waves in the paint | Points in neighbouring cross-sections do not line up. Give each the same role in every section |
| The page still shows the old model | Reload the page |
| The page shows only a list | There is no `car.bin` in that car's folder, or WebGL is off in the browser |
