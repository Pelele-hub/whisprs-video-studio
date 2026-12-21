// scripts/produce_whisprs_v3_pipeline.mjs
// Unified Whisprs 3.0 Orchestrator:
// 1. Resolves a fresh, deduplicated 7-8 phrase micro-poetry spec (explicit phrases > custom_text > Gemini > unused Vault).
// 2. Generates cloned voice audio + exact Whisper ASS subtitles + shot_cuts via synth_single_whispr_job.py (Qwen3-TTS).
// 3. Builds visual style prompts (visual style.txt + 1-to-1 line metaphors) via dynamic_prompt_engine.mjs.
// 4. Produces the 1080x1920 vertical master via produce_whisprs_slow5_master.mjs (float motion, film dust dots, -16.8 LUFS).
// 5. Records script usage in config/whisprs_used_registry.json.

import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { generateAgentPromptBatch } from './dynamic_prompt_engine.mjs';
import { produceWhisprsSlow5Master } from './produce_whisprs_slow5_master.mjs';
import { WHISPRS_CLOUDFLARE_STYLE } from './cloudflare_image_client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CONFIG_DIR = path.join(ROOT_DIR, 'config');
const SCRATCH_DIR = path.join(ROOT_DIR, 'scratch');
const REGISTRY_FILE = path.join(CONFIG_DIR, 'whisprs_used_registry.json');
const VAULT_FILE = path.join(CONFIG_DIR, 'whisprs_v3_vault.json');
const BGM_FILE = path.join(CONFIG_DIR, 'whisprs_bgm_library.json');

const QWEN_PYTHON = 'C:/Users/majji/qwen3_tts_studio/.venv/Scripts/python.exe';
const SYNTH_SCRIPT = path.join(__dirname, 'synth_single_whispr_job.py');

const LEGACY_LEARNING_TO_BREATHE =
  "you don't have to carry the weight of everything";

