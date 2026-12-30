let cached: Record<string, string> | undefined;
export function textures() {
  if (cached) return cached;
  const images: Record<string, string> = {};
  let seed = 3918;
  function rand() {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  }
  // Seamless, slightly wandering fibres on the rails, posts and book cloth.

  const cv = document.createElement('canvas'),
    ctx = cv.getContext('2d');
  if (!ctx) return images;
  const n = 512;
  cv.width = cv.height = n;
  const field = ctx.createImageData(n, n);
  const grain = Array.from({ length: n }, () => rand() - 0.5);
  const fill = (v: number, k: number) => {
    field.data[k] = field.data[k + 1] = field.data[k + 2] = v > 0 ? 238 : 5;
    field.data[k + 3] = Math.abs(v);
  };
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const wave = (2 * Math.PI * x) / n,
        h = (y * 2 * Math.PI) / n;
      const bend = Math.sin(wave + Math.sin(h * 4)) * 1.8 + Math.cos(wave * 3 + h * 8) * 0.58;
      const j = y + bend,
        k = Math.floor(j),
        f = j - k;
      const fibre = grain[k & 511] * (1 - f) + grain[(k + 1) & 511] * f;
      const rings = Math.sin(((y + 4 * bend) * Math.PI) / 16 + 3 * Math.sin(h * 6));
      fill(fibre * 26 + rings * 3.1 + (rand() - 0.5) * 13 - 5, (y * n + x) * 4);
    }
  const save = (name: string) => (images['--' + name] = `url(${cv.toDataURL()})`);
  ctx.putImageData(field, 0, 0);
  save('grainH');
  const copy = document.createElement('canvas');
  copy.width = copy.height = n;
  copy.getContext('2d')?.putImageData(field, 0, 0);
  ctx.clearRect(0, 0, n, n);
  ctx.setTransform(0, 1, -1, 0, n, 0);
  ctx.drawImage(copy, 0, 0);
  save('grainV');
  cv.width = cv.height = 128;
  for (let i = 0; i < 128; i++)
    for (let j = 0; j < 128; j++) fill((rand() - 0.63) * 40 + ((i + j) % 2) * 6, (i * n + j) * 4);
  ctx.putImageData(field, 0, 0);
  save('cloth');
  return (cached = images);
}
