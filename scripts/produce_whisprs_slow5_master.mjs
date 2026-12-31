// produce_whisprs_slow5_master.mjs - Whisprs 3.0 Master Engine
// Visuals: Subtle up-and-down float motion + vintage black film-dust dots overlay + clean 1-to-1 phrase cuts (no vignette, no FFmpeg noise)
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execSync, execFileSync } from 'child_process';
import { generateScenesWithFlow } from './generate_flow_scenes.mjs';
import { generateScenesWithCloudflare } from './cloudflare_image_client.mjs';
import { getShuffledBgm, getBgmById } from './bgm_manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const OUTPUT_DIR = path.join(ROOT_DIR, 'output');
const SCRATCH_DIR = path.join(ROOT_DIR, 'scratch');
const AUDIO_DIR = path.join(ROOT_DIR, 'audio');
const OVERLAYS_DIR = path.join(ROOT_DIR, 'assets', 'overlays');
const FILM_DUST_OVERLAY = path.join(OVERLAYS_DIR, 'film_dust_overlay.mov');
const REGISTRY_PATH = path.join(ROOT_DIR, 'config', 'whisprs_used_registry.json');

const PACED_VOICE_FILE = path.join(AUDIO_DIR, 'whisprs_cloned_slow5_paced.wav');
const ASS_FILE = path.join(SCRATCH_DIR, 'whisprs_cloned_slow5.ass');
const META_JSON = path.join(SCRATCH_DIR, 'whisprs_cloned_slow5_meta.json');

