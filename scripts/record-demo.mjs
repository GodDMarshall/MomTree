// Records a narrated walkthrough video of the whole site, with subtitles and the story's own generative score.
//
//   npm run build
//   npm run demo:video                          # starts the site, records every part, writes docs/demo/website-demo.mp4
//
// Narration: the words are in scripts/demo-narration.json. They are spoken first, by scripts/demo-voice.py (Kokoro,
// an open text-to-speech model that runs locally; see the top of that file to install it), so that the picture can
// wait for the voice: scenes recorded here are timed around their lines, and the story and phone scenes, whose pace
// is fixed, give each line a start time ("at", seconds into the part). Subtitles of the same words are set in the
// site's own font. Set DEMO_VOICE_MODEL to the folder with the model files, and PYTHON if the Python that has
// kokoro-onnx installed is not `python3`.
//
// Options:
//   --base <url>       record a server that is already running (otherwise `next start` is launched on a free port,
//                      with appointment requests delivered to a local receiver so the form can show its success state)
//   --parts a,b        record only these parts: intro, story, site, mobile, outro (default: all)
//   --jobs <n>         record parts in up to n parallel browser processes (default 3)
//   --out <file>       output video (default docs/demo/website-demo.mp4)
//   --work <dir>       where frames are kept (default: a folder in the system temp directory)
//   --fps <n>          frames per second (default 30)
//   --no-audio         no score at all;  --audio-only  record only the score;  --encode-only  only join and encode
//                      (with the score already recorded in the work folder, if there is one)
//   --preview <n>      quick draft: keep every nth frame only (timing is unchanged, motion is choppy)
//   --crf <n>          H.264 quality, lower is better and larger (default 24; 26 keeps a 4-minute video near 40 MB)
//   --no-voice         no narration and no subtitles (the video of earlier versions)
//   --no-encode        record, then stop (to re-record one part, then join everything with --encode-only)
//   --voice-model <d>  the folder with Kokoro's model files (instead of DEMO_VOICE_MODEL)
//   --copyright <text> the copyright mark that drifts slowly around the picture, from the first second to the last
//                      (default "© 2026 Ojasphera"), and the end card's notice. The notice is part of the end card's
//                      frames, so it changes when the outro is recorded again (the script warns while they differ).
//   --no-copyright     no mark, and an end card without the notice (once the outro is recorded again)
//   --creator <name>   who made the video, credited at the very end: "Created by <name>" appears once the closing line
//                      has been said (default BuildwithMarshall). Like the notice, it changes when the outro is
//                      recorded again.  --no-creator  no credit
//
// How it works. Frames are rendered on request, not recorded in real time, so the video is smooth on any machine,
// including one without a GPU (WebGL then runs in software, slowly). The page's clock is virtual (Playwright's
// clock): timers, requestAnimationFrame, GSAP, ScrollTrigger and Lenis advance exactly one frame per frame, and CSS
// animations and transitions are stepped through the Web Animations API. The 3D story is rendered once per frame
// through the engine's capture() hook. The score cannot be rendered faster than real time, so it is recorded
// separately, in real time, by scrolling through the story on the same timeline; ffmpeg then joins the two.
// Browser: CHROME_PATH, or a locally installed Edge or Chrome (see scripts/lib/browser.mjs).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { launchBrowser } from "./lib/browser.mjs";

const root = path.resolve(import.meta.dirname, "..");
const ALL_PARTS = ["intro", "story", "site", "mobile", "outro"];

// ---------------------------------------------------------------------------------------------- options
const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes(`--${name}`);
const FPS = Number(opt("fps", 30));
const OUT = path.resolve(root, opt("out", "docs/demo/website-demo.mp4"));
const WORK = path.resolve(opt("work", path.join(os.tmpdir(), "ivf-site-demo")));
const PARTS = opt("parts", ALL_PARTS.join(",")).split(",").filter(Boolean);
const JOBS = Number(opt("jobs", 3));
const PREVIEW = Math.max(1, Number(opt("preview", 1)));
const CRF = Number(opt("crf", 24));
const W = 1920;
const H = 1080;
const DT = 1000 / FPS;

// ------------------------------------------------------------------------------------------- narration
const NARRATION_FILE = path.join(root, "scripts/demo-narration.json");
const VOICE_DIR = path.join(WORK, "voice");
const VOICED = !flag("no-voice");
/** The spoken narration ({ lines: { id: { file, duration, segments, hash } } }), once demo-voice.py has run. */
let VOICE = null;
const readJson = (file, fallback = null) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : fallback);
function loadVoice() {
  VOICE = VOICED ? readJson(path.join(VOICE_DIR, "voice.json")) : null;
  return VOICE;
}
/** Speak the narration (only lines that changed are spoken again). */
function speak() {
  const model = opt("voice-model", process.env.DEMO_VOICE_MODEL ?? "");
  const r = spawnSync(process.env.PYTHON ?? "python3", [path.join(root, "scripts/demo-voice.py"), "--narration", NARRATION_FILE, "--out", VOICE_DIR, ...(model ? ["--model", model] : [])], { stdio: "inherit" });
  if (r.status !== 0) throw new Error("The narration could not be spoken (see above); --no-voice records the video without it.");
  return loadVoice();
}

// ------------------------------------------------------------------------------------------- copyright
/** The copyright mark: it drifts slowly around the whole picture, beneath the subtitles, and the end card carries it
 *  as a notice. Children recording parts are given the same text. The year is the video's first publication. */
const COPYRIGHT = flag("no-copyright") ? "" : opt("copyright", "© 2026 Ojasphera");
/** Who made the video, credited at the very end. */
const CREATOR = flag("no-creator") ? "" : opt("creator", "BuildwithMarshall");
const NOTICE_FILE = path.join(WORK, "outro.copyright.json"); // the notice and credit the end card was recorded with
const escHtml = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp01 = (x) => Math.min(1, Math.max(0, x));
const smooth = (a, b, x) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);

// ------------------------------------------------------------------------------------- story timeline
// Story units (0–100) per frame. The pace follows the text: quicker between panels, slower while a panel is fully
// readable, gentle through the opening zoom and the close. Readable windows mirror the panels in
// src/lib/life/story.ts (from + 1.1 to to − 1.1); if those change, only the pace changes.
const PANELS = [
  [9.2, 14], [14.5, 18.4], [19.8, 24.4], [24.6, 28], [28.6, 32.2], [32.6, 35.9], [37, 42.2], [42.6, 47.6], [48.8, 54.8],
  [55.2, 61.6], [63, 67.4], [67.8, 71.6], [72.6, 77.9], [78.8, 84.6], [85.8, 89.8], [90.2, 93.6], [95.6, 101],
];
export const STORY = { holdStart: 2.6, holdEnd: 3.6, fast: 2.5, slow: 0.95 };

/** The engine's animation clock at the story's last frame: each frame moves it on by 1/FPS, from `start`. */
export function storyEndTime(fps = FPS, start = 0) {
  return storyUnits(fps).reduce((t) => t + 1 / fps, start);
}

export function storyUnits(fps = FPS) {
  const units = [];
  for (let i = 0; i < Math.round(STORY.holdStart * fps); i++) units.push(0);
  let u = 0;
  let t = 0;
  while (u < 100) {
    // The panel most in view sets the pace; a short panel is read more slowly, so each one stays fully
    // readable for about 2.4 seconds at least.
    let w = 0;
    let slow = STORY.slow;
    for (const [a, b] of PANELS) {
      const wi = smooth(a + 0.3, a + 1.4, u) * (1 - smooth(b - 1.4, b - 0.3, u));
      if (wi > w) {
        w = wi;
        slow = Math.min(STORY.slow, Math.max(0.42, (b - a - 2.2) / 2.4));
      }
    }
    let v = STORY.fast + (slow - STORY.fast) * w;
    if (u > 3 && u < 9) v = Math.min(v, 1.25); // the zoom into the anatomy
    if (u > 94) v = Math.min(v, 1.05); // the birth and the close
    v *= 0.35 + 0.65 * smooth(0, 1.6, t); // ease in from the hero
    u = Math.min(100, u + v / fps);
    t += 1 / fps;
    units.push(u);
  }
  for (let i = 0; i < Math.round(STORY.holdEnd * fps); i++) units.push(100);
  return units;
}

// ---------------------------------------------------------------------------------------- page helpers
// Installed in every document before the page's own scripts.
const INIT = () => {
  // Virtual time for CSS animations and transitions: paused, then moved on by exactly one frame per frame.
  window.__vtNow = 0;
  window.__vtStep = (dt) => {
    const now = window.__vtNow + dt;
    for (const a of document.getAnimations()) {
      if (a.__vtStart === undefined) {
        a.__vtStart = window.__vtNow;
        try {
          a.pause();
        } catch {}
      }
      try {
        a.currentTime = now - a.__vtStart;
      } catch {}
    }
    window.__vtNow = now;
  };
  // Overlay: caption chip, pointer, click ripple and a fade layer, outside the app's own DOM.
  window.__demo = (s) => {
    let el = document.getElementById("__demo");
    if (!el) {
      el = document.createElement("div");
      el.id = "__demo";
      el.setAttribute("aria-hidden", "true");
      el.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;font-family:var(--font-sans),system-ui,sans-serif";
      el.innerHTML = `
        <div data-fade style="position:absolute;inset:0;background:#120a20;opacity:0"></div>
        <div data-cap style="position:absolute;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:14px;padding:13px 26px 13px 13px;border-radius:999px;background:rgba(20,10,34,.84);color:#fff;font-size:17px;font-weight:600;letter-spacing:.005em;line-height:1.2;white-space:nowrap;box-shadow:0 24px 60px -24px rgba(0,0,0,.7),inset 0 0 0 1px rgba(255,255,255,.12);backdrop-filter:blur(10px);opacity:0">
          <span data-num style="display:grid;place-items:center;min-width:32px;height:32px;padding:0 6px;border-radius:999px;background:#d9b36c;color:#170c27;font-size:13px;font-weight:700;letter-spacing:.04em"></span>
          <span data-txt></span>
        </div>
        <div data-rip style="position:absolute;left:0;top:0;width:56px;height:56px;margin:-28px 0 0 -28px;border-radius:50%;border:2px solid rgba(217,179,108,.95);opacity:0"></div>
        <svg data-cur width="30" height="30" viewBox="0 0 30 30" style="position:absolute;left:0;top:0;margin:-3px 0 0 -4px;opacity:0;filter:drop-shadow(0 4px 8px rgba(0,0,0,.35))">
          <path d="M5 3.5 L5 24 L10.5 18.8 L14.2 27 L18 25.3 L14.4 17.3 L22 17.3 Z" fill="#fff" stroke="#1d1a26" stroke-width="1.6" stroke-linejoin="round"/>
        </svg>`;
      document.documentElement.appendChild(el);
    }
    const cap = el.querySelector("[data-cap]");
    cap.style.opacity = s.cap ? String(s.cap.o) : "0";
    if (s.cap) {
      el.querySelector("[data-num]").textContent = s.cap.num;
      el.querySelector("[data-txt]").textContent = s.cap.text;
      cap.style.top = s.cap.pos === "top" ? "118px" : "auto";
      cap.style.bottom = s.cap.pos === "top" ? "auto" : "112px";
      cap.style.transform = `translateX(-50%) translateY(${((1 - s.cap.o) * 10).toFixed(1)}px)`;
    }
    const cur = el.querySelector("[data-cur]");
    cur.style.opacity = String(s.cur.o);
    cur.style.transform = `translate(${s.cur.x}px, ${s.cur.y}px)`;
    const rip = el.querySelector("[data-rip]");
    rip.style.opacity = String(s.rip ? s.rip.o : 0);
    if (s.rip) rip.style.transform = `translate(${s.rip.x}px, ${s.rip.y}px) scale(${s.rip.k})`;
    el.querySelector("[data-fade]").style.opacity = String(s.fade);
  };
};

