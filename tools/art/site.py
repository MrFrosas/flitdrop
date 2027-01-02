# Décors et grands objets du site, avec les formes de render.py.
import os, sys
_names = [a for a in sys.argv[sys.argv.index('--') + 2:] if not a.startswith('--')]
_keep = list(sys.argv)
sys.argv = [a for a in sys.argv if a not in _names] + ['_']  # render.py : ses formes, sans ses rendus
exec(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'render.py')).read())
import mathutils


def glass(name, tint, glow, power=0.22, rough=0.06):
    """Verre teinté épais : on devine ce qu'il y a derrière, et il s'allume par dedans."""
    m = mat(name, tint, rough=rough, coat=1, trans=0.82, holo=0)
    b = m.node_tree.nodes['Principled BSDF']
    b.inputs['IOR'].default_value = 1.32
    b.inputs['Emission Color'].default_value = rgb(glow)
    b.inputs['Emission Strength'].default_value = power
    b.inputs['Thin Film Thickness'].default_value = 380
    b.inputs['Thin Film IOR'].default_value = 1.5
    return m


GL = {  # verre du bord, lumière du bord, face haut, face bas, symbole haut, symbole bas
    'clock': ('#10e0aa', '#00b886', '#1fe6b2', '#016a62', '#ffffff', '#c6ffee'),
    'clipboard': ('#ff3d9b', '#d8126f', '#ff6fb2', '#a80550', '#ffffff', '#ffd6e8'),
    'devices': ('#2b8bff', '#0a4df5', '#4fa9ff', '#0536cf', '#ffffff', '#d3e6ff'),
    'mark': ('#1fa8ff', '#0a5cff', '#3fc0ff', '#0641e0', '#ffffff', '#dcebff'),
    'lock': ('#6a5cff', '#3d2bff', '#8a7dff', '#2a1fc0', '#ffffff', '#dedcff'),
    'wifi': ('#1fa8ff', '#0a5cff', '#3fc8ff', '#0641e0', '#ffffff', '#d3f0ff'),
    'key': ('#10e0aa', '#00b886', '#1fe6b2', '#016a62', '#ffffff', '#c6ffee'),
}


def arc(r, a0, a1, th, m, loc, y):
    cu = bpy.data.curves.new('arc', 'CURVE')
    cu.dimensions = '3D'
    cu.bevel_depth, cu.bevel_resolution, cu.use_fill_caps = th, 10, True
    sp = cu.splines.new('POLY')
    n = 48
    sp.points.add(n)
    for i, p in enumerate(sp.points):
        a = math.radians(a0 + (a1 - a0) * i / n)
        p.co = (r * math.cos(a), r * math.sin(a), 0, 1)
    o = bpy.data.objects.new('arc', cu)
    bpy.context.collection.objects.link(o)
    o.rotation_euler = (math.radians(90), 0, 0)
    o.location = (loc[0], y, loc[1])
    cu.materials.append(m)
    for a in (a0, a1):
        a = math.radians(a)
        bpy.ops.mesh.primitive_uv_sphere_add(radius=th, segments=32, ring_count=16, location=(loc[0] + r * math.cos(a), y, loc[1] + r * math.sin(a)))
        bpy.context.object.data.materials.append(m)
        bpy.ops.object.shade_smooth()
    return o


