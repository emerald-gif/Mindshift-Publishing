/* ── Christmas 2026: a hat on the header logo and gentle snow. Switches itself off after January 1. ── */
(function(){
  if (Date.now() >= new Date(2027, 0, 2).getTime()) return;
  var HAT = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="160" viewBox="0 0 40 32"><path d="M6 24C8 10 18 2 28 5c5 2 7 7 8 12l-6-4c0 4 1 8 2 11z" fill="#dc2626"/><rect x="3" y="21" width="32" height="8" rx="4" fill="#fff" stroke="#94a3b8" stroke-width="1"/><circle cx="35" cy="18" r="4.5" fill="#fff" stroke="#94a3b8" stroke-width="1"/></svg>');
  var hat = new Image(); hat.src = HAT;

  // The hat is painted INTO the logo picture, so no box around the logo can cut it off.
  var base = new Image(); base.src = '/MINDSHIFT.jpg';
  function wear(img){
    if (!hat.complete || !base.complete || !base.naturalWidth) { hat.addEventListener('load', hats); base.addEventListener('load', hats); return; }
    var c = document.createElement('canvas'), x = c.getContext('2d');
    c.width = c.height = 240;
    x.fillStyle = '#fff'; x.fillRect(0, 0, 240, 240);
    x.drawImage(base, 30, 48, 190, 190);
    x.save(); x.translate(82, 62); x.rotate(-0.24); x.drawImage(hat, -68, -54, 136, 109); x.restore();
    try { img.src = c.toDataURL('image/png'); img.dataset.xmas = '1'; } catch (_) {}
  }

  function hats(){
    document.querySelectorAll('img[src*="MINDSHIFT"], img[src*="logo.jpg"]').forEach(function(img){
      if (img.dataset.xmas || !img.closest('header, nav, aside, [class*="brand"], [class*="topbar"], [class*="sidebar"]') || img.closest('.acard, footer')) return;
      wear(img);
    });
  }

  function snow(){
        if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    var c = document.createElement('canvas'), x = c.getContext('2d'), W = innerWidth, H = innerHeight, d = Math.min(devicePixelRatio || 1, 2), start = null;
    c.width = W * d; c.height = H * d; x.scale(d, d);
    c.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:2147483000';
    document.body.appendChild(c);
    var dark = document.documentElement.getAttribute('data-theme') === 'dark';
    // One six-armed snowflake, drawn once and reused.
    var flake = document.createElement('canvas'), k = flake.getContext('2d');
    flake.width = flake.height = 64;
    k.translate(32, 32); k.strokeStyle = dark ? '#fff' : '#6b9cf0'; k.lineWidth = 3.5; k.lineCap = 'round';
    for (var n = 0; n < 6; n++) {
      k.beginPath(); k.moveTo(0, 0); k.lineTo(0, -28);
      k.moveTo(0, -17); k.lineTo(-8, -25); k.moveTo(0, -17); k.lineTo(8, -25);
      k.stroke(); k.rotate(Math.PI / 3);
    }
    var f = Array.from({ length: 24 }, function(){ var z = 9 + Math.random() * 13; return { x: Math.random() * W, y: -Math.random() * H, z: z, v: 25 + z * 3, p: Math.random() * 6, s: Math.random() - .5 }; });
    var last;
    requestAnimationFrame(function step(t){
      if (start === null) start = last = t;
      var age = (t - start) / 1000, dt = Math.min((t - last) / 1000, .05); last = t;
      if (innerWidth !== W || Math.abs(innerHeight - H) > 120) {   // rotated or resized
        W = innerWidth; H = innerHeight; c.width = W * d; c.height = H * d; x.setTransform(d, 0, 0, d, 0, 0);
      }
      x.clearRect(0, 0, W, H);
      var fade = .85;
      f.forEach(function(o){
        o.y += o.v * dt;
        if (o.y > H + 20) { o.y = -20; o.x = Math.random() * W; }
        x.save(); x.globalAlpha = fade * (.35 + o.z / 40);
        x.translate(o.x + Math.sin(age + o.p) * 18, o.y); x.rotate(age * o.s + o.p);
        x.drawImage(flake, -o.z / 2, -o.z / 2, o.z, o.z); x.restore();
      });
      requestAnimationFrame(step);
    });
  }

  function start(){
    hats(); snow();
    var wait; new MutationObserver(function(){ clearTimeout(wait); wait = setTimeout(hats, 250); }).observe(document.body, { childList: true, subtree: true });
    addEventListener('load', hats);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