// The score's tap: everything sent to the speakers is also sent to a recorder.
const AUDIO_TAP = () => {
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (dest, ...rest) {
    if (dest instanceof AudioDestinationNode) {
      const ctx = dest.context;
      if (!ctx.__tap) {
        ctx.__tap = ctx.createMediaStreamDestination();
        window.__tapStream = ctx.__tap.stream;
      }
      connect.call(this, ctx.__tap, ...rest);
    }
    return connect.call(this, dest, ...rest);
  };
};

// ------------------------------------------------------------------------------------------- recorder
class Recorder {
  constructor(page, cdp, dir) {
    this.page = page;
    this.cdp = cdp;
    this.dir = dir;
    this.n = 0;
    this.k = 0;
    this.t = 0;
    this.caps = [];
    this.cur = { x: W * 0.62, y: H * 0.56, o: 0 };
    this.rip = null;
    this.fade = 0;
    this.cues = [];
    this.speechEnd = 0;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.rmSync(`${dir}.cues.json`, { force: true });
  }

  /** Start a line of the narration now, once the previous one has been said; the picture goes on meanwhile. */
  async say(id) {
    const line = VOICE?.lines?.[id];
    if (!line) return;
    await this.waitSpeech(0.25);
    this.cues.push({ id, t: +this.t.toFixed(4), hash: line.hash });
    this.speechEnd = this.t + line.duration;
    this.line = { start: this.t, segments: line.segments };
  }

  /** Hold until sentence `i` of the line being said begins (or `frac` of the way through it). */
  async atSentence(i, frac = 0) {
    const seg = this.line?.segments?.[i];
    if (!seg) return;
    const left = this.line.start + seg.start + frac * (seg.end - seg.start) - this.t;
    if (left > 0.5 / FPS) await this.hold(left);
  }

  /** Hold the picture until the line being said has ended, and a breath more. */
  async waitSpeech(pad = 0.4) {
    const left = this.speechEnd + pad - this.t;
    if (left > 0.5 / FPS) await this.hold(left);
  }

  /** Keep the narration's timing with the frames (encode() places the voice and the subtitles from it). */
  saveCues() {
    fs.writeFileSync(`${this.dir}.cues.json`, JSON.stringify(this.cues));
  }

  /** Show a caption chip from now for `sec` seconds. */
  caption(num, text, sec = 4, pos = "bottom") {
    this.caps.push({ num, text, from: this.t, to: this.t + sec, pos });
  }

  overlay() {
    const c = this.caps.find((x) => this.t >= x.from && this.t < x.to);
    const cap = c ? { num: c.num, text: c.text, pos: c.pos, o: Math.min(smooth(c.from, c.from + 0.45, this.t), 1 - smooth(c.to - 0.45, c.to, this.t)) } : null;
    let rip = null;
    if (this.rip) {
      const k = (this.t - this.rip.t0) / 0.55;
      if (k <= 1) rip = { x: this.rip.x, y: this.rip.y, k: 0.4 + k * 0.9, o: (1 - k) * 0.95 };
    }
    return { cap, cur: this.cur, rip, fade: this.fade };
  }

  /** Advance one frame and save it. `before` runs first (scrolling, rendering); `clock: false` freezes page time. */
  async step({ clock = true, before } = {}) {
    // A preview keeps every nth frame: the others only move time on (their scrolling and rendering is skipped,
    // which is safe because every step sets absolute positions and story units).
    if (PREVIEW > 1 && this.k++ % PREVIEW !== 0) {
      if (clock) await this.page.clock.runFor(DT);
      await this.page.evaluate((dt) => window.__vtStep(dt), DT);
      this.t += 1 / FPS;
      return;
    }
    if (before) await before();
    if (clock) await this.page.clock.runFor(DT);
    await this.page.evaluate(({ dt, s }) => {
      window.__vtStep(dt);
      window.__demo(s);
    }, { dt: DT, s: this.overlay() });
    await this.settleImages();
    const r = await this.cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 92, optimizeForSpeed: true });
    this.n += 1;
    await fs.promises.writeFile(path.join(this.dir, `${String(this.n).padStart(6, "0")}.jpg`), Buffer.from(r.data, "base64"));
    this.t += 1 / FPS;
    if (this.n % 150 === 0) log(`${path.basename(this.dir)}: ${this.n} frames (${this.t.toFixed(1)} s)`);
  }

  /** Images in view are given real time to load and decode, while page time stands still. */
  async settleImages(maxMs = 6000) {
    const start = Date.now();
    while (Date.now() - start < maxMs) {
      const ready = await this.page.evaluate(() => {
        for (const img of document.images) {
          if (img.complete && img.naturalWidth) continue;
          const r = img.getBoundingClientRect();
          if (r.width === 0 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
          if (getComputedStyle(img).visibility === "hidden") continue;
          return false;
        }
        return document.fonts.status === "loaded";
      });
      if (ready) return;
      await sleep(40);
    }
  }

  async hold(sec, o) {
    for (let i = 0, n = Math.round(sec * FPS); i < n; i++) await this.step(o);
  }

  async fadeTo(target, sec) {
    const from = this.fade;
    const n = Math.max(1, Math.round(sec * FPS));
    for (let i = 1; i <= n; i++) {
      this.fade = from + (target - from) * easeInOut(i / n);
      await this.step();
    }
  }

  async scrollY() {
    return this.page.evaluate(() => window.scrollY);
  }

  /** Document y of an element's top, less `offset` (room for the floating navigation). */
  async yOf(selector, offset = 110) {
    return this.page.evaluate(({ selector, offset }) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const max = document.documentElement.scrollHeight - innerHeight;
      return Math.max(0, Math.min(max, el.getBoundingClientRect().top + scrollY - offset));
    }, { selector, offset });
  }

  /** Document y of the first element in the page's main content whose text starts with `text`, less `offset`. */
  async yOfText(text, offset = 110) {
    return this.page.evaluate(({ text, offset }) => {
      const el = [...document.querySelectorAll("main p, main h1, main h2, main h3, main li")].find((e) => e.textContent.trim().startsWith(text));
      if (!el) return null;
      const max = document.documentElement.scrollHeight - innerHeight;
      return Math.max(0, Math.min(max, el.getBoundingClientRect().top + scrollY - offset));
    }, { text, offset });
  }

  /** Scroll smoothly to a document y or an element, over `sec` seconds. */
  async scrollTo(target, sec, offset) {
    const y0 = await this.scrollY();
    const y1 = typeof target === "number" ? target : await this.yOf(target, offset);
    if (y1 === null) throw new Error(`No element for ${target}`);
    const n = Math.max(1, Math.round(sec * FPS));
    for (let i = 1; i <= n; i++) {
      const y = y0 + (y1 - y0) * easeInOut(i / n);
      await this.step({ before: () => this.page.evaluate((y) => (window.__lenis ? window.__lenis.scrollTo(y, { immediate: true, force: true }) : window.scrollTo(0, y)), y) });
    }
  }

  async pointer(on = true, sec = 0.3) {
    const from = this.cur.o;
    const n = Math.max(1, Math.round(sec * FPS));
    for (let i = 1; i <= n; i++) {
      this.cur = { ...this.cur, o: from + ((on ? 1 : 0) - from) * (i / n) };
      await this.step();
    }
  }

  async moveTo(x, y, sec = 0.8) {
    const { x: x0, y: y0 } = this.cur;
    const n = Math.max(1, Math.round(sec * FPS));
    for (let i = 1; i <= n; i++) {
      const k = easeInOut(i / n);
      this.cur = { x: x0 + (x - x0) * k, y: y0 + (y - y0) * k, o: Math.max(this.cur.o, Math.min(1, i / 6)) };
      await this.step({ before: () => this.page.mouse.move(this.cur.x, this.cur.y) });
    }
  }

  async box(selector) {
    const loc = this.page.locator(selector).first();
    await loc.waitFor({ state: "attached", timeout: 15000 });
    const b = await loc.boundingBox();
    if (!b) throw new Error(`Not visible: ${selector}`);
    return b;
  }

  async moveToEl(selector, sec = 0.8, fx = 0.5, fy = 0.5) {
    let b = await this.box(selector);
    // As a person would: bring the target into view first if the point to click is off screen or
    // hidden under the floating navigation.
    const y = b.y + b.height * fy;
    const pinned = await this.page.locator(selector).first().evaluate((el) => {
      for (let e = el; e; e = e.parentElement) if (/fixed|sticky/.test(getComputedStyle(e).position)) return true;
      return false;
    });
    if (!pinned && (y < 110 || y > H - 70)) {
      const max = await this.page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
      await this.scrollTo(Math.min(max, Math.max(0, (await this.scrollY()) + y - H * 0.55)), 0.9);
      b = await this.box(selector);
    }
    await this.moveTo(b.x + b.width * fx, b.y + b.height * fy, sec);
  }

  async click(selector, sec = 0.8, fx = 0.5, fy = 0.5) {
    if (selector) await this.moveToEl(selector, sec, fx, fy);
    this.rip = { x: this.cur.x, y: this.cur.y, t0: this.t };
    await this.page.mouse.down();
    await this.step();
    await this.page.mouse.up();
    await this.step();
  }

  async type(text, cps = 13) {
    let acc = 0;
    for (const ch of text) {
      await this.page.keyboard.type(ch);
      acc += FPS / cps;
      while (acc >= 1) {
        await this.step();
        acc -= 1;
      }
    }
  }

  /** Keep recording until `fn` is true in the page (navigation, a response), up to `maxSec`. */
  async until(fn, maxSec = 8, arg) {
    for (let i = 0, n = Math.round(maxSec * FPS); i < n; i++) {
      if (await this.page.evaluate(fn, arg)) return true;
      await this.step();
    }
    return false;
  }
}

