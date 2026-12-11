/**
 * The finished pieces of the promo "team" scene (a pelican riding a bicycle): Kalon's illustration, the motion Techne adds to it, and Techne's page.
 * Kept apart from `script.ts` so the scene logic stays readable; the art was checked in a browser (wheels and crank spin, the rider bobs).
 */

/** Kalon's illustration: wheels, crank and rider are separate groups with ids, and `<!-- motion -->` marks where animation goes. */
export const PELICAN_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 320" width="480" height="320">
  <!-- Pelican on a bicycle. Wheels: #wheel-back (150,240) and #wheel-front (330,240), r=58; crank #crank at (240,240). -->
  <g id="wheel-back">
    <circle cx="150" cy="240" r="58" fill="none" stroke="#2E3440" stroke-width="7"/>
    <g stroke="#8F9BB3" stroke-width="2">
      <line x1="150" y1="184" x2="150" y2="296"/><line x1="94" y1="240" x2="206" y2="240"/>
      <line x1="110" y1="200" x2="190" y2="280"/><line x1="110" y1="280" x2="190" y2="200"/>
    </g>
    <circle cx="150" cy="240" r="5" fill="#2E3440"/>
  </g>
  <g id="wheel-front">
    <circle cx="330" cy="240" r="58" fill="none" stroke="#2E3440" stroke-width="7"/>
    <g stroke="#8F9BB3" stroke-width="2">
      <line x1="330" y1="184" x2="330" y2="296"/><line x1="274" y1="240" x2="386" y2="240"/>
      <line x1="290" y1="200" x2="370" y2="280"/><line x1="290" y1="280" x2="370" y2="200"/>
    </g>
    <circle cx="330" cy="240" r="5" fill="#2E3440"/>
  </g>
  <g id="frame" fill="none" stroke="#D9534F" stroke-width="7" stroke-linecap="round" stroke-linejoin="round">
    <path d="M150 240 L240 240 L210 165 Z"/>
    <path d="M240 240 L310 160 L210 165"/>
    <path d="M310 160 L330 240"/>
    <path d="M310 160 L302 132 L326 126" stroke="#2E3440" stroke-width="5"/>
    <path d="M196 158 L226 156" stroke="#2E3440" stroke-width="8"/>
  </g>
  <g id="crank">
    <line x1="222" y1="226" x2="258" y2="254" stroke="#2E3440" stroke-width="5" stroke-linecap="round"/>
    <circle cx="240" cy="240" r="9" fill="#2E3440"/>
  </g>
  <g id="rider">
    <path d="M222 150 L262 200 L256 250" fill="none" stroke="#F0A33A" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M256 250 L272 256 L252 258 Z" fill="#F0A33A"/>
    <ellipse cx="200" cy="122" rx="62" ry="40" fill="#F7F4EE" stroke="#C9C2B4" stroke-width="2"/>
    <path d="M150 112 Q186 92 236 116 Q206 146 160 134 Z" fill="#E4DED2"/>
    <path d="M140 118 L118 104 L130 124 Z" fill="#2E3440"/>
    <path d="M236 108 Q262 92 262 58 Q262 30 284 30" fill="none" stroke="#F7F4EE" stroke-width="20" stroke-linecap="round"/>
        <circle cx="288" cy="34" r="18" fill="#F7F4EE" stroke="#C9C2B4" stroke-width="2"/>
    <path d="M300 27 L392 46 L302 42 Z" fill="#F0A33A"/>
    <path d="M302 42 Q338 80 386 48 L302 42 Z" fill="#E8833A"/>
    <circle cx="292" cy="29" r="3.2" fill="#2E3440"/>
    <path d="M232 112 Q270 118 318 130" fill="none" stroke="#E4DED2" stroke-width="9" stroke-linecap="round"/>
  </g>
  <!-- motion -->
</svg>
`;
/** What Techne puts in place of `<!-- motion -->`. */
export const PELICAN_MOTION = `  <style>
    #wheel-back, #wheel-front, #crank { transform-box: fill-box; transform-origin: center; animation: spin 1.1s linear infinite; }
    #rider { animation: bob .55s ease-in-out infinite alternate; }
    @keyframes spin { to { transform: rotate(360deg); } }
    @keyframes bob { to { transform: translateY(-3px); } }
  </style>`;
/** Techne's page: sky, drifting clouds, hills and a scrolling road under the illustration. */
export const PELICAN_PAGE = `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>Pelican Ride</title>
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; }
  body { background: linear-gradient(#8EC5E8, #DDEFF7 70%); font-family: system-ui, sans-serif; }
  .sun { position: absolute; top: 9%; right: 14%; width: 90px; height: 90px; border-radius: 50%; background: #FFD66B; box-shadow: 0 0 60px #FFE7A3; }
  .cloud { position: absolute; width: 140px; height: 44px; border-radius: 44px; background: #fff; opacity: .9; animation: drift 18s linear infinite; }
  .cloud::after { content: ''; position: absolute; left: 30px; top: -24px; width: 64px; height: 56px; border-radius: 50%; background: #fff; }
  .c1 { top: 16%; } .c2 { top: 30%; animation-duration: 26s; animation-delay: -12s; transform: scale(.7); }
  .hills { position: absolute; bottom: 120px; width: 100%; height: 160px; background: radial-gradient(60% 100% at 25% 100%, #9CCB86 98%, transparent), radial-gradient(50% 90% at 80% 100%, #86BC74 98%, transparent); }
  .road { position: absolute; bottom: 0; width: 100%; height: 130px; background: #5B6170; }
  .road::before { content: ''; position: absolute; top: 60px; left: 0; width: 200%; height: 8px;
    background: repeating-linear-gradient(90deg, #F3E6B5 0 60px, transparent 60px 120px); animation: road .6s linear infinite; }
  .rider { position: absolute; left: 50%; bottom: 74px; width: 480px; transform: translateX(-50%); }
  @keyframes road { to { transform: translateX(-120px); } }
  @keyframes drift { from { transform: translateX(110vw); } to { transform: translateX(-200px); } }
</style>
</head>
<body>
  <div class="sun"></div>
  <div class="cloud c1"></div><div class="cloud c2"></div>
  <div class="hills"></div>
  <div class="road"></div>
  <img class="rider" src="pelican.svg" alt="A pelican riding a bicycle">
</body>
</html>
`;
