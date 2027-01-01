# Sons de Flitdrop, synthétisés ici (aucun échantillon emprunté).
#   python tools/art/sounds.py <dossier de sortie>      (numpy)
# Une seule palette : lames de verre accordées en ré majeur pentatonique, un
# souffle d'air pour ce qui se déplace, une petite salle commune. Volume bas,
# attaques douces, rien au-dessus de 7 kHz qui fatigue.
import sys, wave
import numpy as np

SR = 44100
rng = np.random.default_rng(7)
t_ = lambda d: np.arange(int(SR * d)) / SR
N = {n: 440 * 2 ** (k / 12) for n, k in dict(D4=-7, A4=0, B4=2, D5=5, E5=7, Fs5=9, A5=12, B5=14, D6=17, E6=19, Fs6=21, A6=24, D7=29).items()}


def glass(f, d=1.1, v=1.0, bright=1.0):
    """Lame de verre : partiels inharmoniques, les aigus s'éteignent d'abord."""
    t = t_(d)
    y = np.zeros_like(t)
    for ratio, amp, dec in ((1, 1, 3.6), (2.0, 0.28, 5.5), (2.76, 0.22 * bright, 9), (5.4, 0.09 * bright, 17), (8.93, 0.03 * bright, 30)):
        if f * ratio < 9000:
            y += amp * np.sin(2 * np.pi * f * ratio * t + 0.6 * np.exp(-t * 40) * np.sin(2 * np.pi * f * 2 * t)) * np.exp(-t * dec)
    return v * y * np.minimum(1, t / 0.004)


def band(x, f0, q):
    """Filtre passe-bande à fréquence variable (état variable)."""
    lo = bd = 0.0
    out = np.empty_like(x)
    g = 2 * np.sin(np.pi * np.minimum(f0, SR / 7) / SR)
    for i in range(len(x)):
        hi = x[i] - lo - bd / q
        bd += g[i] * hi
        lo += g[i] * bd
        out[i] = bd
    return out


def air(d, f0, f1, v=1.0, q=1.6, peak=0.45):
    t = t_(d)
    p = t / d
    env = np.where(p < peak, (p / peak) ** 1.8, ((1 - p) / (1 - peak)) ** 2.2)
    return v * band(rng.standard_normal(len(t)), f0 * (f1 / f0) ** p, q) * env * 0.5


def tone(f0, f1, d, v=1.0):
    t = t_(d)
    f = f1 + (f0 - f1) * np.exp(-t * 26)
    return v * np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t * (5 / d)) * np.minimum(1, t / 0.003)


def mix(d, *parts):
    """parts : (signal, début en s, position -1..1)."""
    L = np.zeros((int(SR * d), 2))
    for y, at, pan in parts:
        i = int(at * SR)
        y = y[: max(0, len(L) - i)]
        a = (pan + 1) * np.pi / 4
        L[i : i + len(y), 0] += y * np.cos(a)
        L[i : i + len(y), 1] += y * np.sin(a)
    return L


def room(x, wet=0.2, size=1.0):
    """Petite salle claire : bruit décroissant convolué, un canal chacun."""
    n = int(SR * 0.9 * size)
    t = np.arange(n) / SR
    out = np.empty_like(x)
    for c in (0, 1):
        ir = rng.standard_normal(n) * np.exp(-t * 7.5 / size)
        ir = np.convolve(ir, np.ones(5) / 5, 'same')
        ir[: int(0.012 * SR)] = 0
        ir /= np.sqrt(np.sum(ir ** 2))
        m = len(x) + n
        out[:, c] = np.fft.irfft(np.fft.rfft(x[:, c], m) * np.fft.rfft(ir, m), m)[: len(x)]
    return x * (1 - wet * 0.4) + out * wet


def save(name, x, peak_db):
    x = x - x.mean(0)
    f = int(SR * 0.06)
    x[-f:] *= np.linspace(1, 0, f)[:, None] ** 2
    x *= 10 ** (peak_db / 20) / np.abs(x).max()
    with wave.open(f'{sys.argv[1]}/{name}.wav', 'wb') as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes((x * 32767).astype('<i2').tobytes())
    spec = np.abs(np.fft.rfft(x.mean(1))) ** 2
    fr = np.fft.rfftfreq(len(x), 1 / SR)
    print(f'{name:9s} {len(x)/SR:.2f} s  crête {peak_db} dB  efficace {20*np.log10(np.sqrt((x**2).mean())):.1f} dB  centre {np.sum(fr*spec)/spec.sum():.0f} Hz  >7 kHz {100*spec[fr>7000].sum()/spec.sum():.2f} %')


g = glass
# envoi : l'air file vers le haut, deux lames montent derrière
save('send', room(mix(1.25, (air(0.42, 420, 3600, 0.9), 0, -0.25), (tone(190, 420, 0.3, 0.16), 0.02, 0), (g(N['A5'], 0.9, 0.34), 0.17, 0.05), (g(N['D6'], 1.0, 0.42), 0.27, 0.25)), 0.22), -9)
# arrivée : l'air retombe, l'objet se pose, l'accord s'ouvre
save('receive', room(mix(1.7, (air(0.3, 2600, 500, 0.5, peak=0.3), 0, 0.3), (tone(260, 110, 0.28, 0.55), 0.17, 0), (g(N['D5'], 1.3, 0.5), 0.18, -0.15), (g(N['A5'], 1.3, 0.42), 0.27, 0.1), (g(N['Fs6'], 1.2, 0.26), 0.36, 0.25)), 0.26, 1.2), -8)
# appareil relié : trois lames et un halo
save('linked', room(mix(2.1, (air(0.7, 700, 2600, 0.28), 0, 0), (g(N['D5'], 1.5, 0.5), 0.02, -0.3), (g(N['Fs5'], 1.5, 0.44), 0.14, -0.05), (g(N['A5'], 1.5, 0.44), 0.26, 0.15), (g(N['D6'], 1.7, 0.5), 0.4, 0.3), (g(N['A6'], 1.2, 0.1), 0.5, 0.4)), 0.3, 1.4), -8)
# copié : une seule lame, courte
save('copy', room(mix(0.5, (g(N['B5'], 0.4, 0.5, 0.6), 0, 0), (tone(900, 500, 0.05, 0.3), 0, 0)), 0.14, 0.6), -13)
# sélection : un toucher, presque rien
save('tick', room(mix(0.16, (tone(1500, 760, 0.05, 0.7), 0, 0), (g(N['D6'], 0.14, 0.14, 0.3), 0, 0)), 0.06, 0.4), -18)
# glisser au-dessus d'un appareil : il « prend »
save('hover', room(mix(0.3, (tone(300, 520, 0.12, 0.5), 0, 0), (g(N['E6'], 0.25, 0.16, 0.4), 0.02, 0)), 0.1, 0.5), -17)
# échec : deux lames graves qui descendent, sans alarme
save('fail', room(mix(1.0, (g(N['B4'], 0.7, 0.5, 0.25), 0, -0.1), (g(N['D4'] * 2 ** (-1 / 12), 0.85, 0.6, 0.2), 0.16, 0.1)), 0.2, 0.9), -10)