async function newPage(browser, { viewport = { width: W, height: H }, dpr = 1, mobile = false } = {}) {
  // An Indian locale and time zone, as the site's visitors have (the date field reads day first, like the site).
  const context = await browser.newContext({ viewport, deviceScaleFactor: dpr, isMobile: mobile, hasTouch: mobile, reducedMotion: "no-preference", locale: "en-IN", timezoneId: "Asia/Kolkata" });
  await context.addInitScript(INIT);
  const page = await context.newPage();
  await page.clock.install({ time: new Date("2026-12-01T10:00:00+05:30") });
  const cdp = await context.newCDPSession(page);
  page.on("pageerror", (e) => log("page error:", e.message));
  return { context, page, cdp };
}

/** Load a page under the virtual clock and let it boot (hydration, fonts, idle callbacks). */
async function load(page, url, ready = () => true) {
  await page.goto(url, { waitUntil: "load", timeout: 120000 });
  for (let i = 0; i < 200; i++) {
    if (await page.evaluate(ready)) break;
    await page.clock.runFor(100);
    await sleep(50);
  }
  await page.evaluate(() => document.fonts.ready);
}

/** The clinic's name and descriptor, read from the page's logo (so the video follows src/lib/site.ts). */
async function identity(page) {
  return page.evaluate(() => {
    const logo = document.querySelector("[data-descriptor]");
    const ld = [...document.querySelectorAll('script[type="application/ld+json"]')].map((s) => JSON.parse(s.textContent)).find((d) => d["@type"] === "MedicalClinic");
    const name = ld?.name ?? document.title;
    return { name, short: logo?.dataset.shortName ?? ld?.alternateName ?? name, descriptor: logo?.dataset.descriptor ?? "" };
  });
}

const MARK = (size, ring = "#ffffff") => `
  <svg width="${size}" height="${size}" viewBox="0 0 64 64" style="display:block">
    <defs><mask id="m${size}" maskUnits="userSpaceOnUse"><rect width="64" height="64" fill="#fff"/><circle cx="51.09" cy="12.91" r="10.5" fill="#000"/></mask></defs>
    <circle cx="32" cy="32" r="27" fill="none" stroke="${ring}" stroke-width="2.3" mask="url(#m${size})"/>
    <circle cx="32" cy="32" r="17.5" fill="none" stroke="${ring}" stroke-width="1.25" opacity=".55"/>
    <circle cx="32" cy="32" r="3.2" fill="${ring}" opacity=".75"/>
    <circle cx="51.09" cy="12.91" r="6.4" fill="#d9b36c"/>
  </svg>`;

const RINGS = (n, color, opacity) =>
  `<svg viewBox="0 0 200 200" style="position:absolute;width:1500px;height:1500px;left:50%;top:50%;transform:translate(-50%,-50%);overflow:visible;opacity:${opacity}" fill="none" stroke="${color}" stroke-width=".25">${Array.from(
    { length: n },
    (_, i) => `<circle cx="100" cy="100" r="${12 + i * 9}"/>`,
  ).join("")}</svg>`;

/** Show `html` over a page of the site (loaded for its fonts) in a layer of its own. The page's body is hidden rather
 *  replaced: the app may still render into the body after loading, which would bring the page back. */
async function showOver(page, html) {
  await page.evaluate((html) => {
    document.body.style.setProperty("display", "none", "important");
    let layer = document.getElementById("__over");
    if (!layer) {
      layer = document.createElement("div");
      layer.id = "__over";
      document.documentElement.appendChild(layer);
    }
    layer.innerHTML = html;
  }, html);
}

// ------------------------------------------------------------------------------------------------ parts
async function partCard(browser, base, kind) {
  const { context, page, cdp } = await newPage(browser);
  await load(page, `${base}/privacy`);
  const id = await identity(page);
  const intro = kind === "intro";
  await showOver(page, cardHtml(id, intro));
  await page.evaluate(() => document.fonts.ready);
  const rec = new Recorder(page, cdp, path.join(WORK, kind));
  // The card stays until its line has been said (the outro's line ends before its fade). The creator's credit comes
  // last, where the closing line's subtitle was, once it has gone, and the card holds it for a few seconds.
  const line = VOICE?.lines?.[kind];
  const sayAt = intro ? 1.0 : 0.6;
  const creditAt = (line ? sayAt + line.duration : 3) + 0.5;
  const dur = Math.max(intro ? 5.2 : 5.6, line ? sayAt + line.duration + (intro ? 0.8 : 1.6) : 0) + (!intro && CREATOR ? 3.5 : 0);
  const keys = intro
    ? { mark: [0.25, 1.2], name: [0.7, 1.7], desc: [1.0, 1.9], sub: [1.6, 2.6], note: [2.0, 2.9] }
    : { mark: [0.2, 1.0], name: [0.45, 1.35], desc: [0.7, 1.5], sub: [1.0, 2.1], note: [1.5, 2.4], copy: [1.8, 2.7], credit: [creditAt, creditAt + 1.0] };
  rec.fade = intro ? 1 : 0;
  for (let i = 0, n = Math.round(dur * FPS); i < n; i++) {
    const t = i / FPS;
    if (i === Math.round(sayAt * FPS)) await rec.say(kind);
    if (intro) rec.fade = 1 - smooth(0, 0.8, t);
    else rec.fade = smooth(dur - 1.0, dur, t);
    await rec.step({
      before: () =>
        page.evaluate(
          ({ t, keys }) => {
            for (const [k, [a, b]] of Object.entries(keys)) {
              const el = document.querySelector(`[data-a="${k}"]`);
              if (!el) continue;
              const x = Math.min(1, Math.max(0, (t - a) / (b - a)));
              const e = x * x * (3 - 2 * x);
              el.style.opacity = String(e);
              el.style.transform = k === "mark" ? `scale(${0.82 + 0.18 * e}) rotate(${(1 - e) * -40}deg)` : `translateY(${(1 - e) * 18}px)`;
            }
          },
          { t, keys },
        ),
    });
  }
  // The intro ends on the same deep colour the story fades in from.
  if (intro) {
    for (let i = 0, n = Math.round(0.6 * FPS); i < n; i++) {
      rec.fade = smooth(0, 1, (i + 1) / n);
      await rec.step();
    }
  }
  rec.saveCues();
  if (!intro) fs.writeFileSync(NOTICE_FILE, JSON.stringify({ text: COPYRIGHT, creator: CREATOR }));
  await context.close();
  return rec.n;
}

function cardHtml(id, intro) {
  const features = ["Life Unfolds: IVF in real-time 3D", "Treatments", "Doctors and facilities", "Knowledge centre", "Appointment requests", "Phones and tablets"];
  return `
    <div style="position:fixed;inset:0;overflow:hidden;color:#fff;font-family:var(--font-sans);background:radial-gradient(ellipse 70% 80% at 62% 46%, #46247a 0%, #241339 52%, #120a20 100%)">
      ${RINGS(11, "#c7a8f0", 0.22)}
      <div style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center">
        <div data-a="mark" style="opacity:0">${MARK(intro ? 112 : 88)}</div>
        <div data-a="name" style="opacity:0;margin-top:34px;font-family:var(--font-serif);font-weight:300;font-size:${intro ? 104 : 84}px;line-height:1;letter-spacing:-.01em">${id.short}</div>
        <div data-a="desc" style="opacity:0;margin-top:20px;font-size:15px;font-weight:600;letter-spacing:.34em;text-transform:uppercase;opacity:.85">${id.descriptor}</div>
        ${
          intro
            ? `<div data-a="sub" style="opacity:0;margin-top:56px;font-family:var(--font-serif);font-style:italic;font-weight:300;font-size:40px;color:#e9dcff">A website for a fertility clinic</div>
               <div data-a="note" style="opacity:0;margin-top:22px;font-size:15px;letter-spacing:.14em;text-transform:uppercase;color:#c6bbd8">Walkthrough · demo build with placeholder clinic details</div>`
            : `<div data-a="sub" style="opacity:0;margin-top:50px;display:flex;flex-wrap:wrap;justify-content:center;gap:12px;max-width:1100px">${features
                .map((f) => `<span style="padding:11px 20px;border-radius:999px;border:1px solid rgba(255,255,255,.22);font-size:16px;font-weight:500;color:#efe8f8">${f}</span>`)
                .join("")}</div>
               <div data-a="note" style="opacity:0;margin-top:44px;font-size:15px;letter-spacing:.14em;text-transform:uppercase;color:#c6bbd8">Every name and detail shown is a placeholder · the launch checklist lists each one</div>`
        }
      </div>
      ${
        !intro && CREATOR
          ? `<div data-a="credit" style="opacity:0;position:absolute;left:0;right:0;bottom:122px;text-align:center;color:#f4eefb"><span style="font-family:var(--font-serif);font-style:italic;font-weight:300;font-size:34px;color:#d9cdee">Created by</span><span style="margin-left:12px;font-size:30px;font-weight:600;letter-spacing:.01em">${escHtml(CREATOR)}</span></div>`
          : ""
      }
      ${
        !intro && COPYRIGHT
          ? `<div data-a="copy" style="opacity:0;position:absolute;left:0;right:0;bottom:46px;text-align:center;font-size:13px;letter-spacing:.16em;text-transform:uppercase;color:#a99cbf">${escHtml(COPYRIGHT)} · All rights reserved</div>`
          : ""
      }
    </div>`;
}

/** The engine renders on request from here on; every scene is loaded and compiled first. */
async function prepareStory(page) {
  await page.evaluate(() => window.__life.hold());
  for (const u of [0.3, 6, 13, 24, 31, 40, 50, 61, 69, 74, 81, 88, 97, 100]) {
    await page.evaluate((u) => window.__life.renderAt(u), u);
    await sleep(250);
  }
  for (let i = 0; i < 40 && !(await page.evaluate(() => Object.values(window.__life.scenes ?? {}).every((s) => s.ready !== false))); i++) await sleep(250);
}