function toSentenceCase(text) {
  const s = (text || '').trim();
  if (!s) return s;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function buildHookFirstTitle(rawTitle, hookText) {
  const cleanedHook = toSentenceCase((hookText || '').replace(/\.+$/, '').trim());
  const cleanedTitle = toSentenceCase((rawTitle || '').replace(/\s*\|\s*Whisprs.*$/i, '').trim());
  // Preserve explicit curiosity-gap titles; only fall back to hook when no title was provided
  const chosen = cleanedTitle || cleanedHook || 'Sometimes silence says more';
  return chosen.length > 90 ? `${chosen.slice(0, 87).trim()}...` : chosen;
}

export async function produceWhisprsSlow5Master(params = {}) {
  const timestamp = Date.now();
  const jobId = params.job_id || `whisprs_clean_${timestamp}`;

  const pacedVoiceFile = params.voice_file || PACED_VOICE_FILE;
  const assSourceFile = params.ass_file || ASS_FILE;
  const metaSourceFile = params.meta_file || META_JSON;

  if (!fs.existsSync(pacedVoiceFile) || !fs.existsSync(assSourceFile)) {
    throw new Error(`Audio or ASS subtitle file missing: ${pacedVoiceFile} / ${assSourceFile}`);
  }

  const meta = JSON.parse(fs.readFileSync(metaSourceFile, 'utf-8'));
  const totalDuration = Number(meta.total_duration);
  const targetSceneCount = Math.max(
    4,
    (params.prompts && params.prompts.length) ||
      (meta.shot_cuts && meta.shot_cuts.length) ||
      (meta.events && meta.events.length) ||
      7
  );

  const hasFilmDust = fs.existsSync(FILM_DUST_OVERLAY);

  console.log(`\n======================================================`);
  console.log(`[Whisprs 3.0 Master] PRODUCTION RUN`);
  console.log(`Job ID: ${jobId}`);
  console.log(`Duration: ${totalDuration.toFixed(2)}s | Shots: ${targetSceneCount} (1-to-1 phrase cuts)`);
  console.log(`Motion: Subtle up-and-down float | Film Dust Dots: ${hasFilmDust ? 'ON' : 'OFF'} | Vignette: OFF`);
  console.log(`======================================================\n`);

  if (totalDuration < 18.0 || totalDuration > 32.0) {
    throw new Error(`Duration ${totalDuration}s is outside strict 18.0s - 32.0s limit!`);
  }

  // Generate or load N fresh scenes (Cloudflare Workers AI or Google Flow, 1 per phrase)
  const visualBackend = (params.visual_backend || process.env.WHISPRS_IMAGE_BACKEND || 'flow').trim().toLowerCase();
  let sceneFiles = params.scene_files;
  if (!sceneFiles || sceneFiles.length < targetSceneCount) {
    if (visualBackend === 'cloudflare') {
      console.log(`[Whisprs 3.0] Generating ${targetSceneCount} fresh Cloudflare Workers AI scenes (@cf/black-forest-labs/flux-1-schnell)...`);
      const cfGen = await generateScenesWithCloudflare({
        jobId,
        prompts: (params.prompts || []).slice(0, targetSceneCount),
        style: params.style || '',
        jobDir: path.join(ROOT_DIR, 'jobs', jobId)
      });
      if (cfGen && cfGen.files && cfGen.files.length >= targetSceneCount) {
        sceneFiles = cfGen.files.slice(0, targetSceneCount);
      } else {
        throw new Error(`Cloudflare generation produced fewer than ${targetSceneCount} scenes.`);
      }
    } else if (params.generate_flow !== false) {
      console.log(`[Whisprs 3.0] Generating ${targetSceneCount} fresh Google Flow scenes autonomously...`);
      const flowGen = await generateScenesWithFlow({
        project: `WhisprsFlow_${jobId}`,
        prompt_ids: params.prompt_ids,
        prompts: params.prompts,
        style: params.style,
        count: targetSceneCount
      });
      if (flowGen && flowGen.files && flowGen.files.length >= targetSceneCount) {
        sceneFiles = flowGen.files.slice(0, targetSceneCount);
      } else {
        throw new Error(`Google Flow generation produced fewer than ${targetSceneCount} scenes.`);
      }
    }
  }

  if (!sceneFiles || sceneFiles.length < targetSceneCount) {
    throw new Error(`Insufficient scene files (requires ${targetSceneCount}, got ${sceneFiles ? sceneFiles.length : 0}).`);
  }
  for (const f of sceneFiles) {
    if (!fs.existsSync(f)) throw new Error(`Scene file does not exist: ${f}`);
  }

  // Compute exact 1-to-1 phrase-synced shot durations summing cleanly to totalDuration
  let shotDurs = [];
  if (Array.isArray(meta.shot_cuts) && meta.shot_cuts.length === sceneFiles.length) {
    shotDurs = meta.shot_cuts.map(c => Math.max(0.5, Number(c.duration)));
    const sumBeforeLast = shotDurs.slice(0, -1).reduce((a, b) => a + b, 0);
    shotDurs[shotDurs.length - 1] = Math.max(0.5, Number((totalDuration - sumBeforeLast).toFixed(3)));
  } else {
    const evenDur = Number((totalDuration / sceneFiles.length).toFixed(3));
    shotDurs = sceneFiles.map((_, idx) =>
      idx === sceneFiles.length - 1
        ? Number((totalDuration - evenDur * (sceneFiles.length - 1)).toFixed(3))
        : evenDur
    );
  }

  console.log(`[Whisprs 3.0] Shot cuts: ${shotDurs.map((d, i) => `#${i + 1}:${d.toFixed(2)}s`).join(' | ')}`);

  const assPath = path.join(OUTPUT_DIR, `${jobId}_subtitles.ass`);
  fs.copyFileSync(assSourceFile, assPath);

  const selectedBgm = params.bgm_id
    ? getBgmById(params.bgm_id)
    : getShuffledBgm(params.avoid_bgm_id);
  const bgmVolume = (Number(selectedBgm.volume || 0.27) * 1.15).toFixed(3);
  console.log(`[Whisprs 3.0] BGM: "${selectedBgm.title}" (${selectedBgm.id}) | Mix Vol: ${bgmVolume} | Cue: ${selectedBgm.start_offset_sec}s`);

  const inputArgs = [];
  sceneFiles.forEach((file, idx) => {
    inputArgs.push('-loop', '1', '-t', shotDurs[idx].toFixed(3), '-i', file);
  });
  inputArgs.push('-i', pacedVoiceFile);
  inputArgs.push('-ss', selectedBgm.start_offset_sec.toFixed(2), '-stream_loop', '-1', '-i', selectedBgm.filePath);
  if (hasFilmDust) {
    inputArgs.push('-stream_loop', '-1', '-i', FILM_DUST_OVERLAY);
  }

  // Gentle up-and-down float motion via slightly oversized crop (1124x2000 -> 1080x1920), no zoompan distortion, no vignette
  let filterStr = '';
  sceneFiles.forEach((_, idx) => {
    const phase = (idx * 1.35).toFixed(2);
    filterStr += `[${idx}:v]scale=1124:2000:force_original_aspect_ratio=increase:flags=lanczos,crop=1124:2000,setsar=1,fps=30,setpts=PTS-STARTPTS,crop=1080:1920:'22+5*sin(2*PI*t/5.2+${phase})':'40+18*sin(2*PI*t/3.6+${phase})'[v${idx}];`;
  });

  const concatInputs = sceneFiles.map((_, i) => `[v${i}]`).join('');
  const safeAssPath = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');

  filterStr += `${concatInputs}concat=n=${sceneFiles.length}:v=1:a=0[vcat];`;
  if (hasFilmDust) {
    const dustIdx = sceneFiles.length + 2;
    filterStr += `[vcat][${dustIdx}:v]overlay=0:0:shortest=1[vdust];`;
    filterStr += `[vdust]ass='${safeAssPath}',format=yuv420p[vout];`;
  } else {
    filterStr += `[vcat]ass='${safeAssPath}',format=yuv420p[vout];`;
  }

  const voiceIdx = sceneFiles.length;
  const musicIdx = sceneFiles.length + 1;
  const fadeOutDur = 1.8;
  const fadeOutStart = Math.max(0.5, totalDuration - fadeOutDur).toFixed(2);

  filterStr += `[${voiceIdx}:a]aformat=sample_rates=44100:channel_layouts=stereo,volume=1.18,apad=pad_dur=3.0[vpad];`;
  filterStr += `[${musicIdx}:a]aformat=sample_rates=44100:channel_layouts=stereo,volume=${bgmVolume},afade=t=in:st=0:d=0.6,afade=t=out:st=${fadeOutStart}:d=${fadeOutDur}[bgm];`;
  filterStr += `[vpad][bgm]amix=inputs=2:duration=first:dropout_transition=2,loudnorm=I=-16.8:TP=-1.0:LRA=11[aout]`;

  const finalMp4Path = path.join(OUTPUT_DIR, `${jobId}.mp4`);
  const thumbPath = path.join(OUTPUT_DIR, `${jobId}_thumb.jpg`);

  const ffmpegArgs = [
    '-y',
    ...inputArgs,
    '-filter_complex', filterStr,
    '-map', '[vout]',
    '-map', '[aout]',
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '18',
    '-pix_fmt', 'yuv420p',
    '-color_range', 'tv',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-c:a', 'aac',
    '-ar', '48000',
    '-b:a', '192k',
    '-movflags', '+faststart',
    '-t', totalDuration.toFixed(3),
    finalMp4Path
  ];

  console.log('[Whisprs Render] Executing FFmpeg render (gentle float + black film dust + -16.8 LUFS)...');
  execFileSync('ffmpeg', ffmpegArgs, { stdio: 'inherit' });

  const thumbTs = Math.min(2.0, Math.max(0.2, totalDuration * 0.1)).toFixed(2);
  execSync(`ffmpeg -y -ss ${thumbTs} -i "${finalMp4Path}" -vframes 1 -q:v 2 "${thumbPath}"`, { stdio: 'ignore' });
  console.log(`[Whisprs Render] COMPLETE! Saved to: ${finalMp4Path}`);

  // Register in Single-Use Registry
  let registry = { used_speeches: [], used_images: [], jobs: [] };
  if (fs.existsSync(REGISTRY_PATH)) {
    try {
      registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf-8'));
    } catch {}
  }

  const lines = (meta.events || []).map(e => toSentenceCase(e.text));
  const scriptFull = lines.join(' / ');
  registry.used_speeches.push({ job_id: jobId, script: scriptFull, timestamp: new Date().toISOString() });
  sceneFiles.forEach((f, idx) => registry.used_images.push({
    job_id: jobId,
    file: f,
    prompt: params.prompts ? params.prompts[idx] : undefined,
    timestamp: new Date().toISOString()
  }));
  registry.jobs.push({
    job_id: jobId,
    duration: totalDuration,
    shots: sceneFiles.length,
    created_at: new Date().toISOString(),
    video_path: finalMp4Path,
    thumbnail_path: thumbPath
  });

  fs.mkdirSync(path.dirname(REGISTRY_PATH), { recursive: true });
  fs.writeFileSync(REGISTRY_PATH, JSON.stringify(registry, null, 2), 'utf-8');

  if (!params.keep_intermediate) {
    try {
      for (const sf of sceneFiles) {
        if (fs.existsSync(sf)) {
          try { fs.unlinkSync(sf); } catch (_) {}
        }
      }
    } catch {}
  }

  const hookText = params.hook || (meta.speech && meta.speech.hook) || lines[0] || '';
  const cleanTitle = buildHookFirstTitle(params.title || (meta.speech && meta.speech.title), hookText);
  const hashtagLine = Array.isArray(params.hashtags)
    ? params.hashtags.join(' ')
    : (typeof params.hashtags === 'string' && params.hashtags.trim()
      ? params.hashtags.trim()
      : '#quotes #poetry #deepthoughts');
  const cleanCaption = `${lines.join('\n')}\n\n${hashtagLine}`;

  return {
    job_id: jobId,
    video_id: jobId,
    title: cleanTitle,
    caption: cleanCaption,
    hook: toSentenceCase(hookText),
    script: scriptFull,
    duration: totalDuration,
    shots: sceneFiles.length,
    shot_durations: shotDurs,
    bgm_id: selectedBgm.id,
    bgm_title: selectedBgm.title,
    video_path: finalMp4Path,
    thumbnail_path: thumbPath,
    stream_url: `http://localhost:5055/stream/${path.basename(finalMp4Path)}`,
    thumb_url: `http://localhost:5055/stream/${path.basename(thumbPath)}`
  };
}

if (process.argv[1] && process.argv[1].endsWith('produce_whisprs_slow5_master.mjs')) {
  produceWhisprsSlow5Master().then(res => {
    console.log('\nResult:', JSON.stringify(res, null, 2));
  }).catch(err => {
    console.error('Render failed:', err);
    process.exit(1);
  });
}
