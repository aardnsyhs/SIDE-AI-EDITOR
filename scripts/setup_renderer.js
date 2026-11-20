/**
 * SIDE AI VIDEO EDITOR — Automated Renderer Setup & Patching Script
 * Ensures Windows compatibility by linking static Gyan FFmpeg and patching Remotion finalizer.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

function setupRenderer() {
  console.log('[setup_renderer] Configuring Remotion rendering environment for Windows...');

  // 1. Locate system ffmpeg
  let ffmpegPath = null;
  let ffprobePath = null;

  try {
    const rawFfmpeg = execSync('where ffmpeg', { encoding: 'utf8' }).trim().split('\n')[0].trim();
    // Check if it's a winget package or alias
    if (rawFfmpeg) {
      ffmpegPath = rawFfmpeg;
    }
  } catch (e) {
    // Check known winget package directory
    const userProfile = process.env.USERPROFILE || 'C:\\Users\\Ardiansyah';
    const wingetDir = path.join(userProfile, 'AppData\\Local\\Microsoft\\WinGet\\Packages');
    if (fs.existsSync(wingetDir)) {
      const gyanDirs = fs.readdirSync(wingetDir).filter(d => d.includes('Gyan.FFmpeg'));
      if (gyanDirs.length > 0) {
        const candidate = path.join(wingetDir, gyanDirs[0], 'ffmpeg-9.0.2-full_build\\bin\\ffmpeg.exe');
        if (fs.existsSync(candidate)) {
          ffmpegPath = candidate;
        }
      }
    }
  }

  // If winget alias (0 bytes), resolve target from packages directory
  if (ffmpegPath && fs.existsSync(ffmpegPath) && fs.statSync(ffmpegPath).size === 0) {
    const userProfile = process.env.USERPROFILE || 'C:\\Users\\Ardiansyah';
    const candidate = path.join(userProfile, 'AppData\\Local\\Microsoft\\WinGet\\Packages\\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\\ffmpeg-9.0.2-full_build\\bin\\ffmpeg.exe');
    if (fs.existsSync(candidate)) {
      ffmpegPath = candidate;
    }
  }

  const compositorDir = path.join(__dirname, '..', 'node_modules', '@remotion', 'compositor-win32-x64-msvc');
  if (ffmpegPath && fs.existsSync(compositorDir)) {
    const targetFfmpeg = path.join(compositorDir, 'ffmpeg.exe');
    const targetFfprobe = path.join(compositorDir, 'ffprobe.exe');
    const sourceFfprobe = ffmpegPath.replace('ffmpeg.exe', 'ffprobe.exe');

    console.log(`[setup_renderer] Syncing static FFmpeg from ${ffmpegPath} to compositor...`);
    fs.copyFileSync(ffmpegPath, targetFfmpeg);
    if (fs.existsSync(sourceFfprobe)) {
      fs.copyFileSync(sourceFfprobe, targetFfprobe);
    }
    console.log('[setup_renderer] Compositor binaries updated.');
  }

  // 2. Patch finalize-fast-start.js for Windows copyFile retry
  const fastStartPath = path.join(__dirname, '..', 'node_modules', '@remotion', 'renderer', 'dist', 'finalize-fast-start.js');
  if (fs.existsSync(fastStartPath)) {
    let code = fs.readFileSync(fastStartPath, 'utf8');
    if (code.includes('promises.link(fastStartFile, output)')) {
      console.log('[setup_renderer] Applying Windows copyFile retry patch to finalize-fast-start.js...');
      const targetStr = `    if (force) {
        await node_fs_1.promises.rename(fastStartFile, output);
        return;
    }
    try {
        await node_fs_1.promises.link(fastStartFile, output);
    }
    finally {
        await node_fs_1.promises.rm(fastStartFile, { force: true });
    }`;

      const replacementStr = `    for (let retry = 0; retry < 10; retry++) {
        try {
            await node_fs_1.promises.copyFile(fastStartFile, output);
            await node_fs_1.promises.rm(fastStartFile, { force: true }).catch(() => undefined);
            return;
        } catch (err) {
            if (retry === 9) throw err;
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
    }`;

      if (code.includes(targetStr)) {
        code = code.replace(targetStr, replacementStr);
        fs.writeFileSync(fastStartPath, code, 'utf8');
        console.log('[setup_renderer] Patch successfully applied.');
      }
    } else {
      console.log('[setup_renderer] finalize-fast-start.js is already patched.');
    }
  }

  console.log('[setup_renderer] Setup complete.');
}

if (require.main === module) {
  setupRenderer();
}
