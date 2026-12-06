# scripts/synth_single_whispr_job.py - Synthesize & Pace Whisprs 3.0 Micro-Poetry (Instant Hook, Natural Intonation, 1-to-1 Phrase Cuts)
import os
import sys
import time
import json
import subprocess
import numpy as np
import torch
import soundfile as sf
from qwen_tts import Qwen3TTSModel

ROOT_DIR = "C:/Users/majji/whisprs_video_studio"
AUDIO_DIR = os.path.join(ROOT_DIR, "audio")
SCRATCH_DIR = os.path.join(ROOT_DIR, "scratch")
REF_AUDIO = os.path.join(SCRATCH_DIR, "ref_clip_clean_exact.wav")
REF_TEXT = "Just because you took longer than others, doesn't mean you failed."


def sec_to_ass(seconds: float) -> str:
    h = int(seconds // 3600)
    m = int((seconds % 3600) // 60)
    s = f"{(seconds % 60):05.2f}"
    return f"{h}:{m:02d}:{s}"


def trim_silence(data: np.ndarray, sr: int, thresh: float = 0.008, pad_sec: float = 0.03) -> np.ndarray:
    abs_d = np.abs(data)
    idx = np.where(abs_d > thresh)[0]
    if len(idx) == 0:
        return data
    pad = int(pad_sec * sr)
    start = max(0, int(idx[0]) - pad)
    end = min(len(data), int(idx[-1]) + pad)
    return data[start:end]


def clean_subtitle_text(raw: str) -> str:
    # Keep natural sentence-case and dramatic '?' while stripping trailing periods/exclamation marks
    text = raw.replace("\\n", "\\N").strip()
    if text.endswith(".") and not text.endswith("..."):
        text = text[:-1].rstrip()
    text = text.replace("!", "")
    return text


def main():
    if len(sys.argv) < 2:
        raise SystemExit("Usage: synth_single_whispr_job.py <spec_json_path>")

    spec_path = os.path.abspath(sys.argv[1])
    with open(spec_path, "r", encoding="utf-8") as f:
        v = json.load(f)

    os.makedirs(AUDIO_DIR, exist_ok=True)
    os.makedirs(SCRATCH_DIR, exist_ok=True)

    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    print(f"[TTS] Loading Qwen3-TTS-12Hz-0.6B-Base on {device}...", flush=True)
    t0 = time.time()
    model = Qwen3TTSModel.from_pretrained(
        "Qwen/Qwen3-TTS-12Hz-0.6B-Base",
        device_map=device,
        torch_dtype=torch.float32,
    )
    print(f"[TTS] Model loaded in {time.time() - t0:.2f}s", flush=True)

    prompt = model.create_voice_clone_prompt(ref_audio=REF_AUDIO, ref_text=REF_TEXT)

    raw_slug = str(v.get("slug") or v.get("id") or v.get("job_id") or "v3").replace("_spec", "")
    slug = "".join(c if c.isalnum() or c in "-_" else "_" for c in raw_slug).strip("_") or "v3"
    job_id = f"{slug}_{int(time.time())}" if slug.startswith("whisprs_") else f"whisprs_{slug}_{int(time.time())}"
    paced_voice = os.path.join(AUDIO_DIR, f"{job_id}_paced.wav")
    ass_path = os.path.join(SCRATCH_DIR, f"{job_id}.ass")
    meta_path = os.path.join(SCRATCH_DIR, f"{job_id}_meta.json")

    synth_phrases = []
    sr_target = None
    num_phrases = len(v["phrases"])
    atempo = float(v.get("atempo", 0.96))

    for p_idx, p in enumerate(v["phrases"]):
        # Keep commas and question marks for natural expressive TTS inflection; strip only hard exclamation/trailing periods
        clean_tts = p["tts"].replace("!", "").strip()
        if clean_tts.endswith("."):
            clean_tts = clean_tts[:-1].strip()
        print(f"  [Phrase {p_idx+1}/{num_phrases}] \"{clean_tts}\"", flush=True)
        wavs, sr = model.generate_voice_clone(
            text=clean_tts,
            language="English",
            voice_clone_prompt=prompt,
            max_new_tokens=110,
        )
        raw_wav = os.path.join(SCRATCH_DIR, f"{job_id}_raw_{p['id']}.wav")
        slow_wav = os.path.join(SCRATCH_DIR, f"{job_id}_paced_{p['id']}.wav")
        sf.write(raw_wav, wavs[0], sr)

        subprocess.run(
            ["ffmpeg", "-y", "-i", raw_wav, "-filter:a", f"atempo={atempo:.2f}", slow_wav],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

        slow_data, slow_sr = sf.read(slow_wav, dtype="float32")
        if slow_data.ndim > 1:
            slow_data = slow_data.mean(axis=1)
        slow_data = trim_silence(slow_data, slow_sr)
        sr_target = slow_sr

        clean_sub = clean_subtitle_text(p["sub"])
        synth_phrases.append({
            "id": p["id"],
            "data": slow_data,
            "sub": clean_sub,
            "prompt": p.get("prompt"),
            "pause_after": float(p.get("pause_after", 0.35)),
        })

    # Instant hook start (0.05s pre-roll instead of 0.45s dead silence), rhythmic breathing pauses between couplets
    pre_roll = float(v.get("pre_roll", 0.05))
    chunks = [np.zeros(int(pre_roll * sr_target), dtype=np.float32)]
    events = []
    cur = pre_roll

    for idx, p in enumerate(synth_phrases):
        data = p["data"].copy()
        c_dur = len(data) / sr_target

        ramp_len = int(0.010 * sr_target)
        if len(data) > 2 * ramp_len:
            data[:ramp_len] *= np.linspace(0.0, 1.0, ramp_len, dtype=np.float32)
            data[-ramp_len:] *= np.linspace(1.0, 0.0, ramp_len, dtype=np.float32)

        sp_start = cur
        sp_end = sp_start + c_dur
        events.append({
            "phrase_idx": idx + 1,
            "start": round(sp_start, 3),
            "end": round(sp_end, 3),
            "text": p["sub"].replace("\\N", " "),
        })

        chunks.append(data)
        cur += c_dur

        pause_sec = p["pause_after"]
        if idx == len(synth_phrases) - 1:
            # 1.8s - 2.6s music outro after final word, targeting 19s - 27s total reel length
            outro_sec = max(1.80, min(2.60, pause_sec if pause_sec >= 1.8 else 2.10))
            pause_sec = outro_sec
            if cur + pause_sec < 18.50:
                pause_sec = 18.50 - cur

        chunks.append(np.zeros(int(pause_sec * sr_target), dtype=np.float32))
        cur += pause_sec

    paced_audio = np.concatenate(chunks)
    total_dur = round(len(paced_audio) / sr_target, 3)
    sf.write(paced_voice, paced_audio, sr_target)
    print(f"[TTS] Paced Audio: {paced_voice} ({total_dur:.2f}s)", flush=True)

    # Compute exact 1-to-1 shot cut boundaries aligned to phrase onset (matches ref1-ref4 rhythm)
    shot_cuts = []
    for idx, ev in enumerate(events):
        shot_start = 0.0 if idx == 0 else max(0.0, round(ev["start"] - 0.04, 3))
        shot_end = total_dur if idx == len(events) - 1 else max(shot_start + 0.5, round(events[idx + 1]["start"] - 0.04, 3))
        shot_cuts.append({
            "shot_idx": idx + 1,
            "start": shot_start,
            "end": shot_end,
            "duration": round(shot_end - shot_start, 3),
        })

    # Clean centered italic white subtitles (sentence-case, subtle shadow, no heavy box)
    ass_lines = [
        "[Script Info]",
        f"Title: Whisprs - {v.get('title', 'Whisprs')}",
        "ScriptType: v4.00+",
        "WrapStyle: 0",
        "ScaledBorderAndShadow: yes",
        "YCbCr Matrix: None",
        "PlayResX: 1080",
        "PlayResY: 1920",
        "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        "Style: WhisprsItalic,Georgia,48,&H00FFFFFF,&H0000FFFF,&H99000000,&H80000000,0,1,0,0,100,100,0.4,0,1,0.7,1.6,5,80,80,0,1",
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]

    for idx, ev in enumerate(events):
        s_ass = sec_to_ass(shot_cuts[idx]["start"])
        # Keep final line visible cleanly until near the end of music outro (or next shot cut)
        e_time = max(ev["end"] + 0.15, shot_cuts[idx]["end"]) if idx < len(events) - 1 else min(total_dur - 0.35, ev["end"] + 1.2)
        e_ass = sec_to_ass(e_time)
        sub_text = synth_phrases[idx]["sub"]
        ass_lines.append(f"Dialogue: 0,{s_ass},{e_ass},WhisprsItalic,,0,0,0,,{{\\fad(50,40)\\i1}}{sub_text}{{\\i0}}")

    with open(ass_path, "w", encoding="utf-8") as f:
        f.write("\n".join(ass_lines))

    phrase_prompts = [p["prompt"] for p in synth_phrases] if all(p["prompt"] for p in synth_phrases) else None

    meta = {
        "speech": {
            "id": job_id,
            "title": v.get("title", "Whisprs"),
            "hook": v.get("hook", ""),
            "phrases": [p["sub"].replace("\\N", " ") for p in synth_phrases],
            "phrase_prompts": phrase_prompts,
        },
        "total_duration": total_dur,
        "speed": f"{atempo:.2f}x",
        "voice_engine": "qwen_0.6b_cloned_whisper",
        "paced_wav": paced_voice,
        "ass_path": ass_path,
        "events": events,
        "shot_cuts": shot_cuts,
    }

    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)

    print(f"META_PATH={meta_path}", flush=True)


if __name__ == "__main__":
    main()