async function partStory(browser, base) {
  const { context, page, cdp } = await newPage(browser);
  await load(page, `${base}/?capture=1`, () => Boolean(window.__life));
  await prepareStory(page);
  await page.evaluate(() => window.__life.renderAt(0));

  const geo = await page.evaluate(() => {
    const s = document.getElementById("life-unfolds");
    return { top: s.getBoundingClientRect().top + scrollY, h: s.offsetHeight, vh: innerHeight };
  });
  const yAt = (u) => geo.top + (u / 100) * (geo.h - geo.vh);
  const rec = new Recorder(page, cdp, path.join(WORK, "story"));
  const units = storyUnits();
  // The animation clock (drifting light, dust, grain) is set for every frame, so the site part, recorded
  // separately, can start from exactly the story's last frame (see storyEndTime).
  let clock = 0;
  const at = (u) => units.findIndex((x) => x >= u) / FPS;
  const cues = [
    [0.5, "01", "Life Unfolds: the IVF journey as a scroll-driven 3D story", 5.2],
    [at(10.5), "01", "Anatomy, labels and figures, rendered live as you scroll", 4.4],
    [at(38), "01", "Fertilisation and ICSI, then the embryo, day by day", 4.4],
    [at(63.4), "01", "Transfer, implantation and the early scan", 4.2],
    [at(86.2), "01", "Pregnancy, week by week, to the moment that matters", 4.4],
  ];
  rec.fade = 1;
  for (const [i, u] of units.entries()) {
    const t = i / FPS;
    for (const c of cues) if (Math.abs(c[0] - t) < 0.5 / FPS) rec.caption(c[1], c[2], c[3], "top");
    rec.fade = 1 - smooth(0, 0.9, t);
    const time = clock;
    clock += 1 / FPS;
    await rec.step({
      clock: false,
      before: () =>
        page.evaluate(({ u, y, time, dt }) => {
          window.scrollTo(0, y);
          window.__life.setTime(time);
          window.__life.capture(u, dt);
        }, { u, y: yAt(u), time, dt: 1 / FPS }),
    });
  }
  await context.close();
  return rec.n;
}

async function partSite(browser, base) {
  const { context, page, cdp } = await newPage(browser);
  // Wait for hydration (smooth scrolling is set up, and resets the page to the top) and for the 3D engine.
  await load(page, `${base}/?capture=1`, () => Boolean(window.__lenis && window.__life));
  // Start exactly where the story part ends: its last moment, drawn at the same animation time, with the page
  // scrolled to the end of the story (where the navigation floats and the back-to-top button shows). The story
  // is stepped through first (every 10th frame, not saved), so its captions, labels and scale bar are left as
  // the story part leaves them: the last ones stay in place, hidden, above the illustration notice.
  await prepareStory(page);
  const units = storyUnits();
  for (let i = 0; i < units.length; i += 10) await page.evaluate((u) => window.__life.renderAt(u), units[i]);
  await page.evaluate((time) => {
    window.__life.setTime(time);
    window.__life.renderAt(100);
  }, storyEndTime());
  const end = await page.evaluate(() => {
    const s = document.getElementById("life-unfolds");
    return s.getBoundingClientRect().top + scrollY + (s.offsetHeight - innerHeight);
  });
  // Arrive there as the story part does, from just before the end, with a frame drawn (not saved) at each
  // position: the page's scroll handlers then see the story end, and the navigation floats as it does there.
  // A single jump from the top of the page is not seen as leaving the story, and the page's scroll positions
  // are measured again shortly after it loads (which can undo the arrival), so the page is given time and,
  // if it is still in the story's mode, arrives again.
  const arrive = async () => {
    for (const y of [end - 2, end]) {
      await page.evaluate((y) => window.scrollTo(0, y), y);
      await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 10, optimizeForSpeed: true });
    }
    for (let i = 0; i < 20; i++) {
      await page.clock.runFor(100);
      await page.evaluate(() => window.__vtStep(100));
    }
  };
  const left = () => page.evaluate(() => document.documentElement.dataset.immersive === "false");
  await arrive();
  for (let i = 0; i < 2 && !(await left()); i++) await arrive();
  if (!(await left())) {
    // Still not seen: set the state the story sets when it ends (the navigation, the floating buttons and the section
    // rail follow it), as the story part shows it, and let their transitions finish.
    await page.evaluate(() => Object.assign(document.documentElement.dataset, { immersive: "false", tone: "light" }));
    for (let i = 0; i < 20; i++) {
      await page.clock.runFor(100);
      await page.evaluate(() => window.__vtStep(100));
    }
  }
  const rec = new Recorder(page, cdp, path.join(WORK, "site"));

  // ---- out of the story and into the home page. Each scene starts its line of the narration, acts while it is
  // said, then waits for it to end (rec.say / rec.waitSpeech). On a new page the line starts once the page is up.
  // The subtitles sit low on these pages, so the scrolling keeps what a line describes above y ≈ 900.
  rec.caption("02", "The home page", 3.6, "top");
  await rec.say("welcome");
  await rec.scrollTo(await rec.yOf("#welcome", 0), 2.4);
  await rec.hold(1.0);
  await rec.waitSpeech();
  await rec.say("principles");
  await rec.scrollTo("#principles", 2.2, -40);
  await rec.hold(1.2);
  await rec.waitSpeech();
  await rec.say("director");
  await rec.scrollTo("#director", 2.0, -100);
  await rec.hold(1.2);
  await rec.waitSpeech();
  await rec.say("treatments-index");
  await rec.scrollTo("#treatments", 2.0, 0);
  await rec.pointer(true);
  const rows = await page.locator("#treatments a[href^='/treatments/']").count();
  for (const k of [0, 1, 2].filter((k) => k < rows)) {
    await rec.moveToEl(`#treatments a[href^='/treatments/'] >> nth=${k}`, 0.7, 0.35, 0.5);
    await rec.hold(0.7);
  }
  // Off the list (its lens closes), then the pointer goes.
  await rec.moveTo(W * 0.3, H * 0.3, 0.6);
  await rec.pointer(false);
  await rec.waitSpeech();
  await rec.say("laboratory");
  const lab = await rec.yOf("#laboratory", 0);
  await rec.scrollTo(lab, 1.6);
  const labEnd = await page.evaluate(() => {
    const s = document.getElementById("laboratory");
    const pin = s.parentElement?.classList.contains("pin-spacer") ? s.parentElement : s;
    return pin.getBoundingClientRect().top + scrollY + pin.offsetHeight - innerHeight;
  });
  await rec.scrollTo(Math.max(lab + 10, labEnd), 7.5);
  await rec.hold(0.6);
  await rec.waitSpeech();
  await rec.say("voices");
  await rec.scrollTo("#voices", 2.0, 130);
  await rec.pointer(true);
  await rec.click("#voices button[aria-label='Next review']");
  await rec.hold(1.4);
  await rec.click("#voices button[aria-label='Next review']", 0.4);
  await rec.hold(1.2);
  await rec.pointer(false);
  await rec.waitSpeech();
  await rec.say("questions");
  await rec.scrollTo("#questions", 1.8, -40);
  await rec.pointer(true);
  // The first answer is open already; open "Can IVF guarantee a pregnancy?" (the first one closes by itself).
  await rec.click("#questions button[aria-expanded] >> nth=3");
  await rec.hold(1.6);
  await rec.pointer(false);
  await rec.waitSpeech();
  // The heading first, then on down to the form and its button.
  await rec.say("begin");
  await rec.scrollTo("#begin", 1.8, -30);
  await rec.hold(0.4);
  await rec.scrollTo("#begin", 1.6, -240);
  await rec.hold(0.8);
  await rec.waitSpeech();

  // ---- treatments, through the mega menu
  const go = async (href, sec = 1) => {
    await rec.click(`header nav[aria-label='Main'] a[href='${href}']:visible`, sec);
    await rec.until((h) => location.pathname === h, 8, href);
    // Away from the menu, so its dropdown closes.
    await rec.moveTo(W * 0.5, H * 0.42, 0.5);
  };
  // The section name shows first and has gone before the menu opens over its place.
  rec.caption("03", "Treatments", 2.2, "top");
  await rec.hold(2.3);
  await rec.say("megamenu");
  await rec.pointer(true);
  await rec.moveToEl("header nav[aria-label='Main'] a[href='/treatments']:visible", 1.0);
  await rec.hold(1.4);
  await rec.waitSpeech(0.2);
  await rec.click("header a[href='/treatments/ivf']:visible", 0.9);
  await rec.until(() => location.pathname === "/treatments/ivf", 8);
  await rec.pointer(false);
  await rec.say("treatment-page");
  await rec.hold(1.6);
  await rec.scrollTo(900, 3.0);
  await rec.hold(0.8);
  await rec.scrollTo(2100, 3.2);
  await rec.hold(1.0);
  await rec.waitSpeech();

  // ---- doctors
  rec.caption("04", "Doctors", 3.4, "top");
  await rec.pointer(true);
  await go("/doctors");
  await rec.say("doctors");
  await rec.scrollTo("main a[href^='/doctors/']", 1.4, 420);
  await rec.hold(0.4);
  await rec.click("main a[href^='/doctors/']:visible", 0.9);
  await rec.until(() => /^\/doctors\/./.test(location.pathname), 8);
  await rec.pointer(false);
  await rec.hold(1.6);
  await rec.scrollTo(1100, 2.8);
  await rec.hold(1.0);
  await rec.waitSpeech();

  // ---- facilities
  rec.caption("05", "Facilities", 3.4, "top");
  await rec.pointer(true);
  await go("/facilities");
  await rec.pointer(false);
  await rec.say("facilities");
  await rec.hold(1.0);
  await rec.scrollTo(1370, 3.0);
  await rec.hold(0.8);
  await rec.scrollTo(2500, 2.8);
  await rec.hold(0.8);
  await rec.waitSpeech();

  // ---- patient stories
  rec.caption("06", "Patient stories", 3.4, "top");
  await rec.pointer(true);
  await go("/patient-stories");
  await rec.pointer(false);
  await rec.say("stories");
  await rec.scrollTo(700, 2.2);
  await rec.hold(1.0);
  await rec.waitSpeech();

  // ---- knowledge centre: the search and the topics while the second sentence speaks of them
  rec.caption("07", "Knowledge centre", 3.4, "top");
  await rec.pointer(true);
  await go("/knowledge-centre");
  await rec.say("knowledge");
  const search = "main input[type='search'], main input[placeholder]";
  const finder = await page.evaluate((sel) => document.querySelector(sel)?.getBoundingClientRect().top + scrollY, search);
  if (finder) await rec.scrollTo(Math.max(0, finder - 250), 1.6);
  await rec.atSentence(1);
  await rec.click(search, 0.7);
  await rec.type("ICSI", 7);
  await rec.hold(1.0);
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Backspace");
  await rec.hold(0.3);
  await rec.click("main [role='group'] button >> nth=3", 0.8);
  await rec.hold(1.4);
  await rec.waitSpeech(0.2);
  await rec.click("main a[href^='/knowledge-centre/']:visible", 1.0);
  await rec.until(() => /^\/knowledge-centre\/./.test(location.pathname), 8);
  await rec.pointer(false);
  await rec.say("article");
  await rec.scrollTo(80, 0.4);
  await rec.hold(0.8);
  // Down to the article's closing note, which the line ends on, and stay there.
  const note = await rec.yOfText("This page offers general education", 600);
  await rec.scrollTo(note ?? 1000, 3.2);
  await rec.hold(0.6);
  await rec.waitSpeech();

  // ---- contact: the conversational appointment request, sent for real (to a local receiver)
  rec.caption("08", "Appointment request", 3.4, "top");
  await rec.pointer(true);
  await go("/contact");
  await rec.say("booking");
  await rec.scrollTo("form", 2.0, 220);
  // Each field is clicked near its end, so the pointer is not over the words being typed.
  await rec.click("form input[name='name']", 0.8, 0.92);
  await rec.type("Ananya", 9);
  await rec.click("form input[name='phone']", 0.7, 0.92);
  await rec.type("00000 00000", 12); // undialable, like the site's own placeholder number
  await rec.click("form input[name='date']", 0.7);
  await page.locator("form input[name='date']").fill("2026-12-08");
  await rec.atSentence(1);
  await rec.click("form input[type='checkbox']", 0.8);
  await rec.hold(0.4);
  await rec.waitSpeech(0.1);
  await rec.click("form textarea[name='message']", 0.7);
  await rec.type("We would like to talk about our options.", 22);
  await rec.hold(0.3);
  await rec.say("booking-sent");
  await rec.click("form button[type='submit']", 0.8);
  await rec.until(() => /Request received/i.test(document.body.innerText), 10);
  await rec.pointer(false);
  // The thank-you is shorter than the form: up a little, so the next section's heading stays below the subtitles.
  await rec.scrollTo((await rec.scrollY()) - 120, 0.8);
  await rec.hold(1.2);
  await rec.waitSpeech();

  // ---- the footer and the launch checklist (review mode)
  rec.caption("09", "Launch checklist", 3.4, "top");
  // Room below the footer for this shot only, so its demo notice, which the line mentions, sits above the subtitles.
  await page.addStyleTag({ content: "footer{padding-bottom:96px}" });
  await rec.say("checklist");
  await rec.scrollTo(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight), 2.4);
  await rec.hold(0.6);
  const checklist = await page.locator("footer a[href='/review']:visible").count();
  if (checklist) {
    await rec.atSentence(1);
    await rec.pointer(true);
    await rec.click("footer a[href='/review']:visible", 0.9);
    await rec.until(() => location.pathname === "/review", 8);
    await rec.pointer(false);
    await rec.hold(0.8);
    await rec.scrollTo(900, 2.2);
    // To the medical and legal review rows as the line names them.
    await rec.atSentence(1, 0.62);
    const medical = await rec.yOfText("Treatments (medical copy)", 140);
    if (medical) await rec.scrollTo(medical, 2.2);
    await rec.hold(0.8);
  }
  await rec.waitSpeech(0.6);
  rec.saveCues();
  await rec.fadeTo(1, 0.7);
  await context.close();
  return rec.n;
}