def big(name):
    """La pastille d'une section, en verre épais, pour être vue en très grand."""
    reset()
    bpy.context.scene.cycles.transmission_bounces = 12
    edge, glow, top, bot, g1, g2 = GL[name]
    shape = {'lock': 'mark', 'wifi': 'clock', 'key': 'mark'}.get(name, name)
    k = 0.8
    poly('body', outline(shape), 0.56, glass('body', edge, glow), 0.2, (0, 0, 0))
    poly('face', outline(shape, k), 0.2, grad('face', top, bot, rough=0.1, glow=0.12), 0.08, (0, -0.24, 0))
    g = grad('glyph', g1, g2, rough=0.18, glow=0.3)
    y = -0.4
    if name == 'devices':
        slab('scr', 0.98, 0.68, 0.16, 0.13, g, bevel=0.06, loc=(-0.1, y, 0.13))
        slab('foot', 0.44, 0.12, 0.16, 0.0599, g, bevel=0.045, loc=(-0.1, y, -0.35))
        slab('gap', 0.48, 0.8, 0.17, 0.17, mat('gap', bot, rough=0.3, emit=bot, power=0.3), bevel=0.02, loc=(0.38, y - 0.01, -0.1))
        slab('ph', 0.36, 0.68, 0.2, 0.105, g, bevel=0.06, loc=(0.38, y - 0.05, -0.1))
    elif name == 'clock':
        for a, l in ((0, 0.46), (120, 0.35)):
            t = math.radians(a)
            h = slab('h', 0.16, l + 0.16, 0.17, 0.0799, g, bevel=0.06, loc=(math.sin(t) * l / 2, y, math.cos(t) * l / 2))
            h.rotation_euler = (math.radians(90), t, 0)
    elif name == 'clipboard':
        slab('clip', 0.72, 0.32, 0.42, 0.14, grad('clip', '#ffffff', g2, rough=0.1), bevel=0.09, loc=(0, -0.18, 0.82))
        for i, wd in enumerate((0.84, 0.84, 0.5)):
            slab('l', wd, 0.155, 0.17, 0.0774, g, bevel=0.06, loc=(-0.42 + wd / 2, y, 0.26 - i * 0.34))
    elif name == 'mark':
        arrow(0.9, (0, y - 0.02, 0), g, depth=0.1)
    elif name == 'lock':
        arc(0.235, 0, 180, 0.075, g, (0, 0.14), y)
        for x in (-0.235, 0.235):
            cyl(0.075, 0.2, g, (x, y, 0.05), rot=(0, 0, 0), bevel=0.01)
        slab('lb', 0.84, 0.62, 0.24, 0.17, g, bevel=0.08, loc=(0, y, -0.24))
        cyl(0.085, 0.05, mat('kh', bot, rough=0.3, emit=bot, power=0.4), (0, y - 0.13, -0.19), bevel=0.01)
        slab('kh2', 0.075, 0.2, 0.05, 0.037, mat('kh', bot, rough=0.3, emit=bot, power=0.4), bevel=0.01, loc=(0, y - 0.13, -0.29))
    elif name == 'wifi':
        for r in (0.3, 0.57):
            arc(r, 47, 133, 0.075, g, (0, -0.28), y)
        bpy.ops.mesh.primitive_uv_sphere_add(radius=0.115, segments=48, ring_count=24, location=(0, y, -0.28))
        bpy.context.object.data.materials.append(g)
        bpy.ops.object.shade_smooth()
    elif name == 'key':
        bpy.ops.mesh.primitive_uv_sphere_add(radius=0.235, segments=64, ring_count=32, location=(0, y, 0.24))
        bpy.context.object.scale[1] = 0.5
        bpy.context.object.data.materials.append(g)
        bpy.ops.object.shade_smooth()
        pts = [(0.44 * math.cos(math.radians(a)), 0.42 * math.sin(math.radians(a))) for a in range(0, 181, 2)]
        poly('sh', [(-0.38, -0.06), (0.38, -0.06), (0.43, -0.03)] + pts + [(-0.43, -0.03)], 0.22, g, 0.06, (0, y, -0.44))
    shoot(name, span=2.32, pitch=-11, center=(0, 0, 0.02 if name == 'clipboard' else -0.02))


def gold(name):
    """Le diamant de Pro, ambre : la couleur de Pro et de rien d'autre."""
    reset()
    bpy.ops.mesh.primitive_cone_add(vertices=8, radius1=0.02, radius2=1.0, depth=1.1, location=(0, 0, -0.42))
    lo = bpy.context.object
    bpy.ops.mesh.primitive_cone_add(vertices=8, radius1=1.0, radius2=0.6, depth=0.36, location=(0, 0, 0.31))
    m = mat('g', '#ffc247', metal=0.0, rough=0.06, coat=1, emit='#ff9a12', power=0.62)
    for o in (lo, bpy.context.object):
        o.data.materials.append(m)
        b = o.modifiers.new('b', 'BEVEL')
        b.width, b.segments = 0.018, 3
    icon(name, span=2.5, pitch=14, center=(0, 0, -0.14))


# ---------- le paysage : des dunes de satin bleu, et le fil qui les traverse ----------

