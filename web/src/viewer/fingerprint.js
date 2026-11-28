// A light device fingerprint. It is only used to spot the same device coming back without its
// cookie (incognito, cleared data), combined with the IP on the server. It is not unique on its own.

function cyrb53(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

function canvasHash() {
  try {
    const c = document.createElement('canvas');
    c.width = 240; c.height = 60;
    const g = c.getContext('2d');
    g.textBaseline = 'top';
    g.font = "16px 'Arial'";
    g.fillStyle = '#f60'; g.fillRect(100, 1, 62, 20);
    g.fillStyle = '#069'; g.fillText('vidtrack ✓ 🎬 0.1', 2, 15);
    g.fillStyle = 'rgba(102, 204, 0, 0.7)'; g.fillText('vidtrack ✓ 🎬 0.1', 4, 17);
    g.beginPath(); g.arc(200, 30, 20, 0, Math.PI * 2); g.stroke();
    return cyrb53(c.toDataURL());
  } catch { return 'na'; }
}

function webglInfo() {
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    if (!gl) return 'na';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return ext ? `${gl.getParameter(ext.UNMASKED_VENDOR_WEBGL)}|${gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)}` : gl.getParameter(gl.RENDERER);
  } catch { return 'na'; }
}

export function fingerprint() {
  const n = navigator;
  const parts = [
    n.userAgent, n.platform, (n.languages || []).join(','), n.hardwareConcurrency, n.deviceMemory, n.maxTouchPoints,
    Intl.DateTimeFormat().resolvedOptions().timeZone, screen.width, screen.height, screen.colorDepth,
    canvasHash(), webglInfo(),
  ];
  return cyrb53(parts.join('||'));
}