async function partMobile(browser, base) {
  // The phone screen is recorded on its own, then set into a phone frame on a 1920×1080 stage.
  const phone = { width: 390, height: 844 };
  const { context, page, cdp } = await newPage(browser, { viewport: phone, dpr: 2, mobile: true });
  await load(page, `${base}/?capture=1`, () => Boolean(window.__life));
  await page.evaluate(() => window.__life.hold());
  for (const u of [0.3, 13, 24, 40, 50]) {
    await page.evaluate((u) => window.__life.renderAt(u), u);
    await sleep(250);
  }
  const id = await identity(page);
  const stagePath = path.join(WORK, "mobile-stage.png");
  {
    // The stage (text and background) in the site's own fonts, rendered once.
    const s = await newPage(browser);
    await load(s.page, `${base}/privacy`);
    await showOver(
      s.page,
      `<div style="position:fixed;inset:0;overflow:hidden;color:#fff;font-family:var(--font-sans);background:radial-gradient(ellipse 60% 80% at 66% 50%, #46247a 0%, #241339 55%, #120a20 100%)">
        ${RINGS(10, "#c7a8f0", 0.2).replace("left:50%", "left:66%")}
        <div style="position:absolute;left:150px;top:50%;transform:translateY(-50%);max-width:640px">
          <span style="display:inline-grid;place-items:center;min-width:32px;height:32px;padding:0 6px;border-radius:999px;background:#d9b36c;color:#170c27;font-size:13px;font-weight:700">10</span>
          <div style="margin-top:28px;font-family:var(--font-serif);font-weight:300;font-size:76px;line-height:1.02">Made for <em>phones,</em> too.</div>
          <div style="margin-top:26px;font-size:22px;line-height:1.6;color:#e2d8f0">The story recomposes for a tall screen: the subject moves up, the words sit below. Menus open as a full-screen drawer.</div>
          <div style="margin-top:34px;font-size:14px;letter-spacing:.14em;text-transform:uppercase;color:#c6bbd8">${id.short} · ${id.descriptor}</div>
        </div>
      </div>`,
    );
    await s.page.evaluate(() => document.fonts.ready);
    const r = await s.cdp.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(stagePath, Buffer.from(r.data, "base64"));
    await s.context.close();
  }
  const SCREEN_H = 900;
  const SCREEN_W = Math.round((SCREEN_H * phone.width) / phone.height);
  const sx = Math.round(W * 0.66 - SCREEN_W / 2);
  const sy = Math.round((H - SCREEN_H) / 2);
  const bezel = 16;
  const radius = 54;
  const frame = Buffer.from(`<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">
    <rect x="${sx - bezel}" y="${sy - bezel}" width="${SCREEN_W + bezel * 2}" height="${SCREEN_H + bezel * 2}" rx="${radius + bezel}" fill="#0b0614" stroke="#3b2a55" stroke-width="2"/>
  </svg>`);
  const stage = await sharp(stagePath).composite([{ input: frame }]).png().toBuffer();
  const mask = Buffer.from(`<svg width="${SCREEN_W}" height="${SCREEN_H}"><rect width="${SCREEN_W}" height="${SCREEN_H}" rx="${radius}" fill="#fff"/></svg>`);

  const dir = path.join(WORK, "mobile");
  const raw = path.join(WORK, "mobile-raw");
  const rec = new Recorder(page, cdp, raw);
  const units = [];
  for (let i = 0; i < Math.round(1.2 * FPS); i++) units.push(0);
  for (let u = 0, t = 0; u < 46; t += 1 / FPS) {
    u = Math.min(46, u + (1.0 + 3.2 * smooth(0, 1.5, t)) / FPS);
    units.push(u);
  }
  const geo = await page.evaluate(() => {
    const s = document.getElementById("life-unfolds");
    return { top: s.getBoundingClientRect().top + scrollY, h: s.offsetHeight, vh: innerHeight };
  });
  for (const u of units) {
    await rec.step({
      clock: false,
      before: () =>
        page.evaluate(({ u, y, dt }) => {
          window.scrollTo(0, y);
          window.__life.capture(u, dt);
        }, { u, y: geo.top + (u / 100) * (geo.h - geo.vh), dt: 1 / FPS }),
    });
  }
  await rec.hold(0.8, {
    before: () => page.evaluate((y) => window.scrollTo(0, y), geo.top + 0.46 * (geo.h - geo.vh)),
  });
  // The menu, as a full-screen drawer.
  await rec.click("header button[aria-label='Open menu']:visible", 0.6);
  await rec.hold(1.0);
  await rec.click("#mobile-drawer summary", 0.7);
  await rec.hold(2.5);
  await context.close();

  // Set each phone frame into the stage.
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const files = fs.readdirSync(raw).filter((f) => f.endsWith(".jpg")).sort();
  const fadeFrames = Math.round(0.6 * FPS);
  for (const [i, f] of files.entries()) {
    const screen = await sharp(path.join(raw, f)).resize(SCREEN_W, SCREEN_H).composite([{ input: mask, blend: "dest-in" }]).png().toBuffer();
    let img = sharp(stage).composite([{ input: screen, left: sx, top: sy }]);
    const k = Math.min(1, i / fadeFrames, (files.length - 1 - i) / fadeFrames);
    if (k < 1) {
      const buf = await img.png().toBuffer();
      const shade = Buffer.from(`<svg width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#120a20" fill-opacity="${(1 - easeInOut(Math.max(0, k))).toFixed(3)}"/></svg>`);
      img = sharp(buf).composite([{ input: shade }]);
    }
    await img.jpeg({ quality: 92 }).toFile(path.join(dir, f));
  }
  fs.rmSync(raw, { recursive: true, force: true });
  return files.length;
}

