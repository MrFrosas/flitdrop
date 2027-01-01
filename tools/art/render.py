# Objets 3D de l'interface, modélisés ici et rendus avec Blender (Cycles).
#   blender -b -P tools/art/render.py -- <dossier de sortie> [nom ...] [--size=640] [--samples=160]
import bpy, math, sys
from mathutils import Vector

args = sys.argv[sys.argv.index('--') + 1:]
out = args[0]
only = [a for a in args[1:] if not a.startswith('--')]
opt = dict(a[2:].split('=') for a in args[1:] if a.startswith('--'))
SIZE, SAMPLES = int(opt.get('size', 640)), int(opt.get('samples', 160))


def rgb(h, a=1.0):
    h = h.lstrip('#')
    c = [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    return tuple(((x / 12.92) if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4) for x in c) + (a,)


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    sc.render.engine = 'CYCLES'
    try:
        p = bpy.context.preferences.addons['cycles'].preferences
        p.compute_device_type = 'METAL'
        p.get_devices()
        for d in p.devices:
            d.use = True
        sc.cycles.device = 'GPU'
    except Exception as e:
        print('CPU', e)
    sc.cycles.samples = SAMPLES
    sc.cycles.use_denoising = True
    sc.render.film_transparent = True
    sc.render.resolution_x = sc.render.resolution_y = SIZE
    sc.render.image_settings.file_format = 'PNG'
    sc.render.image_settings.color_mode = 'RGBA'
    sc.view_settings.view_transform = 'Standard'
    w = bpy.data.worlds.new('w')
    sc.world = w
    w.use_nodes = True
    bg = w.node_tree.nodes.get('Background') or w.node_tree.nodes.new('ShaderNodeBackground')
    bg.inputs[0].default_value = rgb('#9fc4ff')
    bg.inputs[1].default_value = 0.35


def mat(name, color, metal=0.0, rough=0.35, coat=0.0, emit=None, power=0.0, trans=0.0, holo=0.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes['Principled BSDF']
    b.inputs['Base Color'].default_value = rgb(color)
    b.inputs['Metallic'].default_value = metal
    b.inputs['Roughness'].default_value = rough
    b.inputs['Coat Weight'].default_value = coat
    b.inputs['Coat Roughness'].default_value = 0.04
    b.inputs['Transmission Weight'].default_value = trans
    if emit:
        b.inputs['Emission Color'].default_value = rgb(emit)
        b.inputs['Emission Strength'].default_value = power
    if holo:
        # irisation : les bords qui fuient passent du cyan au rose puis à l'or
        nt = m.node_tree
        lw = nt.nodes.new('ShaderNodeLayerWeight')
        lw.inputs['Blend'].default_value = 0.42
        rp = nt.nodes.new('ShaderNodeValToRGB')
        el = rp.color_ramp.elements
        el[0].position, el[0].color = 0.28, (0, 0, 0, 1)
        el[1].position, el[1].color = 1.0, rgb('#ffe9a8')
        for pos, c in ((0.46, '#2aa8ff'), (0.62, '#7a6bff'), (0.78, '#ff6fc4'), (0.9, '#ffb07a')):
            x = el.new(pos)
            x.color = rgb(c)
        nt.links.new(lw.outputs['Facing'], rp.inputs[0])
        nt.links.new(rp.outputs[0], b.inputs['Emission Color'])
        b.inputs['Emission Strength'].default_value = holo
        b.inputs['Thin Film Thickness'].default_value = 420
        b.inputs['Thin Film IOR'].default_value = 1.6
    return m


def screen_mat(c1, c2, c3, power=0.95, ang=35, scale=1.0):
    """Fond d'écran : rubans de lumière qui se recouvrent, sous un verre brillant."""
    m = mat('screen', '#02040a', rough=0.1, coat=0.6)
    nt = m.node_tree
    b = nt.nodes['Principled BSDF']
    N, L = nt.nodes.new, nt.links.new
    tc = N('ShaderNodeTexCoord')
    mp = N('ShaderNodeMapping')
    mp.inputs['Rotation'].default_value = (0, 0, math.radians(ang))
    L(tc.outputs['Generated'], mp.inputs[0])
    wv = N('ShaderNodeTexWave')
    wv.wave_profile = 'SAW'
    wv.inputs['Scale'].default_value = 0.62 * scale
    wv.inputs['Distortion'].default_value = 2.6
    wv.inputs['Detail'].default_value = 0.0
    wv.inputs['Detail Scale'].default_value = 0.8
    wv.inputs['Phase Offset'].default_value = 1.1
    L(mp.outputs[0], wv.inputs['Vector'])
    gr = N('ShaderNodeValToRGB')
    e = gr.color_ramp.elements
    e[0].position, e[0].color = 0.0, rgb(c3)
    e[1].position, e[1].color = 1.0, rgb(c1)
    gr.color_ramp.elements.new(0.55).color = rgb(c2)
    L(wv.outputs['Fac'], gr.inputs[0])
    L(gr.outputs[0], b.inputs['Emission Color'])
    b.inputs['Emission Strength'].default_value = power
    return m


def label(txt, size, loc, m):
    cu = bpy.data.curves.new('txt', 'FONT')
    cu.body = txt
    cu.size = size
    cu.align_x, cu.align_y = 'CENTER', 'CENTER'
    if opt.get('font'):
        cu.font = bpy.data.fonts.load(opt['font'])
    cu.extrude = 0.0008
    o = bpy.data.objects.new('txt', cu)
    bpy.context.collection.objects.link(o)
    o.rotation_euler = (math.radians(90), 0, 0)
    o.location = loc
    cu.materials.append(m)
    return o


def slab(name, w, h, d, r, m, bevel=0.03, loc=(0, 0, 0), segs=6):
    """Plaque à coins ronds (face vers -Y), arêtes adoucies."""
    cu = bpy.data.curves.new(name, 'CURVE')
    cu.dimensions = '2D'
    cu.fill_mode = 'BOTH'
    sp = cu.splines.new('POLY')
    pts, n = [], 20
    for cx, cy, a0 in ((w / 2 - r, h / 2 - r, 0), (-w / 2 + r, h / 2 - r, 90), (-w / 2 + r, -h / 2 + r, 180), (w / 2 - r, -h / 2 + r, 270)):
        for i in range(n + 1):
            a = math.radians(a0 + 90 * i / n)
            # superellipse légère : des coins continus, pas des arcs collés
            ca, sa = math.cos(a), math.sin(a)
            k = 2 / 2.4
            pts.append((cx + r * math.copysign(abs(ca) ** k, ca), cy + r * math.copysign(abs(sa) ** k, sa)))
    sp.points.add(len(pts) - 1)
    for p, (x, y) in zip(sp.points, pts):
        p.co = (x, y, 0, 1)
    sp.use_cyclic_u = True
    cu.extrude = max(0.0005, d / 2 - bevel)
    cu.bevel_depth = bevel
    cu.bevel_resolution = segs
    cu.offset = -bevel
    o = bpy.data.objects.new(name, cu)
    bpy.context.collection.objects.link(o)
    o.rotation_euler = (math.radians(90), 0, 0)
    o.location = loc
    cu.materials.append(m)
    return o


def cyl(r, d, m, loc, rot=(90, 0, 0), bevel=0.01):
    bpy.ops.mesh.primitive_cylinder_add(radius=r, depth=d, vertices=96, location=loc, rotation=[math.radians(a) for a in rot])
    o = bpy.context.object
    o.data.materials.append(m)
    b = o.modifiers.new('b', 'BEVEL')
    b.width, b.segments = bevel, 5
    bpy.ops.object.shade_smooth()
    return o


def arrow(scale, loc, m, depth=0.03):
    """La flèche de Flitdrop."""
    cu = bpy.data.curves.new('arrow', 'CURVE')
    cu.dimensions = '3D'
    cu.bevel_depth = 0.085
    cu.bevel_resolution = 8
    cu.use_fill_caps = True
    for pts in (((0, -0.5), (0, 0.46)), ((-0.4, 0.08), (0, 0.48), (0.4, 0.08))):
        sp = cu.splines.new('POLY')
        sp.points.add(len(pts) - 1)
        for p, (x, y) in zip(sp.points, pts):
            p.co = (x, y, 0, 1)
    o = bpy.data.objects.new('arrow', cu)
    bpy.context.collection.objects.link(o)
    o.rotation_euler = (math.radians(90), 0, 0)
    o.scale = (scale, scale, scale * depth / 0.085)
    o.location = loc
    cu.materials.append(m)
    for x, y in ((0, -0.5), (-0.4, 0.08), (0.4, 0.08), (0, 0.48)):
        bpy.ops.mesh.primitive_uv_sphere_add(radius=0.085 * scale, segments=32, ring_count=16, location=(loc[0] + x * scale, loc[1], loc[2] + y * scale))
        s = bpy.context.object
        s.scale[1] = depth / 0.085
        s.data.materials.append(m)
        bpy.ops.object.shade_smooth()


def area(loc, size, power, color, target=(0, 0, 0)):
    l = bpy.data.lights.new('a', 'AREA')
    l.size, l.energy, l.color = size, power, rgb(color)[:3]
    o = bpy.data.objects.new('a', l)
    bpy.context.collection.objects.link(o)
    o.location = loc
    o.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat('-Z', 'Y').to_euler()
    o.visible_camera = False


def shoot(name, span=2.7, yaw=-24, pitch=9, center=(0, 0, 0)):
    sc = bpy.context.scene
    root = bpy.data.objects.new('root', None)
    bpy.context.collection.objects.link(root)
    for o in list(bpy.context.scene.objects):
        if o.type in ('CURVE', 'MESH', 'FONT') and o.parent is None:
            o.parent = root
    root.rotation_euler = (math.radians(pitch), 0, math.radians(yaw))
    area((-3.2, -4.2, 3.6), 2.6, 470, '#fff8ef')
    area((4.0, -1.6, 1.2), 1.6, 260, '#7fd4ff')
    area((-3.6, 1.8, 0.4), 1.8, 320, '#4d8dff')
    area((0.5, 2.4, 4.2), 2.4, 420, '#dff1ff')
    area((0.6, -4.6, -1.6), 2.8, 130, '#e8f0ff')
    cam = bpy.data.cameras.new('c')
    cam.lens = 85
    c = bpy.data.objects.new('c', cam)
    bpy.context.collection.objects.link(c)
    dist = span * 85 / 36
    c.location = (center[0], -dist, center[2])
    c.rotation_euler = (math.radians(90), 0, 0)
    sc.camera = c
    sc.render.filepath = f'{out}/{name}.png'
    bpy.ops.render.render(write_still=True)


WHITE = lambda: mat('white', '#ffffff', rough=0.3, emit='#ffffff', power=1.1)


def phone(name, frame, wall, island):
    reset()
    w, h, d, r = 1.06, 2.2, 0.13, 0.2 if island else 0.15
    slab('body', w, h, d, r, mat('frame', frame, metal=1, rough=0.22), bevel=0.045)
    slab('glass', w - 0.045, h - 0.045, 0.03, r - 0.02, mat('bezel', '#02040a', rough=0.08, coat=1), bevel=0.008, loc=(0, -d / 2 - 0.004, 0))
    slab('scr', w - 0.13, h - 0.13, 0.006, r - 0.055, screen_mat(*wall), bevel=0.002, loc=(0, -d / 2 - 0.021, 0))
    hole = mat('hole', '#000000', rough=0.1)
    if island:
        slab('isl', 0.28, 0.08, 0.004, 0.0399, hole, bevel=0.001, loc=(0, -d / 2 - 0.026, h / 2 - 0.155))
        for z, l in ((0.62, 0.14), (0.38, 0.22), (0.1, 0.22)):
            slab('k', 0.02, l, 0.05, 0.009, mat('key', frame, metal=1, rough=0.25), bevel=0.004, loc=(-w / 2 - 0.006, 0, z))
    else:
        cyl(0.034, 0.006, hole, (0, -d / 2 - 0.026, h / 2 - 0.14), bevel=0.001)
    for z, l in ((0.45, 0.32),):
        slab('k', 0.02, l, 0.05, 0.009, mat('key2', frame, metal=1, rough=0.25), bevel=0.004, loc=(w / 2 + 0.006, 0, z))
    label('9:41', 0.34, (0, -d / 2 - 0.028, 0.56), WHITE())
    for x in (-0.33, 0.33):
        slab('q', 0.16, 0.16, 0.004, 0.0799, mat('q', '#ffffff', rough=0.3, emit='#ffffff', power=0.35), bevel=0.001, loc=(x, -d / 2 - 0.027, -0.86))
    slab('bar', 0.36, 0.018, 0.004, 0.0089, WHITE(), bevel=0.001, loc=(0, -d / 2 - 0.027, -0.985))
    shoot(name, span=2.62, yaw=-27, pitch=8)


def tablet(name):
    reset()
    w, h, d = 1.62, 2.16, 0.1
    slab('body', w, h, d, 0.15, mat('f', '#b9c6dc', metal=1, rough=0.24), bevel=0.035)
    slab('g', w - 0.04, h - 0.04, 0.03, 0.135, mat('bz', '#02040a', rough=0.08, coat=1), bevel=0.008, loc=(0, -d / 2 - 0.004, 0))
    slab('s', w - 0.19, h - 0.19, 0.006, 0.07, screen_mat('#7fe3ff', '#1f7bff', '#1b2fd0'), bevel=0.002, loc=(0, -d / 2 - 0.021, 0))
    label('9:41', 0.34, (0, -d / 2 - 0.028, 0.62), WHITE())
    slab('bar', 0.42, 0.018, 0.004, 0.0089, WHITE(), bevel=0.001, loc=(0, -d / 2 - 0.027, -0.95))
    shoot(name, span=2.72, yaw=-27, pitch=8)


def monitor(name):
    reset()
    alu = mat('alu', '#c9d3e4', metal=1, rough=0.26)
    w, h, d, z = 2.5, 1.5, 0.1, 0.36
    slab('body', w, h, d, 0.1, alu, bevel=0.035, loc=(0, 0, z))
    slab('g', w - 0.035, h - 0.035, 0.03, 0.088, mat('bz', '#02040a', rough=0.08, coat=1), bevel=0.008, loc=(0, -d / 2 - 0.004, z))
    slab('s', w - 0.14, h - 0.14, 0.006, 0.05, screen_mat('#ffd9a8', '#6f8dff', '#2a2f9e'), bevel=0.002, loc=(0, -d / 2 - 0.021, z))
    slab('neck', 0.52, 0.72, 0.05, 0.03, alu, bevel=0.015, loc=(0, 0.14, -0.62))
    b = slab('base', 0.95, 0.66, 0.05, 0.1, alu, bevel=0.018, loc=(0, 0.02, -0.98))
    b.rotation_euler = (0, 0, 0)
    glass = mat('dock', '#ffffff', rough=0.3, emit='#ffffff', power=0.35)
    slab('dock', 1.06, 0.14, 0.004, 0.045, glass, bevel=0.001, loc=(0, -d / 2 - 0.027, z - 0.58))
    for i, c in enumerate(('#2f9bff', '#ff5c8a', '#ffb648', '#22c58b', '#8a6bff', '#f4f7ff')):
        slab('ic', 0.095, 0.095, 0.004, 0.026, mat('ic', c, rough=0.3, emit=c, power=0.9), bevel=0.001, loc=(-0.4 + i * 0.16, -d / 2 - 0.032, z - 0.58))
    slab('mb', w - 0.14, 0.04, 0.004, 0.0199, glass, bevel=0.001, loc=(0, -d / 2 - 0.027, z + h / 2 - 0.09))
    shoot(name, span=3.05, yaw=-25, pitch=8, center=(0, 0, -0.1))


def laptop(name, wall, body='#6d7f9f'):
    reset()
    al = mat('al', body, metal=1, rough=0.28)
    w, h, d = 2.5, 1.6, 0.06
    tilt = math.radians(-16)
    parts = [slab('lid', w, h, d, 0.09, al, bevel=0.022, loc=(0, 0, 0)),
             slab('g', w - 0.04, h - 0.04, 0.02, 0.075, mat('bz', '#02040a', rough=0.08, coat=1), bevel=0.006, loc=(0, -d / 2 - 0.003, 0)),
             slab('s', w - 0.13, h - 0.16, 0.005, 0.035, screen_mat(*wall), bevel=0.002, loc=(0, -d / 2 - 0.015, 0.012))]
    before = set(bpy.context.scene.objects)
    slab('tb', w - 0.14, 0.11, 0.004, 0.03, mat('tb', '#ffffff', rough=0.3, emit='#ffffff', power=0.4), bevel=0.001, loc=(0, -d / 2 - 0.021, -h / 2 + 0.15))
    for i, c in enumerate(('#2f9bff', '#ffb648', '#22c58b', '#ff5c8a', '#8a6bff')):
        slab('ic', 0.07, 0.07, 0.004, 0.018, mat('ic', c, rough=0.3, emit=c, power=0.9), bevel=0.001, loc=(-0.24 + i * 0.12, -d / 2 - 0.026, -h / 2 + 0.15))
    parts += [o for o in bpy.context.scene.objects if o not in before]
    hinge = bpy.data.objects.new('hinge', None)
    bpy.context.collection.objects.link(hinge)
    for o in parts:
        o.location.z += h / 2
        o.parent = hinge
    hinge.rotation_euler = (tilt, 0, 0)
    hinge.location = (0, 0.62, -0.62)
    base = slab('base', w, 1.5, 0.085, 0.1, al, bevel=0.03, loc=(0, -0.12, -0.66))
    base.rotation_euler = (0, 0, 0)
    deck = mat('keys', '#141c2e', rough=0.5)
    for row in range(5):
        for col in range(13):
            k = slab('key', 0.135, 0.125, 0.02, 0.025, deck, bevel=0.005, loc=(-0.99 + col * 0.165, 0.42 - row * 0.155, -0.612), segs=2)
            k.rotation_euler = (0, 0, 0)
    pad = slab('pad', 0.82, 0.42, 0.01, 0.04, mat('pad', body, metal=0.9, rough=0.2), bevel=0.003, loc=(0, -0.58, -0.614))
    pad.rotation_euler = (0, 0, 0)
    for o in (hinge,):
        o.name = 'hinge'
    # la charnière suit la racine
    sc = bpy.context.scene
    root = bpy.data.objects.new('pre', None)
    bpy.context.collection.objects.link(root)
    hinge.parent = root
    for o in list(sc.objects):
        if o.type in ('CURVE', 'MESH', 'FONT') and o.parent is None:
            o.parent = root
    root.rotation_euler = (math.radians(15), 0, math.radians(-25))
    shoot(name, span=3.1, yaw=0, pitch=0, center=(0, 0, 0.02))


def clock(name):
    reset()
    cyl(1.0, 0.34, mat('rim', '#0fd0b4', metal=0.05, rough=0.2, coat=1, holo=0.55), (0, 0, 0), bevel=0.11)
    cyl(0.8, 0.05, mat('face', '#f4fffd', rough=0.25, coat=1), (0, -0.165, 0), bevel=0.02)
    tick = mat('tick', '#0a6f70', rough=0.35)
    for i in range(12):
        a = math.radians(i * 30)
        l = 0.13 if i % 3 == 0 else 0.06
        t = slab('t', 0.035, l, 0.02, 0.0165, tick, bevel=0.004, loc=(0.66 * math.sin(a), -0.198, 0.66 * math.cos(a)), segs=3)
        t.rotation_euler = (math.radians(90), a, 0)
    hand = mat('hand', '#063f4c', rough=0.25, coat=1)
    for ang, l, wd in ((-58, 0.4, 0.075), (48, 0.58, 0.058)):
        a = math.radians(ang)
        t = slab('h', wd, l, 0.04, wd / 2 - 0.001, hand, bevel=0.012, loc=(math.sin(a) * l * 0.42, -0.24, math.cos(a) * l * 0.42))
        t.rotation_euler = (math.radians(90), a, 0)
    cyl(0.075, 0.07, mat('pin', '#ffb648', rough=0.2, coat=1), (0, -0.265, 0), bevel=0.02)
    shoot(name, span=2.55, yaw=-26, pitch=10)


def clipboard(name):
    reset()
    slab('board', 1.6, 2.05, 0.16, 0.2, mat('b', '#ff5c8a', rough=0.22, coat=1, holo=0.55), bevel=0.06)
    slab('paper', 1.3, 1.66, 0.05, 0.08, mat('p', '#fffafc', rough=0.45), bevel=0.018, loc=(0, -0.1, -0.1))
    ln = mat('l', '#ffb3c8', rough=0.4)
    for i, wd in enumerate((0.9, 0.72, 0.9, 0.5)):
        slab('l', wd, 0.1, 0.02, 0.0499, ln if i else mat('l0', '#ff7ba0', rough=0.35), bevel=0.004, loc=(-0.5 + wd / 2, -0.13, 0.36 - i * 0.28))
    metal = mat('m', '#ffe3ec', metal=1, rough=0.16)
    slab('clip', 0.74, 0.24, 0.16, 0.09, metal, bevel=0.045, loc=(0, -0.13, 0.93))
    slab('clip2', 0.36, 0.26, 0.12, 0.12, metal, bevel=0.045, loc=(0, -0.11, 1.07))
    shoot(name, span=2.75, yaw=-26, pitch=9, center=(0, 0, 0.05))


def dials(name):
    reset()
    slab('plate', 2.0, 2.0, 0.2, 0.42, mat('b', '#6f93e8', rough=0.25, coat=1, metal=0.1, holo=0.55), bevel=0.08)
    groove = mat('g', '#33476b', rough=0.5)
    knob = mat('k', '#f6f9ff', rough=0.18, coat=1)
    on = mat('on', '#2f9bff', rough=0.3, emit='#2f9bff', power=0.5)
    for x, z in ((-0.52, 0.32), (0, -0.38), (0.52, 0.12)):
        slab('g', 0.13, 1.34, 0.04, 0.0649, groove, bevel=0.01, loc=(x, -0.1, 0))
        l = z + 0.67
        slab('on', 0.13, l, 0.045, 0.0649, on, bevel=0.01, loc=(x, -0.102, -0.67 + l / 2))
        cyl(0.185, 0.17, knob, (x, -0.2, z), bevel=0.05)
    shoot(name, span=2.62, yaw=-26, pitch=10)


def mark(name):
    reset()
    m = mat('tile', '#0a6bff', rough=0.16, coat=1, holo=0.55)
    nt = m.node_tree
    b = nt.nodes['Principled BSDF']
    tc = nt.nodes.new('ShaderNodeTexCoord')
    sx = nt.nodes.new('ShaderNodeSeparateXYZ')
    rp = nt.nodes.new('ShaderNodeValToRGB')
    rp.color_ramp.elements[0].color = rgb('#0a5cff')
    rp.color_ramp.elements[1].color = rgb('#42c8ff')
    nt.links.new(tc.outputs['Generated'], sx.inputs[0])
    nt.links.new(sx.outputs[1], rp.inputs[0])
    nt.links.new(rp.outputs[0], b.inputs['Base Color'])
    slab('tile', 2.0, 2.0, 0.46, 0.5, m, bevel=0.17, segs=14)
    arrow(1.05, (0, -0.25, 0), mat('w', '#ffffff', rough=0.18, coat=1, emit='#ffffff', power=0.25), depth=0.11)
    shoot(name, span=2.66, yaw=-26, pitch=10)


# ---------- types de fichiers : petits objets lisibles à 44 px ----------

def icon(name, **k):
    shoot(name, span=k.get('span', 2.35), yaw=k.get('yaw', -24), pitch=k.get('pitch', 12), center=k.get('center', (0, 0, 0)))


def poly(name, pts, d, m, bevel, loc):
    cu = bpy.data.curves.new(name, 'CURVE')
    cu.dimensions = '2D'
    cu.fill_mode = 'BOTH'
    sp = cu.splines.new('POLY')
    sp.points.add(len(pts) - 1)
    for p, (x, y) in zip(sp.points, pts):
        p.co = (x, y, 0, 1)
    sp.use_cyclic_u = True
    cu.extrude, cu.bevel_depth, cu.bevel_resolution, cu.offset = max(0.0005, d / 2 - bevel), bevel, 8, -bevel
    o = bpy.data.objects.new(name, cu)
    bpy.context.collection.objects.link(o)
    o.rotation_euler = (math.radians(90), 0, 0)
    o.location = loc
    cu.materials.append(m)
    return o


def rounded(pts, r, n=10):
    """Polygone aux coins arrondis."""
    out_ = []
    for i, p in enumerate(pts):
        a, c = Vector(pts[i - 1]), Vector(pts[(i + 1) % len(pts)])
        p = Vector(p)
        u, v = (a - p).normalized(), (c - p).normalized()
        t = min(r, (a - p).length / 2, (c - p).length / 2)
        p0, p1 = p + u * t, p + v * t
        for k in range(n + 1):
            s_ = k / n
            q = (1 - s_) ** 2 * p0 + 2 * s_ * (1 - s_) * p + s_ ** 2 * p1
            out_.append((q.x, q.y))
    return out_


def i_photo():
    reset()
    slab('fr', 1.9, 1.6, 0.24, 0.3, mat('f', '#ffffff', rough=0.2, coat=1, holo=0.5), bevel=0.09)
    slab('sky', 1.58, 1.28, 0.05, 0.18, mat('s', '#2ba6ff', rough=0.2, coat=1, emit='#1b8cff', power=0.35), bevel=0.02, loc=(0, -0.12, 0))
    bpy.ops.mesh.primitive_uv_sphere_add(radius=0.2, segments=48, ring_count=24, location=(0.42, -0.18, 0.3))
    bpy.context.object.data.materials.append(mat('sun', '#ffd34d', rough=0.25, emit='#ffc021', power=0.5))
    bpy.ops.object.shade_smooth()
    poly('m1', rounded([(-0.76, -0.6), (-0.22, 0.3), (0.34, -0.6)], 0.14), 0.12, mat('m1', '#12c08a', rough=0.25, coat=1), 0.04, (0, -0.19, 0))
    poly('m2', rounded([(-0.1, -0.6), (0.36, 0.02), (0.77, -0.6)], 0.13), 0.12, mat('m2', '#7ff0b0', rough=0.25, coat=1), 0.04, (0, -0.25, 0))
    icon('f-photo')


def i_video():
    reset()
    slab('b', 1.95, 1.5, 0.34, 0.42, mat('b', '#6a4dff', rough=0.16, coat=1, holo=0.75), bevel=0.14)
    poly('p', rounded([(-0.3, 0.42), (0.46, 0), (-0.3, -0.42)], 0.17), 0.2, mat('p', '#ffffff', rough=0.2, coat=1, emit='#ffffff', power=0.25), 0.07, (0, -0.22, 0))
    icon('f-video')


def i_audio():
    reset()
    m = mat('n', '#ff3d9a', rough=0.16, coat=1, holo=0.75)
    for x, z in ((-0.5, -0.56), (0.44, -0.4)):
        bpy.ops.mesh.primitive_uv_sphere_add(radius=0.33, segments=64, ring_count=32, location=(x, 0, z))
        o = bpy.context.object
        o.scale = (1.12, 0.7, 0.86)
        o.rotation_euler = (0, math.radians(-18), 0)
        o.data.materials.append(m)
        bpy.ops.object.shade_smooth()
    for x, z0, z1 in ((-0.22, -0.5, 0.62), (0.72, -0.34, 0.78)):
        cyl(0.085, z1 - z0, m, (x, 0, (z0 + z1) / 2), rot=(0, 0, 0), bevel=0.04)
    poly('bm', rounded([(-0.305, 0.34), (0.805, 0.5), (0.805, 0.88), (-0.305, 0.72)], 0.09), 0.2, m, 0.07, (0, 0, 0))
    icon('f-audio', center=(0.1, 0, 0.02))


def page(c, band=None):
    w, h = 1.42, 1.86
    k = 0.44
    pts = rounded([(-w / 2, -h / 2), (w / 2, -h / 2), (w / 2, h / 2 - k), (w / 2 - k, h / 2), (-w / 2, h / 2)], 0.17)
    poly('pg', pts, 0.2, mat('pg', '#ffffff', rough=0.25, coat=1, holo=0.5), 0.07, (0, 0, 0))
    poly('fold', rounded([(w / 2 - k, h / 2), (w / 2 - k, h / 2 - k), (w / 2, h / 2 - k)], 0.08), 0.1, mat('fo', c, rough=0.2, coat=1), 0.035, (-0.02, -0.11, -0.02))
    return mat('ln', c, rough=0.25, coat=1)


def i_doc():
    reset()
    m = page('#2f8dff')
    for i, wd in enumerate((0.5, 0.94, 0.94, 0.66)):
        slab('l', wd, 0.12, 0.05, 0.0599, m, bevel=0.018, loc=(-0.47 + wd / 2, -0.11, 0.38 - i * 0.29))
    icon('f-doc')


def i_pdf():
    reset()
    m = page('#ff4d4f')
    slab('bd', 1.62, 0.62, 0.16, 0.16, mat('bd', '#ff3b3f', rough=0.16, coat=1, holo=0.5), bevel=0.06, loc=(0, -0.13, -0.3))
    t = label('PDF', 0.5, (0, -0.22, -0.31), WHITE())
    t.data.extrude = 0.02
    for i, wd in enumerate((0.5, 0.8)):
        slab('l', wd, 0.11, 0.05, 0.0549, m, bevel=0.018, loc=(-0.47 + wd / 2, -0.11, 0.5 - i * 0.26))
    icon('f-pdf')


def i_sheet():
    reset()
    slab('b', 1.72, 1.72, 0.26, 0.34, mat('b', '#14b86a', rough=0.16, coat=1, holo=0.6), bevel=0.1)
    w = mat('c', '#ffffff', rough=0.25, coat=1)
    g = mat('c2', '#b8f5d3', rough=0.25, coat=1)
    for r_ in range(3):
        for c_ in range(3):
            slab('c', 0.38, 0.3, 0.07, 0.08, g if r_ == 0 or c_ == 0 else w, bevel=0.025, loc=((c_ - 1) * 0.45, -0.14, (1 - r_) * 0.38), segs=4)
    icon('f-sheet', span=2.25)


def i_zip():
    reset()
    slab('b', 1.7, 1.42, 0.9, 0.24, mat('b', '#ffb21e', rough=0.2, coat=1, holo=0.5), bevel=0.14, loc=(0, 0, -0.14))
    slab('lid', 1.82, 0.5, 1.02, 0.2, mat('l', '#ffcf5c', rough=0.18, coat=1, holo=0.5), bevel=0.13, loc=(0, 0, 0.56))
    st = mat('st', '#ffffff', rough=0.2, coat=1)
    slab('st', 0.3, 1.24, 0.06, 0.07, st, bevel=0.02, loc=(0, -0.47, -0.16))
    slab('st2', 0.34, 0.5, 0.06, 0.09, st, bevel=0.02, loc=(0, -0.53, 0.54))
    icon('f-zip', span=2.55, yaw=-30, pitch=16)


def i_app():
    reset()
    bpy.ops.mesh.primitive_cube_add(size=1.34)
    o = bpy.context.object
    b = o.modifiers.new('b', 'BEVEL')
    b.width, b.segments = 0.2, 12
    o.data.materials.append(mat('b', '#7b4dff', rough=0.14, coat=1, holo=0.85))
    bpy.ops.object.shade_smooth()
    slab('w', 0.86, 0.86, 0.08, 0.2, mat('w', '#ffffff', rough=0.2, coat=1), bevel=0.03, loc=(0, -0.68, 0))
    a = mat('a', '#7b4dff', rough=0.2, coat=1)
    slab('a1', 0.13, 0.42, 0.06, 0.0649, a, bevel=0.02, loc=(0, -0.74, 0.07))
    poly('a2', rounded([(-0.25, 0.02), (0.25, 0.02), (0, -0.29)], 0.06), 0.06, a, 0.02, (0, -0.74, 0))
    icon('f-app', span=2.5, yaw=-34, pitch=20)


def i_link():
    reset()
    def ring(x, z, c):
        cu = bpy.data.curves.new('r', 'CURVE')
        cu.dimensions = '3D'
        cu.bevel_depth, cu.bevel_resolution = 0.15, 12
        sp = cu.splines.new('POLY')
        pts = []
        for i in range(97):
            a = math.radians(i * 360 / 96)
            pts.append((0.3 * math.cos(a), 0.3 * math.sin(a) + (0.3 if math.sin(a) >= 0 else -0.3)))
        sp.points.add(len(pts) - 1)
        for p, (px, py) in zip(sp.points, pts):
            p.co = (px, py, 0, 1)
        sp.use_cyclic_u = True
        o = bpy.data.objects.new('r', cu)
        bpy.context.collection.objects.link(o)
        o.location = (x, 0, z)
        cu.materials.append(mat('r', c, metal=0.2, rough=0.12, coat=1, holo=0.8))
        return o
    a = ring(-0.3, -0.3, '#0a6bff')
    a.rotation_euler = (math.radians(90), math.radians(45), 0)
    b_ = ring(0.3, 0.3, '#22c3ff')
    b_.rotation_euler = (math.radians(90 + 32), math.radians(45), math.radians(18))
    icon('f-link', span=2.5)


def i_text():
    reset()
    m = mat('b', '#1f8bff', rough=0.16, coat=1, holo=0.65)
    slab('b', 1.9, 1.36, 0.34, 0.46, m, bevel=0.14, loc=(0, 0, 0.14))
    poly('t', rounded([(-0.66, -0.98), (0.1, -0.34), (-0.62, -0.2)], 0.1), 0.3, m, 0.1, (0, 0, 0))
    w = mat('w', '#ffffff', rough=0.2, coat=1)
    for i, wd in enumerate((1.1, 1.1, 0.66)):
        slab('l', wd, 0.14, 0.07, 0.0699, w, bevel=0.025, loc=(-0.55 + wd / 2, -0.19, 0.44 - i * 0.29))
    icon('f-text', center=(0, 0, 0.0))


def i_file():
    reset()
    page('#7f9ccb')
    icon('f-file')


def i_alert():
    reset()
    poly('t', rounded([(-1.06, -0.82), (1.06, -0.82), (0, 1.0)], 0.42), 0.36, mat('t', '#ff5a3c', rough=0.16, coat=1, holo=0.6), 0.14, (0, 0, 0))
    w = mat('w', '#ffffff', rough=0.2, coat=1)
    slab('e', 0.19, 0.62, 0.1, 0.0949, w, bevel=0.04, loc=(0, -0.21, 0.02))
    cyl(0.115, 0.1, w, (0, -0.21, -0.5), bevel=0.04)
    icon('f-alert', span=2.5, center=(0, 0, 0.02))


def gem(name):
    reset()
    bpy.ops.mesh.primitive_cone_add(vertices=8, radius1=0.02, radius2=1.0, depth=1.1, location=(0, 0, -0.42))
    lo = bpy.context.object
    bpy.ops.mesh.primitive_cone_add(vertices=8, radius1=1.0, radius2=0.6, depth=0.36, location=(0, 0, 0.31))
    up = bpy.context.object
    m = mat('g', '#37b6ff', metal=0.35, rough=0.06, coat=1, holo=1.0)
    for o in (lo, up):
        o.data.materials.append(m)
        b = o.modifiers.new('b', 'BEVEL')
        b.width, b.segments = 0.018, 3
    icon(name, span=2.5, yaw=-10, pitch=24, center=(0, 0, -0.14))


ALL = {
    'ios': lambda: phone('ios', '#8fb4ea', ('#8defff', '#1c86ff', '#1029b8'), True),
    'android': lambda: phone('android', '#8fd9bd', ('#d8ff9a', '#1fc48a', '#04645f'), False),
    'tablet': lambda: tablet('tablet'),
    'mac': lambda: monitor('mac'),
    'windows': lambda: laptop('windows', ('#8ff3ff', '#1596ff', '#0b3fc4')),
    'linux': lambda: laptop('linux', ('#ffe08a', '#ff8a3c', '#a52a5e'), '#8a7a72'),
    'clock': lambda: clock('clock'),
    'clipboard': lambda: clipboard('clipboard'),
    'dials': lambda: dials('dials'),
    'mark': lambda: mark('mark'),
    'gem': lambda: gem('gem'),
    'f-photo': i_photo,
    'f-video': i_video,
    'f-audio': i_audio,
    'f-doc': i_doc,
    'f-pdf': i_pdf,
    'f-sheet': i_sheet,
    'f-zip': i_zip,
    'f-app': i_app,
    'f-link': i_link,
    'f-text': i_text,
    'f-file': i_file,
    'f-alert': i_alert,
}
for k, f in ALL.items():
    if not only or k in only:
        f()
