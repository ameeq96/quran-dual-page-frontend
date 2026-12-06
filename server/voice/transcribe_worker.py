"""Warm, loopback/stdio-only command transcriber. Audio is never written to disk."""
import base64
import io
import json
import os
import sys
import wave

import numpy as np
from faster_whisper import WhisperModel

COMMAND_CONTEXT = ("Voice commands in English, Urdu, Arabic. Open, close, play, stop, settings, next page, previous page. "
                   "کھولو، کھول دو، بند کرو، چلا دو، روک دو، واپس، ترتیبات، اگلا صفحہ، پچھلا صفحہ، سورہ، سیپارہ، قاری۔ "
                   "افتح، اغلق، شغل، أوقف، ارجع، الإعدادات، الصفحة التالية، الصفحة السابقة. "
                   "Listen, recitation, English, Urdu, Arabic. تلاوت، سناؤ، اردو، عربی، انگریزی۔ الاستماع، العربية، الأردية، الإنجليزية. "
                   "اردو میں کرو۔ عربی میں کرو۔ انگریزی میں کرو۔ تلاوت سناؤ۔ Switch to Urdu. Switch to Arabic. تحدث بالعربية.")

sys.stdout.reconfigure(encoding="utf-8")
sys.stdin.reconfigure(encoding="utf-8")
model = WhisperModel(os.environ.get("READER_VOICE_MODEL", "base"), device="cpu",
                     compute_type="int8", cpu_threads=4, num_workers=1,
                     download_root=os.environ.get("READER_VOICE_MODEL_CACHE"))
arabic_model = None
print(json.dumps({"ready": True}), flush=True)
for line in sys.stdin:
    request = {}
    try:
        request = json.loads(line)
        raw = base64.b64decode(request["audio"], validate=True)
        if len(raw) > 384044:
            raise ValueError("Audio too large")
        with wave.open(io.BytesIO(raw), "rb") as source:
            if source.getnchannels() != 1 or source.getsampwidth() != 2 or source.getframerate() != 16000:
                raise ValueError("Expected 16kHz mono PCM")
            audio = np.frombuffer(source.readframes(192001), dtype=np.int16).astype(np.float32) / 32768
        if not 4800 <= len(audio) <= 192000:
            raise ValueError("Invalid duration")
        text, language = "", None
        if float(np.sqrt(np.mean(audio * audio))) >= 0.008:
            segments, info = model.transcribe(audio, beam_size=1,
                condition_on_previous_text=False, vad_filter=False,
                no_speech_threshold=0.5, temperature=0, initial_prompt=COMMAND_CONTEXT)
            language = info.language
            if language not in ("en", "ur", "ar", "hi", "mr"):
                supported = next(((lang, probability) for lang, probability in info.all_language_probs
                                  if lang in ("en", "ur", "ar")), (None, 0))
                if supported[1] >= 0.1:
                    language = supported[0]
                    segments, _ = model.transcribe(audio, language=language, beam_size=1,
                        condition_on_previous_text=False, vad_filter=False, no_speech_threshold=0.5,
                        temperature=0, initial_prompt=COMMAND_CONTEXT)
                else:
                    retry, _ = model.transcribe(audio, language="ur", beam_size=1,
                        condition_on_previous_text=False, vad_filter=False, no_speech_threshold=0.5,
                        temperature=0, initial_prompt=COMMAND_CONTEXT + " ترتیبات کھول دو۔ اگلا صفحہ۔ پچھلا صفحہ۔")
                    retry = list(retry)
                    if retry and all(segment.avg_logprob > -0.5 and segment.no_speech_prob < 0.5
                                     for segment in retry) and any(
                            "\u0600" <= letter <= "\u06ff"
                            for segment in retry for letter in segment.text):
                        segments, language = retry, "ur"
            if language == "ar" and info.language == "ar" and info.language_probability < 0.8:
                retry, _ = model.transcribe(audio, language="ur", beam_size=1,
                    condition_on_previous_text=False, vad_filter=False, no_speech_threshold=0.5,
                    temperature=0, initial_prompt=COMMAND_CONTEXT + " ترتیبات کھول دو۔ اگلا صفحہ۔ پچھلا صفحہ۔")
                retry = list(retry)
                if retry and all(segment.avg_logprob > -0.5 and segment.no_speech_prob < 0.5
                                 for segment in retry) and any(
                        letter in "".join(segment.text for segment in retry)
                        for letter in "پچژٹڈڑںھہگے"):
                    segments, language = retry, "ur"
            if language in ("hi", "mr"):
                segments, _ = model.transcribe(audio, language="ur", beam_size=1,
                    condition_on_previous_text=False, vad_filter=False, no_speech_threshold=0.5,
                    temperature=0, initial_prompt=COMMAND_CONTEXT + " ترتیبات کھول دو۔ اگلا صفحہ۔ پچھلا صفحہ۔")
                language = "ur"
            segments = [] if language == "ar" and info.language_probability >= 0.8 else list(segments)
            if language == "en" and any(segment.compression_ratio > 2.4 for segment in segments):
                retry, _ = model.transcribe(audio, language="en", beam_size=1,
                    condition_on_previous_text=False, vad_filter=False, no_speech_threshold=0.5,
                    temperature=0, initial_prompt="English voice commands. Listen, play, stop, open settings, next page, go back.")
                segments = list(retry)
            if language == "ar" and (info.language_probability >= 0.8 or
                    not any(letter in "".join(segment.text for segment in segments)
                            for letter in "پچژٹڈڑںھہگے")):
                if arabic_model is None:
                    arabic_model = WhisperModel("small", device="cpu", compute_type="int8",
                        cpu_threads=4, num_workers=1, local_files_only=True,
                        download_root=os.environ.get("READER_VOICE_MODEL_CACHE"))
                segments, _ = arabic_model.transcribe(audio, language="ar", beam_size=1,
                    condition_on_previous_text=False, vad_filter=False, no_speech_threshold=0.5,
                    temperature=0, initial_prompt="أوامر صوتية: افتح الإعدادات، ارجع، الصفحة التالية، تحدث بالعربية، الاستماع، شغل، أوقف.")
            if language not in ("en", "ur", "ar"):
                segments = []
                language = None
            text = " ".join(segment.text.strip() for segment in segments
                            if segment.no_speech_prob < 0.5 and segment.avg_logprob > -1
                            and segment.compression_ratio <= 2.4).strip()[:400]
        print(json.dumps({"id": request["id"], "text": text, "language": language}, ensure_ascii=False), flush=True)
    except Exception:
        print(json.dumps({"id": request.get("id") if isinstance(request, dict) else None,
                          "error": "Invalid or unreadable command audio"}), flush=True)