// --------------------------------------------------------------------------------------------- the score
async function recordScore(base, totalSec, introSec) {
  fs.rmSync(path.join(WORK, "score.webm"), { force: true });
  const browser = await launchBrowser({ args: ["--autoplay-policy=no-user-gesture-required"] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await context.addInitScript(AUDIO_TAP);
  const page = await context.newPage();
  await page.goto(`${base}/`, { waitUntil: "load" });
  await page.waitForFunction(() => Boolean(window.__life), null, { timeout: 120000 });
  await page.evaluate(() => window.__life.hold()); // no drawing: the CPU is for the sound
  await page.click(".life-sound-btn");
  await page.waitForFunction(() => Boolean(window.__tapStream), null, { timeout: 20000 });
  // Units for every 1/30 s of the video: still on the hero through the intro, then the story, then held near the end.
  const table = [...Array(Math.round(introSec * 30)).fill(0), ...storyUnits(30)];
  const total = Math.ceil((totalSec + 1.5) * 30);
  while (table.length < total) table.push(99.9);
  log(`recording the score in real time (${(table.length / 30).toFixed(0)} s)`);
  const b64 = await page.evaluate(async (table) => {
    const s = document.getElementById("life-unfolds");
    const top = s.getBoundingClientRect().top + scrollY;
    const span = s.offsetHeight - innerHeight;
    const rec = new MediaRecorder(window.__tapStream, { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 192000 });
    const chunks = [];
    rec.ondataavailable = (e) => chunks.push(e.data);
    rec.start(1000);
    const t0 = performance.now();
    await new Promise((done) => {
      const id = setInterval(() => {
        const i = Math.floor(((performance.now() - t0) / 1000) * 30);
        if (i >= table.length) {
          clearInterval(id);
          done();
          return;
        }
        window.scrollTo(0, top + (Math.min(table[i], 99.9) / 100) * span);
      }, 20);
    });
    rec.stop();
    await new Promise((r) => (rec.onstop = r));
    const buf = new Uint8Array(await new Blob(chunks).arrayBuffer());
    let out = "";
    for (let i = 0; i < buf.length; i += 0x8000) out += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return btoa(out);
  }, table);
  fs.writeFileSync(path.join(WORK, "score.webm"), Buffer.from(b64, "base64"));
  await browser.close();
}

// ---------------------------------------------------------------------------------------------- encoding
function frameCount(part) {
  const dir = path.join(WORK, part);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".jpg")).length : 0;
}

// ------------------------------------------------------------------------------- narration and subtitles
/** Every line of the narration on the video's timeline: from the cues of the parts timed around it, or from the
 *  lines' own start times in the story and phone parts. */
const warned = new Set();
const warnOnce = (msg) => warned.has(msg) || (warned.add(msg), log(msg));

function narrationTimeline() {
  if (!VOICE) return [];
  const lines = readJson(NARRATION_FILE).lines;
  const out = [];
  let offset = 0;
  for (const part of ALL_PARTS) {
    if (!frameCount(part)) continue;
    const cues = readJson(path.join(WORK, `${part}.cues.json`)) ?? lines.filter((l) => l.part === part && typeof l.at === "number").map((l) => ({ id: l.id, t: l.at }));
    for (const c of cues) {
      const v = VOICE.lines[c.id];
      if (!v) continue;
      if (c.hash && c.hash !== v.hash) warnOnce(`narration: "${c.id}" was changed after the ${part} part was recorded; record that part again so the picture fits it`);
      out.push({ ...v, id: c.id, part, start: offset + c.t });
    }
    offset += (frameCount(part) * PREVIEW) / FPS;
  }
  out.sort((a, b) => a.start - b.start);
  for (let i = 1; i < out.length; i++) {
    if (out[i].start < out[i - 1].start + out[i - 1].duration) warnOnce(`narration: "${out[i - 1].id}" runs into "${out[i].id}"`);
  }
  return out;
}

/** A sentence too long for two lines on screen is shown in two halves, split near the middle at a pause. */
function screenParts(text, max = 88) {
  if (text.length <= max) return [text];
  const mid = text.length / 2;
  let at = -1;
  for (const m of text.matchAll(/[,;:\u2013\u2014]\s/g)) if (at < 0 || Math.abs(m.index + 1 - mid) < Math.abs(at - mid)) at = m.index + 1;
  if (at < 0 || Math.abs(at - mid) > text.length * 0.3) at = text.lastIndexOf(" ", mid);
  return [text.slice(0, at).trim(), text.slice(at).trim()];
}

/** The subtitles: each sentence on screen while it is said, and a moment after unless the next one comes first. */
function subtitleCues() {
  const subs = [];
  for (const line of narrationTimeline()) {
    for (const seg of line.segments) {
      const parts = screenParts(seg.text);
      const chars = parts.reduce((s, p) => s + p.length, 0);
      let t = line.start + seg.start;
      for (const text of parts) {
        const d = ((seg.end - seg.start) * text.length) / chars;
        subs.push({ text, start: t, end: t + d, side: line.part === "mobile" ? "left" : line.part === "site" ? "low" : "centre" });
        t += d;
      }
    }
  }
  subs.sort((a, b) => a.start - b.start);
  subs.forEach((s, i) => (s.end = Math.min(s.end + 0.4, subs[i + 1]?.start ?? Infinity)));
  return subs;
}

const SUBTITLE_STYLE = 4; // part of each image's name: change it when the look below changes
const subtitleFile = (s) => path.join(WORK, "subtitles", `${createHash("sha1").update(`${SUBTITLE_STYLE}|${s.side}|${s.text}`).digest("hex").slice(0, 16)}.png`);

/** Break a subtitle into lines of at most `max` characters, so its box fits the words: where it can, at a pause
 *  (after a comma, colon, semicolon or dash) near the middle, otherwise at the space nearest the middle. */
function subtitleLines(text, max) {
  if (text.length <= max) return [text];
  const spaces = [...text.matchAll(/ /g)].map((m) => m.index);
  const pauses = spaces.filter((i) => /[,;:\u2013\u2014]$/.test(text.slice(0, i)));
  const parts = Math.ceil(text.length / max);
  const out = [];
  let from = 0;
  for (let k = 1; k < parts; k++) {
    const target = from + (text.length - from) / (parts - k + 1);
    const near = (list) => list.filter((i) => i > from).sort((a, b) => Math.abs(a - target) - Math.abs(b - target))[0];
    const pause = near(pauses);
    const at = pause !== undefined && Math.abs(pause - target) < max * 0.3 ? pause : near(spaces);
    if (at === undefined) break;
    out.push(text.slice(from, at));
    from = at + 1;
  }
  out.push(text.slice(from));
  return out;
}

/** Each subtitle as a transparent 1920×1080 image, set by the browser in the site's own font. */
async function renderSubtitles(base, subs) {
  fs.mkdirSync(path.join(WORK, "subtitles"), { recursive: true });
  const todo = [...new Map(subs.map((s) => [subtitleFile(s), s])).values()].filter((s) => !fs.existsSync(subtitleFile(s)));
  if (!todo.length) return;
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: W, height: H } });
    // Any page of the site, for its fonts. The subtitle is set in a layer of its own outside the page's body, which
    // is not displayed at all (the app may still render into the body after loading).
    await page.goto(`${base}/privacy`, { waitUntil: "networkidle", timeout: 120000 });
    await page.evaluate(() => {
      document.documentElement.style.setProperty("background", "transparent", "important");
      document.body.style.setProperty("display", "none", "important");
      const layer = document.createElement("div");
      layer.id = "__subtitle";
      layer.style.cssText = "position:fixed;inset:0;z-index:2147483647";
      document.documentElement.appendChild(layer);
    });
    for (const s of todo) {
      // centre: above the story's own controls; low: near the bottom of the site's pages, where it hides least;
      // left: beside the phone. Lines are broken here, so each box fits its words.
      const left = s.side === "left";
      const bottom = { centre: 104, low: 24, left: 120 }[s.side] ?? 104;
      const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
      const text = subtitleLines(s.text, left ? 36 : 58).map(esc).join("<br>");
      await page.evaluate((html) => {
        document.getElementById("__subtitle").innerHTML = html;
      }, `<div style="position:fixed;inset:0;display:flex;align-items:flex-end;justify-content:${left ? "flex-start" : "center"};padding:0 0 ${bottom}px ${left ? 150 : 0}px">
          <div style="padding:10px 24px 12px;border-radius:14px;background:#11081e;color:#fff;font-family:var(--font-sans);font-size:33px;font-weight:500;line-height:1.36;text-align:${left ? "left" : "center"};white-space:nowrap;box-shadow:0 18px 50px -22px rgba(0,0,0,.6)">${text}</div>
        </div>`);
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: subtitleFile(s), omitBackground: true });
    }
  } finally {
    await browser.close();
  }
  log(`subtitles: ${todo.length} set`);
}

/** The copyright mark's two looks, set in the site's own font. The encoder uses the first over dark pictures and the
 *  second over light ones, and blends them where the picture changes. */
const MARK_LOOKS = {
  light: "color:rgba(214,206,232,.9);-webkit-text-stroke:.8px rgba(18,8,32,.55);text-shadow:0 1px 3px rgba(18,8,32,.4)",
  dark: "color:rgba(74,45,145,.62);text-shadow:0 0 2px rgba(255,255,255,.5)",
};
const MARK_STYLE = 4; // part of the images' names: change it when the looks above or the setting below change
const markFile = (look) => path.join(WORK, "copyright", `${createHash("sha1").update(`${MARK_STYLE}|${look}|${COPYRIGHT}`).digest("hex").slice(0, 16)}.png`);
const markMissing = () => COPYRIGHT && Object.keys(MARK_LOOKS).some((look) => !fs.existsSync(markFile(look)));

/** The copyright mark in each look, set by the browser at four times its size, so that it can be placed to a quarter
 *  of a pixel as it drifts. */
async function renderMark(base) {
  if (!markMissing()) return;
  fs.mkdirSync(path.join(WORK, "copyright"), { recursive: true });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1900, height: 300 }, deviceScaleFactor: 4 });
    await page.goto(`${base}/privacy`, { waitUntil: "networkidle", timeout: 120000 });
    await page.evaluate(() => {
      document.documentElement.style.setProperty("background", "transparent", "important");
      document.body.style.setProperty("display", "none", "important");
      const layer = document.createElement("div");
      layer.id = "__marks";
      layer.style.cssText = "position:fixed;left:0;top:0;z-index:2147483647";
      document.documentElement.appendChild(layer);
    });
    for (const [look, css] of Object.entries(MARK_LOOKS)) {
      await page.evaluate((html) => (document.getElementById("__marks").innerHTML = html), `<div id="__mark" style="display:inline-block;padding:14px 16px;white-space:nowrap;line-height:1;font-family:var(--font-sans);font-weight:600;font-size:24px;letter-spacing:.02em;${css}">${escHtml(COPYRIGHT)}</div>`);
      await page.evaluate(() => document.fonts.ready);
      await page.locator("#__mark").screenshot({ path: markFile(look), omitBackground: true });
    }
  } finally {
    await browser.close();
  }
  log("copyright mark set");
}

/** The box around an image's solid part (alpha above `min`): { x0, y0, x1, y1 }, or null if there is none. */
async function solidBox(file, min = 128) {
  const { data, info } = await sharp(file).ensureAlpha().extractChannel(3).raw().toBuffer({ resolveWithObject: true });
  let x0 = info.width;
  let y0 = info.height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      if (data[y * info.width + x] <= min) continue;
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
    }
  }
  return x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 };
}

