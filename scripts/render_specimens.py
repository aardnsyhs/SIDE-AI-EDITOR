"""
SIDE AI VIDEO EDITOR — Render Isolated Typography Specimens
Uses headless Chrome to render isolated HTML typography specimens to PNG.
Does NOT modify any production files or configs.
"""

import subprocess
from pathlib import Path

BASE_DIR = Path("D:/SIDE-AI-EDITOR")
SPECIMENS_DIR = BASE_DIR / "out/specimens"
SPECIMENS_DIR.mkdir(parents=True, exist_ok=True)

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
    background: #858585;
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
    font-size: 15px;
    font-weight: bold;
    color: #f0f0f0;
    margin-bottom: -22px;
  }
  .baseline {
    -webkit-text-stroke: 3px #000000;
    text-shadow: none;
  }
  .paint-order-6px {
    -webkit-text-stroke: 6px #000000;
    paint-order: stroke fill;
    text-shadow: none;
  }
  .with-shadow-candidate-1 {
    -webkit-text-stroke: 6px #000000;
    paint-order: stroke fill;
    text-shadow: 3px 3px 4px rgba(0, 0, 0, 0.70);
  }
  .with-shadow-candidate-2 {
    -webkit-text-stroke: 6px #000000;
    paint-order: stroke fill;
    text-shadow: 2px 3px 3px rgba(0, 0, 0, 0.75);
  }
</style>
</head>
<body>
  <div class="label">1. Current Tape #024 Baseline (-webkit-text-stroke: 3px, no paint-order, no shadow)</div>
  <div class="baseline">MENGKUDETA NEGARA INI</div>
  
  <div class="label">2. Outer Stroke (paint-order: stroke fill, -webkit-text-stroke: 6px, no shadow)</div>
  <div class="paint-order-6px">MENGKUDETA NEGARA INI</div>

  <div class="label">3. Candidate A (Outer Stroke 6px + Directional Shadow: 3px 3px 4px 70%)</div>
  <div class="with-shadow-candidate-1">MENGKUDETA NEGARA INI</div>

  <div class="label">4. Candidate B (Outer Stroke 6px + Directional Shadow: 2px 3px 3px 75%)</div>
  <div class="with-shadow-candidate-2">MENGKUDETA NEGARA INI</div>
</body>
</html>"""

html_file = SPECIMENS_DIR / "subtitle_specimens.html"
html_file.write_text(html_content, encoding="utf-8")

output_png = SPECIMENS_DIR / "subtitle_specimens.png"

chrome_path = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
cmd = [
    chrome_path,
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--allow-file-access-from-files",
    f"--screenshot={str(output_png)}",
    "--window-size=1150,650",
    html_file.resolve().as_uri()
]

print("Executing Chrome headless...")
subprocess.run(cmd, check=True)
print("Saved specimen screenshot:", output_png)
