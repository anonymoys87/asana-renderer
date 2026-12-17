// AsAnA renderer: pulls render jobs from the Worker, builds a 1080x1920 MP4 with ffmpeg, uploads it back.
// Runs on GitHub Actions (free) or any machine with Node 20+ and ffmpeg.
// Env: WORKER_URL (e.g. https://asana-youtube-factory.charrys-va.workers.dev), RENDER_TOKEN, MAX_JOBS (default 5)
import { mkdtemp, writeFile, readFile, readdir, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const WORKER = (process.env.WORKER_URL || "").replace(/\/$/, "");
const TOKEN = process.env.RENDER_TOKEN || "";
const MAX_JOBS = Number(process.env.MAX_JOBS || 5);
const HERE = dirname(fileURLToPath(import.meta.url));
const FONT = ["/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf"].find(existsSync);
if (!WORKER || !TOKEN) { console.error("WORKER_URL and RENDER_TOKEN are required"); process.exit(1); }

const auth = { Authorization: `Bearer ${TOKEN}` };
async function api(method, path, body, headers = {}) {
  const r = await fetch(WORKER + path, { method, headers: { ...auth, ...headers }, body });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { raw: t }; }
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${t.slice(0, 300)}`);
  return j;
}
async function download(base, key, file) {
  const r = await fetch(base + key.split("/").map(encodeURIComponent).join("/"), { headers: auth });
  if (!r.ok) throw new Error(`download ${key} -> ${r.status}`);
  await writeFile(file, Buffer.from(await r.arrayBuffer()));
  return file;
}
function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => { err = (err + d).slice(-4000); });
    p.on("close", (c) => (c === 0 ? resolve() : reject(new Error(`${cmd} exited ${c}: ${err.slice(-1500)}`))));
  });
}
function wrap(text, width = 22, maxLines = 4) {
  const words = String(text || "").replace(/#\w+/g, "").trim().split(/\s+/);
  const lines = []; let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length > width) { if (cur) lines.push(cur); cur = w; } else cur = (cur + " " + w).trim();
  }
  if (cur) lines.push(cur);
  return lines.slice(0, maxLines).join("\n");
}
const ffEsc = (p) => p.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");

// Make the voiceover locally with Piper (free, no limit), as MP3.
// TTS_ENGINE=piper (default; PIPER_MODEL = path to the .onnx voice) or espeak (testing only).
async function synthesize(text, dir) {
  await writeFile(join(dir, "narration.txt"), text);
  const wav = join(dir, "voice.wav"), mp3 = join(dir, "voice.mp3");
  if ((process.env.TTS_ENGINE || "piper") === "espeak") {
    await run("espeak-ng", ["-v", "en-us", "-s", "160", "-f", join(dir, "narration.txt"), "-w", wav]);
  } else {
    if (!process.env.PIPER_MODEL || !existsSync(process.env.PIPER_MODEL)) throw new Error("PIPER_MODEL voice file not found");
    await run("piper", ["-m", process.env.PIPER_MODEL, "-i", join(dir, "narration.txt"), "-f", wav, "--sentence-silence", "0.25"]);
  }
  await run("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-i", wav, "-af", "loudnorm=I=-16:TP=-1.5", "-ac", "1", "-ar", "44100", "-b:a", "64k", mp3]);
  return mp3;
}

async function fetchExternal(url, file) {
  const r = await fetch(url, { headers: { "User-Agent": "AsAnA-renderer/2" } });
  if (!r.ok) throw new Error(`download ${url} -> ${r.status}`);
  await writeFile(file, Buffer.from(await r.arrayBuffer()));
  return file;
}

// hooks.uploadVoiceover(mp3Bytes) -> { subtitles_key, duration }: lets the Worker time the words and build subtitles.
export async function renderSpec(spec, base, dir, musicDir = join(HERE, "music"), hooks = {}) {
  const W = spec.width || 1080, H = spec.height || 1920, FPS = spec.fps || 30;
  let audio, subsKey = spec.subtitles;
  if (spec.audio) {
    audio = await download(base, spec.audio, join(dir, "voice.mp3"));
  } else if (spec.tts) {
    audio = await synthesize(spec.tts.text, dir);
    const r = await hooks.uploadVoiceover(await readFile(audio));
    subsKey = r.subtitles_key;
    spec.duration = r.duration;
  } else throw new Error("Spec has neither audio nor tts");
  const subs = await download(base, subsKey, join(dir, "subs.ass"));
  // Visuals: KV image keys (AI images) or {type:"video"|"image", url} items (Pixabay or Pexels).
  const visuals = [];
  for (let i = 0; i < spec.images.length; i++) {
    const it = spec.images[i];
    if (typeof it === "string") visuals.push({ kind: "image", file: await download(base, it, join(dir, `img${i}.jpg`)) });
    else if (it.type === "video") visuals.push({ kind: "video", file: await fetchExternal(it.url, join(dir, `clip${i}.mp4`)) });
    else visuals.push({ kind: "image", file: await fetchExternal(it.url, join(dir, `img${i}.jpg`)) });
  }
  const imgs = visuals.map((v) => v.file);
  const dur = Math.max(5, Number(spec.duration) || 45);
  const seg = dur / imgs.length;
  const frames = Math.ceil(seg * FPS);
  await writeFile(join(dir, "intro.txt"), wrap(spec.intro?.text || spec.title, 20, 4));
  await writeFile(join(dir, "outro.txt"), wrap(spec.outro?.text || "Follow for more!", 20, 3));

  // Optional licensed music: renderer/music/*.mp3 (each must have a matching .license.txt)
  let music = null;
  if (spec.music?.enabled && existsSync(musicDir)) {
    const tracks = (await readdir(musicDir)).filter((f) => f.endsWith(".mp3") && existsSync(join(musicDir, f.replace(/\.mp3$/, ".license.txt"))));
    if (tracks.length) music = join(musicDir, tracks[(spec.video_id || 0) % tracks.length]);
  }

  const args = ["-y", "-hide_banner", "-loglevel", "error"];
  // Still images: one frame, expanded by zoompan to exactly `frames`. Clips: looped if shorter than a scene.
  for (const v of visuals) {
    if (v.kind === "video") args.push("-stream_loop", "-1", "-t", seg.toFixed(3), "-i", v.file);
    else args.push("-i", v.file);
  }
  args.push("-i", audio);
  if (music) args.push("-stream_loop", "-1", "-i", music);
  const fc = [];
  visuals.forEach((v, i) => {
    const dir_ = i % 2 ? "-" : "+";
    if (v.kind === "video") {
      fc.push(`[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},fps=${FPS},setsar=1,trim=duration=${seg.toFixed(3)},setpts=PTS-STARTPTS[v${i}]`);
      return;
    }
    fc.push(`[${i}:v]scale=${Math.round(W * 1.5)}:${Math.round(H * 1.5)}:force_original_aspect_ratio=increase,crop=${Math.round(W * 1.5)}:${Math.round(H * 1.5)},` +
      `zoompan=z='if(eq(on,0),${dir_ === "+" ? 1.0 : 1.12},zoom${dir_}0.0012)':d=${frames}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${W}x${H}:fps=${FPS},setsar=1[v${i}]`);
  });
  fc.push(`${imgs.map((_, i) => `[v${i}]`).join("")}concat=n=${imgs.length}:v=1:a=0,trim=duration=${dur},setpts=PTS-STARTPTS[base]`);
  const introS = spec.intro?.seconds ?? 1.5, outroS = spec.outro?.seconds ?? 2;
  const font = FONT ? `fontfile='${ffEsc(FONT)}':` : "";
  fc.push(`[base]drawbox=x=0:y=ih*0.30:w=iw:h=ih*0.30:color=black@0.45:t=fill:enable='lt(t,${introS})',` +
    `drawtext=${font}textfile='${ffEsc(join(dir, "intro.txt"))}':fontsize=82:fontcolor=white:line_spacing=14:x=(w-text_w)/2:y=h*0.45-text_h/2:enable='lt(t,${introS})',` +
    `drawbox=x=0:y=ih*0.35:w=iw:h=ih*0.25:color=black@0.5:t=fill:enable='gt(t,${(dur - outroS).toFixed(2)})',` +
    `drawtext=${font}textfile='${ffEsc(join(dir, "outro.txt"))}':fontsize=78:fontcolor=0x3dd6b0:line_spacing=14:x=(w-text_w)/2:y=h*0.475-text_h/2:enable='gt(t,${(dur - outroS).toFixed(2)})',` +
    `ass='${ffEsc(subs)}'${FONT ? `:fontsdir='${ffEsc(dirname(FONT))}'` : ""}[vout]`);
  const ai = imgs.length;
  if (music) fc.push(`[${ai + 1}:a]volume=${Math.pow(10, (spec.music.volume_db ?? -20) / 20).toFixed(3)}[m];[${ai}:a][m]amix=inputs=2:duration=first:dropout_transition=0[aout]`);
  else fc.push(`[${ai}:a]anull[aout]`);
  const out = join(dir, "out.mp4");
  args.push("-filter_complex", fc.join(";"), "-map", "[vout]", "-map", "[aout]",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-r", String(FPS),
    "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-t", String(dur), "-movflags", "+faststart", out);
  await run("ffmpeg", args);

  // Thumbnail 1280x720 with title
  const tb = spec.thumbnail_base;
  const firstImage = visuals.find((v) => v.kind === "image")?.file;
  let thumbSrc = tb && typeof tb === "object" ? await fetchExternal(tb.url, join(dir, "thumb_src.jpg"))
    : tb ? await download(base, tb, join(dir, "thumb_src.jpg")) : firstImage;
  if (!thumbSrc) { thumbSrc = join(dir, "thumb_src.jpg"); await run("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-ss", "1", "-i", visuals[0].file, "-frames:v", "1", thumbSrc]); }
  const tw = spec.thumbnail?.width || 1280, th = spec.thumbnail?.height || 720;
  await writeFile(join(dir, "thumb.txt"), wrap(spec.thumbnail?.text || spec.title, 18, 3).toUpperCase());
  const thumb = join(dir, "thumb.jpg");
  await run("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-i", thumbSrc, "-vf",
    `scale=${tw}:${th}:force_original_aspect_ratio=increase,crop=${tw}:${th},drawbox=x=0:y=0:w=iw*0.62:h=ih:color=black@0.55:t=fill,` +
    `drawtext=${font}textfile='${ffEsc(join(dir, "thumb.txt"))}':fontsize=78:fontcolor=white:borderw=4:bordercolor=black:line_spacing=10:x=48:y=(h-text_h)/2`,
    "-frames:v", "1", "-q:v", "3", thumb]);
  return { video: out, thumbnail: thumb };
}

async function main() {
  let done = 0;
  while (done < MAX_JOBS) {
    const next = await api("POST", "/api/render/next");
    if (!next.job) { console.log(done ? `Rendered ${done} video(s).` : "No videos waiting to render."); break; }
    const { video_id, spec, media_base } = next.job;
    const dir = await mkdtemp(join(tmpdir(), `asana-${video_id}-`));
    console.log(`Rendering video ${video_id} (${spec.duration}s, ${spec.images.length} images)`);
    try {
      const out = await renderSpec(spec, media_base, dir, undefined, {
        uploadVoiceover: async (bytes) => (await api("PUT", `/api/render/${video_id}/voiceover`, bytes, { "Content-Type": "audio/mpeg", "X-Voice": `piper:${spec.tts?.voice || ""}` })),
      });
      const size = (await stat(out.video)).size;
      if (size > 24 * 1024 * 1024) throw new Error(`MP4 too large (${size} bytes)`);
      await api("PUT", `/api/render/${video_id}/video`, await readFile(out.video), { "Content-Type": "video/mp4" });
      await api("PUT", `/api/render/${video_id}/thumbnail`, await readFile(out.thumbnail), { "Content-Type": "image/jpeg" });
      await api("POST", `/api/render/${video_id}/complete`);
      console.log(`Video ${video_id} done (${(size / 1048576).toFixed(1)} MB)`);
      done++;
    } catch (e) {
      console.error(`Video ${video_id} failed: ${e.message}`);
      await api("POST", `/api/render/${video_id}/fail`, JSON.stringify({ error: String(e.message).slice(0, 450) }), { "Content-Type": "application/json" }).catch(() => {});
      done++;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(e); process.exit(1); });