/** The mark at every quarter-pixel offset, so that it glides rather than steps: shifted by whole pixels at four times
 *  its size, then reduced. `image(i, j, a)` is the mark moved i/4 px right and j/4 px down, at opacity a; `words` is
 *  where its words are in the image. */
async function markVariants(file) {
  const { width, height } = await sharp(file).metadata();
  const w = Math.ceil(width / 4) + 1;
  const h = Math.ceil(height / 4) + 1;
  const clear = { r: 0, g: 0, b: 0, alpha: 0 };
  const images = [];
  for (let j = 0; j < 4; j++) {
    for (let i = 0; i < 4; i++) {
      const big = await sharp(file).extend({ left: i, top: j, right: w * 4 - width - i, bottom: h * 4 - height - j, background: clear }).png().toBuffer();
      images.push(await sharp(big).resize(w, h, { kernel: "lanczos3" }).ensureAlpha().raw().toBuffer());
    }
  }
  const image = (i, j, a = 1) => {
    const src = images[j * 4 + i];
    if (a >= 1) return src;
    const out = Buffer.from(src);
    for (let p = 3; p < out.length; p += 4) out[p] = Math.round(out[p] * a);
    return out;
  };
  const b = await solidBox(file, 60);
  const words = { x0: b.x0 / 4, y0: b.y0 / 4, x1: b.x1 / 4, y1: b.y1 / 4 };
  return { w, h, image, words };
}

/** Where the mark is (its image's top left corner) at time t of a video `dur` seconds long. It glides at an even,
 *  slow pace (about 28 px a second across and 20 up or down), turning gently, and its two crossings, of different
 *  lengths, take it through every part of the picture. It keeps below the site's header and above the controls along
 *  the bottom, so it never lingers on them. The course is counted back from the end, so it spends the end card along
 *  the top, clear of the card's words and its notice (as long as the end card lasts under about 20 seconds). The two lengths and starting points were chosen against
 *  this video's frames: of the courses that start clear of the title card's words, this one crosses about a third
 *  less text than a plain sweep, and passes under subtitles for only a few seconds. After large changes to the site or
 *  the narration, check where the mark falls. */
function markAt(t, dur, w, h) {
  const wave = (a) => Math.asin(0.99 * Math.sin(a)) / Math.asin(0.99); // back and forth at an even pace, eased turns
  const x0 = 6; // the words 22 px from the left edge ...
  const x1 = W - w - 6; // ... to 22 px from the right
  const y0 = 90; // the words from y ≈ 104, below the site's header ...
  const y1 = H - h - 82; // ... to y ≈ 985, above the bottom controls
  return {
    x: x0 + (x1 - x0) * (0.5 + 0.5 * wave((2 * Math.PI * (t - dur)) / 121 + 1.65)),
    y: y0 + (y1 - y0) * (0.5 + 0.5 * wave((2 * Math.PI * (t - dur)) / 83 + 5.35)),
  };
}

const srtTime = (t) => {
  const ms = Math.max(0, Math.round(t * 1000));
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};

/** Integrated loudness of a sound file, in LUFS (EBU R128). */
function loudness(file) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-af", "ebur128=framelog=quiet", "-f", "null", "-"], { encoding: "utf8" });
  const m = /I:\s+(-?[\d.]+) LUFS/.exec((r.stderr ?? "").split("Summary:").pop());
  return m ? Number(m[1]) : null;
}

/** The narration as one track, each line placed at its moment. */
function narrationTrack(lines, dur) {
  if (!lines.length) return null;
  const out = path.join(VOICE_DIR, "narration.wav");
  const args = ["-y", "-hide_banner", "-loglevel", "error"];
  for (const l of lines) args.push("-i", path.join(VOICE_DIR, l.file));
  const graph = [
    ...lines.map((l, i) => `[${i}:a]adelay=delays=${Math.round(l.start * 1000)}:all=1[v${i}]`),
    `${lines.map((_, i) => `[v${i}]`).join("")}amix=inputs=${lines.length}:normalize=0:dropout_transition=0,aresample=48000,aformat=channel_layouts=stereo,apad=whole_dur=${dur.toFixed(3)},atrim=0:${dur.toFixed(3)}[n]`,
  ];
  args.push("-filter_complex", graph.join(";"), "-map", "[n]", out);
  const r = spawnSync("ffmpeg", args, { stdio: "inherit" });
  if (r.status !== 0) throw new Error("ffmpeg could not build the narration track");
  return out;
}

async function encode() {
  const rate = FPS / PREVIEW;
  const frames = [];
  for (const part of ALL_PARTS) {
    const dir = path.join(WORK, part);
    if (fs.existsSync(dir)) frames.push(...fs.readdirSync(dir).filter((x) => x.endsWith(".jpg")).sort().map((f) => path.join(dir, f)));
  }
  const n = frames.length;
  if (!n) throw new Error(`No frames in ${WORK}`);
  const dur = n / rate;
  const subs = loadVoice() ? subtitleCues().filter((s) => fs.existsSync(subtitleFile(s))) : [];
  if (VOICE && !subs.length) log("subtitles: none set (they are set when the parts are recorded)");
  if (markMissing()) await withSite(renderMark);
  const looks = COPYRIGHT ? { light: await markVariants(markFile("light")), dark: await markVariants(markFile("dark")) } : null;
  const mark = looks?.light ?? null; // its size and where its words are (the two looks match)
  if (looks && (looks.dark.w !== mark.w || looks.dark.h !== mark.h)) throw new Error("The copyright mark's two looks differ in size");
  // The end card's notice and credit were set when the outro was recorded.
  const card = readJson(NOTICE_FILE) ?? {};
  if (frameCount("outro") && ((card.text ?? "") !== COPYRIGHT || (card.creator ?? "") !== CREATOR)) {
    const was = `${card.text ? `the notice "${card.text}"` : "no notice"} and ${card.creator ? `the credit "${card.creator}"` : "no credit"}`;
    const flags = `${COPYRIGHT ? `--copyright "${COPYRIGHT}"` : "--no-copyright"} ${CREATOR ? `--creator "${CREATOR}"` : "--no-creator"}`;
    warnOnce(`end card: it was recorded with ${was}; record the outro again (--parts outro ${flags}) so that it matches`);
  }
  // Where each subtitle's box is, so that the mark can slip out of sight before a box covers it, rather than be cut
  // into pieces by it.
  const boxes = new Map();
  for (const s of subs) if (!boxes.has(subtitleFile(s))) boxes.set(subtitleFile(s), await solidBox(subtitleFile(s)));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  // Written beside the video and moved over it only once it is complete, so a failed run leaves the old one.
  const partial = OUT.replace(/(\.\w+)?$/, ".part$1");

  // Sound: the narration in front, the score beneath it, ducked while the voice speaks.
  const score = !flag("no-audio") && fs.existsSync(path.join(WORK, "score.webm")) ? path.join(WORK, "score.webm") : null;
  const lines = narrationTimeline();
  const voice = narrationTrack(lines, dur);
  // The picture comes in on a pipe, frame by frame, as plain RGB.
  const args = ["-y", "-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${W}x${H}`, "-framerate", String(rate), "-i", "pipe:0"];
  const fadeScore = `atrim=0:${dur.toFixed(3)},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=1.2,afade=t=out:st=${Math.max(0, dur - 3).toFixed(3)}:d=3`;
  let graph = null;
  if (score && voice) {
    const gs = -22 - (loudness(score) ?? -22);
    const gv = -16 - (loudness(voice) ?? -16);
    args.push("-i", score, "-i", voice);
    graph = `[1:a]${fadeScore},volume=${gs.toFixed(1)}dB[sc];[2:a]volume=${gv.toFixed(1)}dB,asplit=2[vo][key];[sc][key]sidechaincompress=threshold=0.02:ratio=4:attack=30:release=700[duck];[duck][vo]amix=inputs=2:normalize=0:duration=first,alimiter=limit=0.84:level=disabled,aresample=48000[a]`;
  } else if (voice) {
    args.push("-i", voice);
    graph = `[1:a]volume=${(-16 - (loudness(voice) ?? -16)).toFixed(1)}dB,alimiter=limit=0.84:level=disabled,aresample=48000[a]`;
  } else if (score) {
    args.push("-i", score);
    graph = `[1:a]${fadeScore},loudnorm=I=-19:TP=-2:LRA=11,aresample=48000[a]`;
  }
  if (graph) args.push("-filter_complex", graph, "-map", "0:v", "-map", "[a]", "-c:a", "aac", "-b:a", "128k");
  // The RGB frames become BT.709 video, which is what players expect of HD, so the colours stay the site's. A light
  // temporal denoise then takes out the story's film grain, which would otherwise cost most of the bitrate. Only over
  // the story: on the pages it leaves faint trails behind scrolling text.
  const before = ALL_PARTS.slice(0, ALL_PARTS.indexOf("story")).reduce((t, p) => t + (frameCount(p) * PREVIEW) / FPS, 0);
  const story = (frameCount("story") * PREVIEW) / FPS;
  const denoise = story ? `,hqdn3d=1.5:1.5:6:6:enable='between(t,${before.toFixed(3)},${(before + story).toFixed(3)})'` : "";
  args.push("-vf", `scale=out_color_matrix=bt709:out_range=tv,format=yuv420p${denoise}`);
  args.push("-c:v", "libx264", "-preset", "slow", "-crf", String(CRF), "-pix_fmt", "yuv420p", "-profile:v", "high");
  args.push("-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv");
  args.push("-r", String(FPS), "-movflags", "+faststart", "-t", dur.toFixed(3), partial);
  log(`encoding ${n} frames (${dur.toFixed(1)} s)${lines.length ? `, ${lines.length} lines of narration` : ""}${mark ? `, with the mark "${COPYRIGHT}"` : ""}`);

  // What lies beneath the mark in each frame (around its words, and 10 px beyond): how light it is, which sets its look
  // (pale on dark pictures, violet on light ones), and how much text, as sharp steps in brightness: over text the mark
  // lightens its touch, so the page stays readable. Both are eased over 0.8 s, so the mark changes gently.
  const under = { light: new Float32Array(n), text: new Float32Array(n) };
  if (mark) {
    let next = 0;
    const measure = async () => {
      for (let i = next++; i < n; i = next++) {
        const p = markAt(i / rate, dur, mark.w, mark.h);
        const left = Math.max(0, Math.floor(p.x + mark.words.x0 - 10));
        const top = Math.max(0, Math.floor(p.y + mark.words.y0 - 10));
        const width = Math.min(W - left, Math.ceil(mark.words.x1 - mark.words.x0 + 20));
        const height = Math.min(H - top, Math.ceil(mark.words.y1 - mark.words.y0 + 20));
        const { data } = await sharp(frames[i]).extract({ left, top, width, height }).greyscale().raw().toBuffer({ resolveWithObject: true });
        let sum = 0;
        let steps = 0;
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const v = data[y * width + x];
            sum += v;
            if (x && Math.abs(v - data[y * width + x - 1]) > 48) steps++;
          }
        }
        under.light[i] = sum / (width * height);
        under.text[i] = steps / (width * height);
      }
    };
    await Promise.all(Array.from({ length: 4 }, measure));
    for (const key of ["light", "text"]) {
      const v = under[key];
      const r = Math.max(1, Math.round(0.4 * rate));
      const sums = new Float64Array(n + 1);
      for (let i = 0; i < n; i++) sums[i + 1] = sums[i] + v[i];
      under[key] = v.map((_, i) => (sums[Math.min(n, i + r + 1)] - sums[Math.max(0, i - r)]) / (Math.min(n, i + r + 1) - Math.max(0, i - r)));
    }
  }

  // Each frame with the copyright mark on it and, over the mark, its subtitle if it has one. The mark fades in with
  // the first second and out with the last. Where its course takes it under a subtitle, it fades out in the half
  // second before the box appears (or when it comes within 24 px of one) and back in after; the fading is eased, so it
  // never blinks, and short pauses between subtitles count as covered. Frames are made in order, so `shown` carries.
  let k = 0;
  let shown = 1;
  const frame = (i) => {
    const t = i / rate;
    while (k < subs.length && subs[k].end <= t) k++;
    const sub = subs[k] && subs[k].start <= t ? subs[k] : null;
    const layers = [];
    const p = mark ? markAt(t, dur, mark.w, mark.h) : null;
    if (mark) {
      const words = { x0: p.x + mark.words.x0, y0: p.y + mark.words.y0, x1: p.x + mark.words.x1, y1: p.y + mark.words.y1 };
      let hide = 0;
      for (let j = Math.max(0, k - 1); j < Math.min(subs.length, k + 3); j++) {
        const s = subs[j];
        const b = boxes.get(subtitleFile(s));
        if (!b) continue;
        const end = subs[j + 1] && subs[j + 1].start - s.end < 0.6 ? subs[j + 1].start : s.end;
        const time = Math.max(0, 1 - Math.max(s.start - t, t - end, 0) / 0.5);
        if (!time) continue;
        const gap = Math.hypot(Math.max(b.x0 - words.x1, words.x0 - b.x1, 0), Math.max(b.y0 - words.y1, words.y0 - b.y1, 0));
        hide = Math.max(hide, time * (1 - Math.min(1, gap / 24)));
      }
      shown += Math.max(-1 / (0.3 * rate), Math.min(1 / (0.6 * rate), 1 - hide - shown));
    }
    const a = mark ? Math.min(smooth(0, 1, t), 1 - smooth(dur - 1, dur, t)) * shown * (1 - 0.65 * smooth(0.008, 0.035, under.text[i])) : 0;
    if (a > 0.004) {
      let x = Math.floor(p.x);
      let y = Math.floor(p.y);
      let fx = Math.round((p.x - x) * 4);
      let fy = Math.round((p.y - y) * 4);
      if (fx === 4) (x += 1), (fx = 0);
      if (fy === 4) (y += 1), (fy = 0);
      const dark = smooth(140, 200, under.light[i]); // how much of the violet look, over a light picture
      for (const [look, share] of [["light", 1 - dark], ["dark", dark]]) {
        if (a * share > 0.004) layers.push({ input: looks[look].image(fx, fy, a * share), raw: { width: mark.w, height: mark.h, channels: 4 }, left: x, top: y });
      }
    }
    if (sub) layers.push({ input: subtitleFile(sub) });
    const img = sharp(frames[i]);
    return (layers.length ? img.composite(layers) : img).removeAlpha().raw().toBuffer();
  };
  const ff = spawn("ffmpeg", args, { stdio: ["pipe", "inherit", "inherit"] });
  const finished = new Promise((resolve, reject) => {
    ff.on("error", reject);
    ff.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("ffmpeg failed"))));
  });
  finished.catch(() => {}); // awaited below; this only keeps an early failure from being reported twice
  ff.stdin.on("error", () => {}); // if ffmpeg stops early, its exit code says why
  // A few frames are made ahead while ffmpeg encodes the last ones.
  const AHEAD = 4;
  const ahead = [];
  const queue = (i) => {
    const p = frame(i);
    p.catch(() => {});
    ahead.push(p);
  };
  try {
    for (let i = 0; i < Math.min(AHEAD, n); i++) queue(i);
    for (let i = 0; i < n; i++) {
      const buf = await ahead.shift();
      if (i + AHEAD < n) queue(i + AHEAD);
      if (buf.length !== W * H * 3) throw new Error(`${frames[i]} is not ${W}×${H}`);
      if (!ff.stdin.write(buf)) await Promise.race([new Promise((r) => ff.stdin.once("drain", r)), finished]);
      if (ff.exitCode !== null || ff.signalCode !== null) throw new Error(`ffmpeg stopped at frame ${i + 1} of ${n}`);
      if ((i + 1) % 1800 === 0) log(`encoding: ${i + 1} of ${n} frames`);
    }
    ff.stdin.end();
    await finished;
  } catch (e) {
    ff.kill();
    await finished.catch(() => {});
    fs.rmSync(partial, { force: true });
    throw e;
  }
  fs.renameSync(partial, OUT);
  log(`wrote ${path.relative(root, OUT)} (${(fs.statSync(OUT).size / 1e6).toFixed(1)} MB)`);
  // The subtitles as a file too (for players and video sites that show their own).
  if (subs.length) {
    const srt = OUT.replace(/\.mp4$/i, "") + ".srt";
    fs.writeFileSync(srt, subtitleCues().map((s, i) => `${i + 1}\n${srtTime(s.start)} --> ${srtTime(s.end)}\n${s.text}\n`).join("\n"));
    log(`wrote ${path.relative(root, srt)}`);
  }
}

