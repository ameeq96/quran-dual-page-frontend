import express from 'express';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export function validCommandWave(audio: Buffer) {
  return audio.length >= 9644 && audio.length <= 384044 &&
    audio.toString('ascii', 0, 4) === 'RIFF' && audio.toString('ascii', 8, 12) === 'WAVE' &&
    audio.toString('ascii', 12, 16) === 'fmt ' && audio.readUInt32LE(16) === 16 &&
    audio.readUInt16LE(20) === 1 && audio.readUInt16LE(22) === 1 &&
    audio.readUInt32LE(24) === 16000 && audio.readUInt32LE(28) === 32000 &&
    audio.readUInt16LE(32) === 2 && audio.readUInt16LE(34) === 16 &&
    audio.toString('ascii', 36, 40) === 'data' && audio.readUInt32LE(40) === audio.length - 44 &&
    audio.readUInt32LE(4) === audio.length - 8 && audio.length % 2 === 0;
}

export class VoiceTranscriptionService {
  private worker?: ChildProcessWithoutNullStreams;
  private ready = false;
  private serial = 0;
  private pending?: { id: number; resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
  constructor(private readonly python = process.env.READER_VOICE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
    private readonly script = fileURLToPath(new URL('../../server/voice/transcribe_worker.py', import.meta.url))) {}
  start() {
    if (this.worker) return;
    const worker = spawn(this.python, [this.script], { windowsHide: true, stdio: 'pipe' });
    this.worker = worker;
    // Never log stderr: command audio/transcripts are not diagnostic logs.
    worker.stderr.resume();
    const lines = createInterface({ input: worker.stdout });
    lines.on('line', line => {
      if (line.length > 8192) return;
      try {
        const value = JSON.parse(line);
        if (value.ready === true) { this.ready = true; return; }
        const pending = this.pending;
        if (!pending || value.id !== pending.id) return;
        clearTimeout(pending.timer); this.pending = undefined;
        if (typeof value.text !== 'string' || value.text.length > 400 ||
            ![null, 'en', 'ur', 'ar'].includes(value.language)) pending.reject(new Error('Transcription unavailable'));
        else pending.resolve({ text: value.text, language: value.language });
      } catch { /* Ignore invalid worker output. */ }
    });
    const ended = () => { if (this.worker !== worker) return; this.close(); };
    worker.on('error', ended); worker.on('exit', ended);
  }
  transcribe(audio: Buffer): Promise<unknown> {
    if (!validCommandWave(audio)) return Promise.reject(new Error('Invalid command audio'));
    if (!this.ready || !this.worker || this.pending) return Promise.reject(new Error('Speech service is warming up or busy'));
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.close(); }, 20000);
      this.pending = { id, resolve, reject, timer };
      this.worker!.stdin.write(JSON.stringify({ id, audio: audio.toString('base64') }) + '\n');
    });
  }
  close() {
    const worker = this.worker; this.worker = undefined; this.ready = false;
    if (this.pending) { clearTimeout(this.pending.timer); this.pending.reject(new Error('Speech service unavailable')); this.pending = undefined; }
    worker?.kill();
  }
}

export function createVoiceTranscriptionRouter(service = new VoiceTranscriptionService()) {
  service.start();
  const router = express.Router();
  const windows = new Map<string, { until: number; count: number }>();
  router.post('/', (req, res, next) => {
    const now = Date.now();
    for (const [key, value] of windows) if (value.until <= now) windows.delete(key);
    const key = req.ip || 'unknown';
    const window = windows.get(key) || { until: now + 60000, count: 0 };
    if (window.count >= 30 || windows.size >= 2000) { res.status(429).json({ error: 'Please wait before another command.' }); return; }
    window.count++; windows.set(key, window); next();
  }, express.raw({ type: 'audio/wav', limit: '376kb' }), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!Buffer.isBuffer(req.body) || !validCommandWave(req.body)) { res.status(400).json({ error: 'Use a short mono command recording.' }); return; }
    service.start();
    try { res.json(await service.transcribe(req.body)); }
    catch { res.status(503).json({ error: 'Speech service is warming up or unavailable. Try again.' }); }
  });
  return router;
}