def land(name, w, h, c_low, c_mid, c_sky, l1, l2, tall=False, shift=0.0, fil=('#7fe9ff', '#4fe0ff'), power=1.0):
    reset()
    sc = bpy.context.scene
    sc.render.resolution_x, sc.render.resolution_y = w, h
    # le ciel est celui de la page (dégradé CSS) : les dunes sortent détourées
    bg = sc.world.node_tree.nodes['Background']
    bg.inputs[0].default_value = rgb(c_sky)
    bg.inputs[1].default_value = 0.35
    satin = mat('satin', c_mid, rough=0.46)
    b = satin.node_tree.nodes['Principled BSDF']
    b.inputs['Specular IOR Level'].default_value = 0.3
    b.inputs['Sheen Weight'].default_value = 0.35
    b.inputs['Sheen Tint'].default_value = rgb('#58c8ff')
    b.inputs['Emission Color'].default_value = rgb(c_low)
    b.inputs['Emission Strength'].default_value = 0.3
    H = lambda x, y: 0.55 * math.sin(0.55 * x + 0.42 * y + shift) + 0.34 * math.sin(0.9 * x - 0.5 * y + 1.3 - shift * 1.7) + 0.2 * math.sin(1.7 * x + 0.9 * y + 0.4) + 0.045 * max(0, y) ** 1.15
    nx, ny, X, Y = 420, 420, 34, 34
    v = [(-X / 2 + X * i / nx, -4 + Y * j / ny, 0) for j in range(ny + 1) for i in range(nx + 1)]
    v = [(x, y, H(x, y)) for x, y, _ in v]
    f = [(j * (nx + 1) + i, j * (nx + 1) + i + 1, (j + 1) * (nx + 1) + i + 1, (j + 1) * (nx + 1) + i) for j in range(ny) for i in range(nx)]
    me = bpy.data.meshes.new('d')
    me.from_pydata(v, [], f)
    o = bpy.data.objects.new('d', me)
    bpy.context.collection.objects.link(o)
    me.materials.append(satin)
    for p in me.polygons:
        p.use_smooth = True
    cu = bpy.data.curves.new('fil', 'CURVE')
    cu.dimensions = '3D'
    cu.bevel_depth, cu.bevel_resolution = 0.055, 10
    sp = cu.splines.new('NURBS')
    pts = [(-11 + i * 0.5, 7.5 - 4.2 * math.sin(i * 0.17) + 0.6 * math.sin(i * 0.5)) for i in range(46)]
    sp.points.add(len(pts) - 1)
    for p, (x, y) in zip(sp.points, pts):
        p.co = (x, y, H(x, y) + 0.1, 1)
    sp.order_u, sp.use_endpoint_u = 4, True
    wo = bpy.data.objects.new('fil', cu)
    bpy.context.collection.objects.link(wo)
    cu.materials.append(mat('fil', fil[0], rough=0.1, coat=1, emit=fil[1], power=1.5))
    area((-7, 15, 5), 6, 2600 * power, l1, (0, 7, 0))
    area((9, 14, 4), 5, 2000 * power, l2, (1, 7, 0))
    area((0, 2, 11), 7, 520 * power, c_sky, (0, 6, 0))
    cam = bpy.data.cameras.new('c')
    cam.lens = 34 if not tall else 46
    cam.dof.use_dof, cam.dof.focus_distance, cam.dof.aperture_fstop = True, 9.5, 0.5
    c = bpy.data.objects.new('c', cam)
    bpy.context.collection.objects.link(c)
    c.location = (0, -5.4, 2.9)
    c.rotation_euler = (math.radians(80 if not tall else 76), 0, 0)
    sc.camera = c
    # le tracé du fil à l'écran : des objets y voyagent dans la page
    from bpy_extras.object_utils import world_to_camera_view
    bpy.context.view_layer.update()
    q = [world_to_camera_view(sc, c, Vector((x, y, H(x, y) + 0.1))) for x, y in pts]
    open(f'{out}/{name}.path.txt', 'w').write(' '.join(f'{k.x * w:.0f},{(1 - k.y) * h:.0f}' for k in q if k.z > 0 and -0.3 < k.x < 1.3))
    sc.render.filepath = f'{out}/{name}.png'
    bpy.ops.render.render(write_still=True)


SITE = {
    **{n: (lambda n=n: big(n)) for n in GL},
    'gem-pro': lambda: gold('gem-pro'),
    'land': lambda: land('land', 2400, 1350, '#0322c0', '#0a3df0', '#5aa8ff', '#38c8ff', '#b06bff'),
    'land-m': lambda: land('land-m', 1080, 1700, '#0322c0', '#0a3df0', '#5aa8ff', '#38c8ff', '#b06bff', tall=True),
    'land-mint': lambda: land('land-mint', 1800, 1100, '#004a44', '#00806c', '#4fe0b8', '#3dffc0', '#2fb4ff', shift=1.1, fil=('#c8ffe9', '#7dffd2'), power=0.9),
    'land-rose': lambda: land('land-rose', 1800, 1100, '#7a0048', '#d00a72', '#ff8fc4', '#ff9a5c', '#c44dff', shift=2.3, fil=('#ffe0ef', '#ffb0d6'), power=0.9),
    'land-violet': lambda: land('land-violet', 1800, 1100, '#2310a0', '#3d22e6', '#9a8cff', '#4fb0ff', '#ff6fd0', shift=3.6, fil=('#dcd8ff', '#a9a0ff'), power=0.9),
    'land-night': lambda: land('land-night', 1800, 1100, '#020824', '#081a5c', '#2a50c0', '#1e7bff', '#5a3dff', shift=4.7, power=0.55),
}
for k in _names or SITE:
    SITE[k]()