// --------------------------------------------------------------------------------- server and receiver
async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** Accepts appointment requests from the site so the form can show its success state; nothing is sent anywhere. */
async function startReceiver() {
  const port = await freePort();
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${port}/appointments` };
}

async function startSite(webhook) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, "node_modules/next/dist/bin/next"), "start", "-p", String(port)], {
    cwd: root,
    env: { ...process.env, APPOINTMENT_WEBHOOK_URL: webhook, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(base);
      if (r.ok) return { child, base };
    } catch {}
    await sleep(500);
  }
  child.kill();
  throw new Error("The site did not start. Run `npm run build` first.");
}

/** Run `fn(base)` against the site: the one given with --base, or a production server started for it. */
async function withSite(fn) {
  const given = opt("base", "");
  if (given) return fn(given);
  const receiver = await startReceiver();
  const site = await startSite(receiver.url);
  try {
    return await fn(site.base);
  } finally {
    site.child.kill();
    receiver.server.close();
  }
}

// ------------------------------------------------------------------------------------------------- main

const GROUPS = [["intro", "story"], ["site", "outro"], ["mobile"]];
const RUNNERS = { intro: (b, base) => partCard(b, base, "intro"), outro: (b, base) => partCard(b, base, "outro"), story: partStory, site: partSite, mobile: partMobile };

async function recordParts(base, parts) {
  const browser = await launchBrowser({ args: ["--hide-scrollbars", "--autoplay-policy=no-user-gesture-required"] });
  try {
    for (const p of parts) {
      const t0 = Date.now();
      log(`recording ${p}`);
      const n = await RUNNERS[p](browser, base);
      log(`${p}: ${n} frames in ${((Date.now() - t0) / 60000).toFixed(1)} min`);
    }
  } finally {
    await browser.close();
  }
}

async function main() {
  fs.mkdirSync(WORK, { recursive: true });
  // The narration is spoken first: the scenes recorded here are timed around it.
  if (VOICED && !flag("child") && !flag("encode-only")) speak();
  else loadVoice();
  if (flag("encode-only")) return encode();

  let base = opt("base", "");
  let site;
  let receiver;
  if (!base) {
    receiver = await startReceiver();
    site = await startSite(receiver.url);
    base = site.base;
    log(`site running at ${base}`);
  }
  try {
    if (!flag("audio-only")) {
      const wanted = PARTS.filter((p) => ALL_PARTS.includes(p));
      if (flag("child") || JOBS <= 1) await recordParts(base, wanted);
      else {
        // Parallel browser processes, one per group of parts. If one fails, the others are stopped.
        const groups = GROUPS.map((g) => g.filter((p) => wanted.includes(p))).filter((g) => g.length);
        const queue = [...groups];
        const children = new Set();
        const stopAll = () => children.forEach((c) => c.kill());
        process.once("exit", stopAll);
        const run = async () => {
          for (let g = queue.shift(); g; g = queue.shift()) {
            await new Promise((resolve, reject) => {
              const c = spawn(process.execPath, [import.meta.filename, "--child", "--base", base, "--parts", g.join(","), "--work", WORK, "--fps", String(FPS), "--preview", String(PREVIEW), ...(VOICED ? [] : ["--no-voice"]), ...(COPYRIGHT ? ["--copyright", COPYRIGHT] : ["--no-copyright"]), ...(CREATOR ? ["--creator", CREATOR] : ["--no-creator"])], { stdio: "inherit" });
              children.add(c);
              c.on("exit", (code) => {
                children.delete(c);
                if (code === 0) resolve();
                else reject(new Error(`${g.join(",")} failed (${code})`));
              });
            });
          }
        };
        try {
          await Promise.all(Array.from({ length: Math.min(JOBS, groups.length) }, run));
        } catch (e) {
          queue.length = 0;
          stopAll();
          throw e;
        }
      }
    }
    if (flag("child")) return;
    if (!flag("no-audio")) {
      const total = (ALL_PARTS.reduce((s, p) => s + frameCount(p), 0) * PREVIEW) / FPS;
      const intro = (frameCount("intro") * PREVIEW) / FPS;
      // A few seconds to spare: the encoder trims the score to the video's exact length.
      await recordScore(base, (total || 240) + 10, intro);
    }
    if (VOICE) await renderSubtitles(base, subtitleCues());
    await renderMark(base);
    if (flag("no-encode")) return;
    await encode();
  } finally {
    site?.child.kill();
    receiver?.server.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
