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

  // 3. Patch preprocess-audio-track.js for FFmpeg 9.0 syntax (-filter:a instead of deprecated -filter_script:a)
  const audioTrackPath = path.join(__dirname, '..', 'node_modules', '@remotion', 'renderer', 'dist', 'preprocess-audio-track.js');
  if (fs.existsSync(audioTrackPath)) {
    let audioCode = fs.readFileSync(audioTrackPath, 'utf8');
    if (audioCode.includes("file ? ['-filter_script:a', file] : null")) {
      console.log('[setup_renderer] Applying FFmpeg 9.0 filter:a patch to preprocess-audio-track.js...');
      audioCode = audioCode.replace("file ? ['-filter_script:a', file] : null", "filter ? ['-filter:a', filter.filter] : null");
      fs.writeFileSync(audioTrackPath, audioCode, 'utf8');
      console.log('[setup_renderer] preprocess-audio-track.js patch successfully applied.');
    } else {
      console.log('[setup_renderer] preprocess-audio-track.js is already patched.');
    }
  }

  // 4. Patch create-ffmpeg-complex-filter.js for FFmpeg 9.0 (-filter_complex instead of deprecated -filter_complex_script)
  const complexFilterPath = path.join(__dirname, '..', 'node_modules', '@remotion', 'renderer', 'dist', 'create-ffmpeg-complex-filter.js');
  if (fs.existsSync(complexFilterPath)) {
    let filterCode = fs.readFileSync(complexFilterPath, 'utf8');
    if (filterCode.includes("['-filter_complex_script', file]")) {
      console.log('[setup_renderer] Applying FFmpeg 9.0 filter_complex patch to create-ffmpeg-complex-filter.js...');
      filterCode = filterCode.replace("['-filter_complex_script', file]", "['-filter_complex', complexFilter]");
      fs.writeFileSync(complexFilterPath, filterCode, 'utf8');
      console.log('[setup_renderer] create-ffmpeg-complex-filter.js patch successfully applied.');
    } else {
      console.log('[setup_renderer] create-ffmpeg-complex-filter.js is already patched.');
    }
  }

  // 5. Patch audio-codec.js to use standard 'aac' encoder instead of non-redistributable 'libfdk_aac'
  const audioCodecPath = path.join(__dirname, '..', 'node_modules', '@remotion', 'renderer', 'dist', 'options', 'audio-codec.js');
  if (fs.existsSync(audioCodecPath)) {
    let codecCode = fs.readFileSync(audioCodecPath, 'utf8');
    if (codecCode.includes("return 'libfdk_aac';")) {
      console.log('[setup_renderer] Applying native aac encoder patch to audio-codec.js...');
      codecCode = codecCode.replace("return 'libfdk_aac';", "return 'aac';");
      fs.writeFileSync(audioCodecPath, codecCode, 'utf8');
      console.log('[setup_renderer] audio-codec.js patch successfully applied.');
    } else {
      console.log('[setup_renderer] audio-codec.js is already patched.');
    }
  }

  console.log('[setup_renderer] Setup complete.');
}

if (require.main === module) {
  setupRenderer();
}
