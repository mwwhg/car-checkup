"""Builds car.bin, the 3D model of the bundled example: a simple, invented hatchback. Needs only Python.

    python3 cars/example/build_car.py

Copy it into your own car's folder and change the numbers to make a model of your car.

car.bin, little-endian: three uint32 (0x31524143, vertex count, index count), then for every vertex a position (3 float32),
then a normal (4 int8, last one 0), then a colour (4 uint8: red, green, blue, shine), then the triangle indices (uint32).
Metres. x forward, y up, z to the car's right.
"""
import math
import os
import struct

PAINT, GLASS, DARK, TYRE = (46, 134, 122, 255), (30, 38, 48, 230), (18, 20, 23, 60), (24, 25, 28, 20)
RIM, LAMP, TAIL = (205, 208, 212, 200), (232, 238, 244, 220), (176, 24, 28, 220)
points, normals, colours = [], [], []


def face(corners, colour, inside):
    """A flat polygon. `inside` is any point behind it, so the normal can be pointed outwards."""
    a, b, c = corners[0], corners[1], corners[2]
    u, v = [b[i] - a[i] for i in range(3)], [c[i] - a[i] for i in range(3)]
    n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
    size = math.hypot(*n)
    if size < 1e-9:
        return
    middle = [sum(p[i] for p in corners) / len(corners) for i in range(3)]
    if sum(n[i] * (middle[i] - inside[i]) for i in range(3)) < 0:
        size = -size
    n = [round(x / size * 127) for x in n]
    for i in range(1, len(corners) - 1):
        for p in (corners[0], corners[i], corners[i + 1]):
            points.append(p)
            normals.append(n)
            colours.append(colour)


def box(centre, size, colour):
    x, y, z = ([c - s / 2, c + s / 2] for c, s in zip(centre, size))
    for i in (0, 1):
        face([(x[i], y[0], z[0]), (x[i], y[1], z[0]), (x[i], y[1], z[1]), (x[i], y[0], z[1])], colour, centre)
        face([(x[0], y[i], z[0]), (x[1], y[i], z[0]), (x[1], y[i], z[1]), (x[0], y[i], z[1])], colour, centre)
        face([(x[0], y[0], z[i]), (x[1], y[0], z[i]), (x[1], y[1], z[i]), (x[0], y[1], z[i])], colour, centre)


def disc(x, y, z0, z1, radius, colour, n=28):
    """A wheel-like cylinder from z0 out to z1."""
    ring = [(x + radius * math.cos(i * 2 * math.pi / n), y + radius * math.sin(i * 2 * math.pi / n)) for i in range(n)]
    inside = (x, y, (z0 + z1) / 2)
    for i in range(n):
        (ax, ay), (bx, by) = ring[i], ring[(i + 1) % n]
        face([(ax, ay, z0), (bx, by, z0), (bx, by, z1), (ax, ay, z1)], colour, inside)
    face([(a, b, z1) for a, b in ring], colour, inside)


def body():
    # x, half width, bottom, shoulder height
    rows = [(-2.02, .66, .42, .78), (-1.95, .78, .30, .90), (-1.40, .86, .22, .95), (-.40, .88, .19, .95), (.95, .88, .19, .93),
            (1.45, .87, .21, .87), (1.90, .82, .24, .77), (2.12, .72, .30, .66), (2.18, .60, .36, .58)]

    def outline(x, w, low, high):
        half = [(w * .80, low), (w, low + (high - low) * .22), (w, low + (high - low) * .66), (w * .95, high - .05), (w * .84, high)]
        return [(x, y, z) for z, y in half] + [(x, y, -z) for z, y in reversed(half)]
    rings = [outline(*r) for r in rows]
    for a, b, ra, rb in zip(rings, rings[1:], rows, rows[1:]):
        inside = ((ra[0] + rb[0]) / 2, (ra[2] + ra[3]) / 2, 0)
        for i in range(len(a)):
            j = (i + 1) % len(a)
            corner = i in (2, 6)  # the strip just under the shoulder, where the lamps go
            colour = DARK if i == len(a) - 1 else LAMP if corner and ra[0] >= 1.90 else TAIL if corner and rb[0] <= -1.95 else PAINT
            face([a[i], b[i], b[j], a[j]], colour, inside)
    face(rings[0], PAINT, (0, .6, 0))
    face(rings[-1], PAINT, (0, .6, 0))


def cabin():
    # x, base height, roof height, half width at base and roof, then the colours of the sides and top up to the next row
    rows = [(-1.93, .90, .93, .74, .70, GLASS, GLASS), (-1.62, .94, 1.38, .79, .60, PAINT, PAINT), (-1.42, .94, 1.43, .80, .61, GLASS, PAINT),
            (-.52, .94, 1.47, .82, .62, PAINT, PAINT), (-.42, .94, 1.47, .82, .62, GLASS, PAINT), (.28, .93, 1.44, .82, .61, GLASS, GLASS),
            (1.12, .90, .93, .78, .70, None, None)]
    for a, b in zip(rows, rows[1:]):
        inside = ((a[0] + b[0]) / 2, 1.0, 0)
        for s in (1, -1):
            face([(a[0], a[1], s * a[3]), (b[0], b[1], s * b[3]), (b[0], b[2], s * b[4]), (a[0], a[2], s * a[4])], a[5], inside)
        face([(a[0], a[2], a[4]), (b[0], b[2], b[4]), (b[0], b[2], -b[4]), (a[0], a[2], -a[4])], a[6], inside)


def main():
    body()
    cabin()
    for x in (1.35, -1.30):
        for s in (1, -1):
            disc(x, .33, s * .60, s * .885, .385, DARK)  # wheel arch
            disc(x, .32, s * .66, s * .905, .32, TYRE)
            disc(x, .32, s * .70, s * .912, .205, RIM)
            disc(x, .32, s * .70, s * .918, .06, DARK)
    for s in (1, -1):
        box((.72, .98, s * .92), (.12, .11, .16), PAINT)  # mirror
    box((2.17, .45, 0), (.05, .13, .90), DARK)
    count = len(points)
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "car.bin"), "wb") as f:
        f.write(struct.pack("<3I", 0x31524143, count, count))
        f.write(b"".join(struct.pack("<3f", *p) for p in points))
        f.write(b"".join(struct.pack("<4b", *n, 0) for n in normals))
        f.write(b"".join(struct.pack("<4B", *c) for c in colours))
        f.write(struct.pack(f"<{count}I", *range(count)))
    print(f"car.bin written: {count // 3} triangles")


if __name__ == "__main__":
    main()