function normalizeScript(text = '') {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function loadUsedRegistry() {
  if (!fs.existsSync(REGISTRY_FILE)) {
    return { used_speeches: [] };
  }
  try {
    const data = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf-8'));
    if (Array.isArray(data.used_speeches)) return data;
  } catch (e) {}
  return { used_speeches: [] };
}

function getUsedScriptSet() {
  const reg = loadUsedRegistry();
  const set = new Set();
  for (const entry of reg.used_speeches || []) {
    if (entry?.script) set.add(normalizeScript(entry.script));
    if (entry?.title) set.add(normalizeScript(entry.title));
  }
  return set;
}

function appendUsedRegistry({ job_id, title, script }) {
  const reg = loadUsedRegistry();
  const norm = normalizeScript(script);
  const exists = (reg.used_speeches || []).some(
    (s) => s.job_id === job_id || (norm && normalizeScript(s.script) === norm)
  );
  if (exists) return;
  reg.used_speeches.push({
    job_id,
    title,
    script,
    timestamp: new Date().toISOString()
  });
  fs.writeFileSync(REGISTRY_FILE, JSON.stringify(reg, null, 2), 'utf-8');
}

function pickRandomBgmId() {
  const fallback = ['nostalgic_sorrow', 'pensees_intimes', 'solitary_cello', 'introspection'];
  try {
    if (fs.existsSync(BGM_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(BGM_FILE, 'utf-8'));
      const ids = (parsed.tracks || []).map((t) => t.id).filter(Boolean);
      if (ids.length) return ids[Math.floor(Math.random() * ids.length)];
    }
  } catch (e) {}
  return fallback[Math.floor(Math.random() * fallback.length)];
}

function resolvePauseAfter(rawPause, idx, total) {
  if (idx === total - 1) return 0.0;
  const parsed = Number(rawPause);
  if (Number.isFinite(parsed) && parsed >= 0.05) {
    return Math.min(1.6, parsed);
  }
  if (idx >= total - 3) return 0.72;
  return idx % 2 === 1 ? 1.05 : 0.65;
}

function convertCustomTextToPhrases(customText, customPrompts = []) {
  const rawSegments = String(customText)
    .replace(/\s*\.\.\.\s*/g, '|')
    .replace(/\s+-\s+/g, '|')
    .replace(/\n+/g, '|')
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);

  let lines = rawSegments;
  if (lines.length < 5) {
    lines = String(customText)
      .split(/(?<=[,;:.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (lines.length > 9) {
    lines = lines.slice(0, 9);
  }

  return lines.map((line, idx) => {
    const cleanSub = line.replace(/[.]+$/g, '').trim();
    const isLast = idx === lines.length - 1;
    const isCoupletTurn = idx % 2 === 1;
    const tts = /[,?.!]$/.test(line) ? line : isCoupletTurn && !isLast ? `${cleanSub}...` : `${cleanSub},`;
    return {
      id: idx + 1,
      tts,
      sub: cleanSub,
      pause_after: isLast ? 0.0 : isCoupletTurn ? 1.15 : 0.22,
      prompt: Array.isArray(customPrompts) && customPrompts[idx] ? customPrompts[idx] : ''
    };
  });
}

async function generateSpecWithGemini(topic, usedSet) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  const recentExamples = Array.from(usedSet).slice(-8).join(' | ');
  const topicDirective = topic
    ? `Center the piece delicately around this theme: "${topic}".`
    : 'Rotate away from generic "don\'t worry / relax" comfort clichés. Pick ONE distinct archetype: (1) Chiasmus / Moral Inversion (flipping two truths like people vs things), (2) Thinker / Literary Quote + "That\'s why..." verdict (Dostoevsky, Seneca, Jung, Camus, Kafka), (3) Concrete Nature Metaphor + Antithesis (desert/ocean, fire/ash, winter/roots), (4) 1st-person "I read a quote that said..." + honest personal reaction, or (5) Sharp Psychological Truth / Human Mirror.';

  const systemPrompt = `You write touching, memorable spoken micro-essays and poetic reflections for a vertical short-form channel called Vesper.
Return strictly valid JSON (no markdown fences) matching:
{
  "title": "Hook-first title of 4 to 8 words in sentence case without hashtags or pipe suffixes",
  "hook": "Opening spoken line in lowercase",
  "category": "Short 2-3 word theme label",
  "archetype": "chiasmus | quote_verdict | metaphor_antithesis | found_quote | hard_truth | reflection",
  "hashtags": ["#vesper", "#poetry", "#philosophy", "#quotes", "#deepthoughts"],
  "phrases": [
    { "id": 1, "tts": "...", "sub": "...", "pause_after": 0.75, "prompt": "..." }
  ]
}
Hard rules:
- Between 7 and 9 phrases, total spoken words between 28 and 44 words (target 19-25s total runtime with ~50% voice and ~50% breathing pauses).
- NEVER write repetitive "don't worry / rest / tomorrow will be fine" self-soothing filler. Make every piece hit with a paradox, concrete metaphor, human contradiction, or earned truth.
- Fragment the final punchline into 1-3 word beats (e.g., "and trusting" -> "that they never will") so key words land cleanly.
- "sub" must be clean sentence case with NO trailing period or exclamation mark.
- "tts" matches "sub" plus natural trailing "," or "?" for gentle vocal inflection (avoid trailing "...").
- "pause_after": use 0.55-1.15 between phrases (0.45-0.85 before fragmented punchline words, 0.0 on the final phrase).
- Each phrase "prompt" MUST depict ONE solitary human silhouette or evocative quiet scene in moody nocturnal/editorial graphic-novel palette with NO text or crowds.
- Avoid repeating these recently used lines/titles: ${recentExamples || 'none'}
- ${topicDirective}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 18000);
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ parts: [{ text: systemPrompt }] }],
          generationConfig: {
            temperature: 0.92,
            responseMimeType: 'application/json'
          }
        })
      }
    );
    clearTimeout(timer);
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      console.warn(`[Whisprs 3.0] Gemini API HTTP ${res.status}: ${txt.slice(0, 160)}`);
      return null;
    }
    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
    const parsed = JSON.parse(cleaned);
    if (!parsed || !Array.isArray(parsed.phrases) || parsed.phrases.length < 5) {
      return null;
    }

    const joined = parsed.phrases.map((p) => p.sub || p.tts).join(' ');
    const wordCount = joined.split(/\s+/).filter(Boolean).length;
    if (wordCount < 18 || wordCount > 52) {
      console.warn(`[Whisprs 3.0] Gemini output word count (${wordCount}) outside bounds, falling back to vault.`);
      return null;
    }
    if (usedSet.has(normalizeScript(joined))) {
      console.warn('[Whisprs 3.0] Gemini output matched used registry, falling back to vault.');
      return null;
    }

    return {
      source: 'gemini-2.5-flash',
      title: String(parsed.title || parsed.phrases[0].sub).replace(/\s*\|.*$/, '').trim(),
      hook: String(parsed.hook || parsed.phrases[0].sub).trim(),
      category: parsed.category || 'Solitude & Healing',
      hashtags: Array.isArray(parsed.hashtags) && parsed.hashtags.length ? parsed.hashtags : ['#vesper', '#poetry', '#solitude', '#healing', '#deepthoughts'],
      bgm_id: pickRandomBgmId(),
      phrases: parsed.phrases.map((p, idx, arr) => ({
        id: idx + 1,
        tts: String(p.tts || p.sub || '').trim(),
        sub: String(p.sub || p.tts || '').replace(/[.]+$/, '').trim(),
        pause_after: resolvePauseAfter(p.pause_after, idx, arr.length),
        prompt: String(p.prompt || '').trim()
      }))
    };
  } catch (err) {
    clearTimeout(timer);
    console.warn(`[Whisprs 3.0] Gemini generation skipped (${err.message}); using vault.`);
    return null;
  }
}

function pickUnusedVaultSpec(usedSet) {
  if (!fs.existsSync(VAULT_FILE)) {
    throw new Error(`Whisprs 3.0 vault not found: ${VAULT_FILE}`);
  }
  const vault = JSON.parse(fs.readFileSync(VAULT_FILE, 'utf-8'));
  const specs = Array.isArray(vault.specs) ? vault.specs : [];
  if (!specs.length) {
    throw new Error('Whisprs 3.0 vault has no specs.');
  }

  const unused = specs.filter((s) => {
    const joined = (s.phrases || []).map((p) => p.sub || p.tts).join(' ');
    return !usedSet.has(normalizeScript(joined)) && !usedSet.has(normalizeScript(s.title));
  });

  if (unused.length) {
    const reg = loadUsedRegistry();
    const lastUsed = (reg.used_speeches || []).slice(-1)[0];
    const lastNormTitle = normalizeScript(lastUsed?.title || '');
    const lastSpec = specs.find((s) => normalizeScript(s.title) === lastNormTitle || normalizeScript((s.phrases || [])[0]?.sub || '') === lastNormTitle);
    const lastArchetype = lastSpec?.archetype || lastSpec?.category || '';
    const diverse = unused.find((s) => (s.archetype || s.category || '') !== lastArchetype);
    return { ...(diverse || unused[0]), source: 'whisprs_v3_vault' };
  }

  // If all vault specs have cycled, rotate evenly instead of failing.
  const reg = loadUsedRegistry();
  const idx = (reg.used_speeches || []).length % specs.length;
  return { ...specs[idx], source: 'whisprs_v3_vault_rotated' };
}

export async function resolveWhisprsV3Spec(payload = {}) {
  const usedSet = getUsedScriptSet();
  const ts = Date.now();
  const requestedJobId = payload.job_id || `whisprs_v3_${ts}`;

  // 1. Explicit structured phrases take priority
  if (Array.isArray(payload.phrases) && payload.phrases.length >= 4) {
    const phrases = payload.phrases.map((p, idx, arr) => ({
      id: p.id || idx + 1,
      tts: String(p.tts || p.sub || '').trim(),
      sub: String(p.sub || p.tts || '').replace(/[.]+$/, '').trim(),
      pause_after: resolvePauseAfter(p.pause_after, idx, arr.length),
      prompt: String(p.prompt || (Array.isArray(payload.prompts) ? payload.prompts[idx] : '') || '').trim()
    }));
    const firstSub = phrases[0]?.sub || 'Quiet reflections';
    const rawTitle = payload.title && !String(payload.title).toLowerCase().includes('learning to breathe')
      ? String(payload.title)
      : firstSub;
    return {
      source: payload.source || 'explicit_phrases',
      id: `${requestedJobId}_spec`,
      job_id: requestedJobId,
      title: rawTitle.replace(/\s*\|.*$/, '').trim(),
      hook: payload.hook || firstSub,
      category: payload.category || 'Solitude & Healing',
      hashtags: payload.hashtags || ['#vesper', '#poetry', '#solitude', '#healing', '#deepthoughts'],
      bgm_id: payload.bgm_id || pickRandomBgmId(),
      phrases
    };
  }

  // 2. Non-legacy custom text from caller (ignore stale hardcoded "Learning to Breathe" placeholder)
  const rawCustomText = String(payload.custom_text || payload.script || '').trim();
  const isLegacyPlaceholder =
    rawCustomText.toLowerCase().includes(LEGACY_LEARNING_TO_BREATHE) && !payload.force_custom_text;

  if (rawCustomText && !isLegacyPlaceholder) {
    const phrases = convertCustomTextToPhrases(rawCustomText, payload.prompts);
    const firstSub = phrases[0]?.sub || 'Quiet reflections';
    return {
      source: 'custom_text',
      id: `${requestedJobId}_spec`,
      job_id: requestedJobId,
      title: String(payload.title || firstSub).replace(/\s*\|.*$/, '').trim(),
      hook: payload.hook || firstSub,
      category: payload.category || 'Solitude & Healing',
      hashtags: payload.hashtags || ['#vesper', '#poetry', '#solitude', '#healing', '#deepthoughts'],
      bgm_id: payload.bgm_id || pickRandomBgmId(),
      phrases
    };
  }

  // 3. Automated fresh generation via Gemini 2.5 Flash (if key configured) -> Vault fallback
  if (!payload.skip_llm) {
    const aiSpec = await generateSpecWithGemini(payload.topic || '', usedSet);
    if (aiSpec) {
      return {
        ...aiSpec,
        id: `${requestedJobId}_spec`,
        job_id: requestedJobId,
        bgm_id: payload.bgm_id || aiSpec.bgm_id || pickRandomBgmId()
      };
    }
  }

  const vaultSpec = pickUnusedVaultSpec(usedSet);
  return {
    ...vaultSpec,
    id: `${requestedJobId}_spec`,
    job_id: requestedJobId,
    bgm_id: payload.bgm_id || vaultSpec.bgm_id || pickRandomBgmId()
  };
}

function runPythonSynth(specPath) {
  return new Promise((resolve, reject) => {
    const proc = spawn(QWEN_PYTHON, [SYNTH_SCRIPT, specPath], {
      cwd: ROOT_DIR,
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => {
      const chunk = d.toString();
      stdout += chunk;
      process.stdout.write(chunk);
    });
    proc.stderr.on('data', (d) => {
      const chunk = d.toString();
      stderr += chunk;
    });
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`synth_single_whispr_job.py exited with code ${code}: ${stderr.slice(-500)}`));
      }
      const match = stdout.match(/META_PATH=(.+)/);
      if (!match) {
        return reject(new Error(`META_PATH not found in synth output. Last stdout: ${stdout.slice(-300)}`));
      }
      resolve(match[1].trim());
    });
  });
}

export async function runWhisprsV3Pipeline(payload = {}) {
  if (!fs.existsSync(SCRATCH_DIR)) fs.mkdirSync(SCRATCH_DIR, { recursive: true });

  const spec = await resolveWhisprsV3Spec(payload);
  const specPath = path.join(SCRATCH_DIR, `${spec.id}.json`);
  fs.writeFileSync(specPath, JSON.stringify(spec, null, 2), 'utf-8');

  console.log(`\n[Whisprs 3.0 Pipeline] Starting job ${spec.job_id} (source: ${spec.source})`);
  console.log(`[Whisprs 3.0 Pipeline] Title: "${spec.title}" | Phrases: ${spec.phrases.length} | BGM: ${spec.bgm_id}`);

  if (payload.dry_run) {
    const batch = generateAgentPromptBatch(
      spec.phrases,
      spec.phrases.map((p) => p.prompt || '')
    );
    return {
      dry_run: true,
      job_id: spec.job_id,
      source: spec.source,
      title: spec.title,
      hook: spec.hook,
      category: spec.category,
      bgm_id: spec.bgm_id,
      phrases: spec.phrases,
      style: batch.style,
      scenes: batch.scenes,
      prompts_preview: batch.fullPrompts
    };
  }

  console.log('[Whisprs 3.0 Pipeline] 1/3 Synthesizing Qwen3-TTS cloned voice & Whisper alignment...');
  const metaPath = await runPythonSynth(specPath);
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));

  const phrases = meta.speech?.phrases || spec.phrases;
  const rawPrompts = meta.speech?.phrase_prompts || phrases.map((p) => p.prompt || '');
  const batch = generateAgentPromptBatch(phrases, rawPrompts);

  const visualBackend = (payload.visual_backend || process.env.WHISPRS_IMAGE_BACKEND || 'flow').trim().toLowerCase();
  console.log(`[Whisprs 3.0 Pipeline] 2/3 Prepared ${batch.scenes.length} agent scene subjects with shared visual style.`);
  console.log(`[Whisprs 3.0 Pipeline] 3/3 Generating ${visualBackend === 'cloudflare' ? 'Cloudflare flux-1-schnell' : 'Flow'} scenes & rendering Whisprs 3.0 master reel...`);

  const result = await produceWhisprsSlow5Master({
    job_id: spec.job_id,
    title: meta.speech?.title || spec.title,
    hook: meta.speech?.hook || spec.hook,
    category: spec.category,
    hashtags: spec.hashtags,
    voice_file: meta.paced_wav,
    ass_file: meta.ass_path,
    meta_file: metaPath,
    prompts: batch.scenes,
    style: visualBackend === 'cloudflare' ? WHISPRS_CLOUDFLARE_STYLE : batch.style,
    bgm_id: spec.bgm_id,
    scene_files: payload.scene_files,
    visual_backend: visualBackend,
    keep_intermediate: Boolean(payload.keep_intermediate)
  });

  appendUsedRegistry({
    job_id: result.job_id,
    title: result.title,
    script: result.script
  });

  return {
    ...result,
    category: spec.category,
    hashtags: spec.hashtags,
    source: spec.source,
    voice_engine: 'qwen_3_tts_cloned_slow4',
    engine: visualBackend === 'cloudflare' ? 'whisprs_3.0_cloudflare_flux_schnell' : 'whisprs_3.0_flow_visual_style',
    visual_backend: visualBackend,
    duration_seconds: result.duration,
    artifacts: {
      video_mp4: result.video_path,
      thumbnail_jpg: result.thumbnail_path,
      meta_json: metaPath,
      spec_json: specPath
    }
  };
}

// Direct CLI execution (supports --dry-run, --cloudflare, --keep-scenes)
if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  const dryRun = process.argv.includes('--dry-run');
  const useCf = process.argv.includes('--cloudflare');
  const keepScenes = process.argv.includes('--keep-scenes');
  runWhisprsV3Pipeline({
    dry_run: dryRun,
    job_id: `whisprs_v3_cli_${Date.now()}`,
    ...(useCf ? { visual_backend: 'cloudflare' } : {}),
    ...(keepScenes ? { keep_intermediate: true } : {})
  })
    .then((res) => {
      console.log(JSON.stringify(res, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error('[Whisprs 3.0 CLI Error]:', err);
      process.exit(1);
    });
}
