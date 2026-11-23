"""
Compare text-shadow vs filter: drop-shadow
"""
import subprocess
from pathlib import Path

html_content = """<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  @font-face {
    font-family: 'Bungee RG';
    src: url('../../public/fonts/Bungee-Regular.ttf') format('truetype');
  }
  body {
    margin: 0;
    background: #8b8b8b;
    padding: 30px;
    font-family: 'Bungee RG', cursive;
    color: white;
    font-size: 54px;
    display: flex;
    flex-direction: column;
    gap: 30px;
  }
  .label {
    font-family: sans-serif;
    font-size: 14px;
    font-weight: bold;
    color: #fff;
    margin-bottom: -20px;
  }
  .case1-text-shadow-3px {
    -webkit-text-stroke: 5.5px #000;
    paint-order: stroke fill;
    text-shadow: 3px 3px 4px rgba(0,0,0,0.70);
  }
  .case2-text-shadow-5px {
    -webkit-text-stroke: 5.5px #000;
    paint-order: stroke fill;
    text-shadow: 5px 5px 4px rgba(0,0,0,0.70);
  }
  .case3-drop-shadow-3px {
    -webkit-text-stroke: 5.5px #000;
    paint-order: stroke fill;
    filter: drop-shadow(3px 3px 4px rgba(0,0,0,0.70));
  }
  .case4-drop-shadow-4px {
    -webkit-text-stroke: 5.5px #000;
    paint-order: stroke fill;
    filter: drop-shadow(3px 4px 4px rgba(0,0,0,0.75));
  }
</style>
</head>
<body>
  <div class="label">1. text-shadow: 3px 3px 4px 70% (eaten by stroke)</div>
  <div class="case1-text-shadow-3px">MENGKUDETA NEGARA INI</div>

  <div class="label">2. text-shadow: 5px 5px 4px 70% (larger offset)</div>
  <div class="case2-text-shadow-5px">MENGKUDETA NEGARA INI</div>

  <div class="label">3. filter: drop-shadow(3px 3px 4px 70%) (casts from outer stroke edge)</div>
  <div class="case3-drop-shadow-3px">MENGKUDETA NEGARA INI</div>

  <div class="label">4. filter: drop-shadow(3px 4px 4px 75%) (directional 3px R, 4px D)</div>
  <div class="case4-drop-shadow-4px">MENGKUDETA NEGARA INI</div>
</body>
</html>"""

p = Path("out/specimens/test_shadow_mechanics.html")
p.write_text(html_content, encoding="utf-8")

output_png = Path("out/specimens/test_shadow_mechanics.png")
cmd = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--allow-file-access-from-files",
    f"--screenshot={str(output_png.resolve())}",
    "--window-size=1150,650",
    p.resolve().as_uri()
]

subprocess.run(cmd, check=True)
print("Saved out/specimens/test_shadow_mechanics.png")
