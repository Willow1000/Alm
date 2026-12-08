"""Local speech-to-text worker for Cluely.

Speaks a tiny protocol over stdin/stdout so no network port is opened:
  request : one JSON line {"id": n, "bytes": N, "language": "en" | null},
            followed by N bytes of 16 kHz mono signed 16-bit PCM
  reply   : one JSON line {"id": n, "text": "...", "ms": n, "fast": bool}
            or {"id": n, "error": "..."}
A {"ready": true} line is sent once the model has loaded.
"""
import json
import os
import sys
import time
import zlib

import numpy as np
from faster_whisper import WhisperModel
from faster_whisper.vad import collect_chunks, get_speech_timestamps

out = sys.stdout
stdin = sys.stdin.buffer

SAMPLE_RATE = 16000
# Whisper's encoder is built for 30 s windows (3000 feature frames, 100 a
# second) and faster-whisper always pads to that, so a 3 s utterance cost as
# much as a 30 s one: about 0.7 s of encoding on `base`. Encoding a window cut
# to the speech gives the same text 3-5x faster. Windows under 10 s made the
# larger models repeat themselves, so that is the floor.
FULL_FRAMES = 3000
MIN_FRAMES = 1000
STEP_FRAMES = 500
# Frames of silence kept after the speech so the last word is not clipped.
TAIL_FRAMES = 150


def send(message):
    out.write(json.dumps(message) + "\n")
    out.flush()


def looks_broken(text):
    """A decoder caught in a loop repeats itself; such text compresses very well."""
    if not text:
        return False
    data = text.encode("utf-8")
    return len(data) > 40 and len(data) / len(zlib.compress(data)) > 2.4


class Transcriber:
    def __init__(self, size):
        # More threads than this made it slower in testing, and it leaves the
        # rest of the machine responsive during a call.
        threads = max(1, min(4, (os.cpu_count() or 4) // 2))
        self.model = WhisperModel(size, device="cpu", compute_type="int8", cpu_threads=threads)
        tok = self.model.hf_tokenizer
        self.tokens = {t: tok.token_to_id(t) for t in [
            "<|startoftranscript|>", "<|transcribe|>", "<|notimestamps|>", "<|endoftext|>"
        ]}
        self.multilingual = self.model.model.is_multilingual

    def prompt(self, language):
        ids = [self.tokens["<|startoftranscript|>"]]
        if self.multilingual:
            ids += [self.model.hf_tokenizer.token_to_id(f"<|{language}|>"), self.tokens["<|transcribe|>"]]
        return ids + [self.tokens["<|notimestamps|>"]]

    def fast(self, audio, language):
        """One greedy pass over a window cut to the speech. None when it can't be used."""
        import ctranslate2

        if language and self.multilingual and \
                self.model.hf_tokenizer.token_to_id(f"<|{language}|>") is None:
            language = None  # not a language Whisper knows: detect it instead
        features = self.model.feature_extractor(audio)
        real = features.shape[-1]
        frames = -(-(real + TAIL_FRAMES) // STEP_FRAMES) * STEP_FRAMES
        frames = max(MIN_FRAMES, frames)
        if frames >= FULL_FRAMES:
            return None
        window = np.zeros((1, features.shape[0], frames), dtype=np.float32)
        window[0, :, :min(real, frames)] = features[:, :frames]
        # Encoded once, for detecting the language and for the transcription.
        encoded = self.model.model.encode(ctranslate2.StorageView.from_array(window))
        if self.multilingual and not language:
            language = self.model.model.detect_language(encoded)[0][0][0][2:-2]

        result = self.model.model.generate(
            encoded,
            [self.prompt(language)],
            beam_size=1,
            return_scores=True,
            return_no_speech_prob=True,
            max_length=224,
        )[0]
        end = self.tokens["<|endoftext|>"]
        ids = [i for i in result.sequences_ids[0] if i < end]
        text = self.model.hf_tokenizer.decode(ids).strip()
        # Whisper invents stock phrases on noise; those score as probably-not-speech.
        if result.no_speech_prob >= 0.6 or result.scores[0] <= -1.0:
            return ""
        if looks_broken(text):
            return None
        return text

    def standard(self, audio, language):
        segments, _ = self.model.transcribe(
            audio,
            language=language,
            beam_size=1,
            vad_filter=False,  # already trimmed to speech
            without_timestamps=True,
            condition_on_previous_text=False,
        )
        return " ".join(
            s.text.strip()
            for s in segments
            if s.no_speech_prob < 0.6 and s.avg_logprob > -1.0
        ).strip()

    def __call__(self, pcm, language):
        audio = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768
        # Keep only the speech, as faster-whisper's own VAD filter would; noise
        # with no speech in it is where Whisper makes things up.
        spans = get_speech_timestamps(audio)
        if not spans:
            return "", False
        audio = np.concatenate(collect_chunks(audio, spans)[0])
        text = self.fast(audio, language)
        if text is not None:
            return text, True
        return self.standard(audio, language), False


def main():
    size = sys.argv[1] if len(sys.argv) > 1 else "small"
    try:
        transcribe = Transcriber(size)
        # The first pass through the model is slow; take it now, not on the
        # first thing said in the call.
        transcribe.fast(np.random.default_rng(0).normal(0, 0.01, SAMPLE_RATE * 2).astype(np.float32), "en")
    except Exception as err:  # model missing and no network, bad name, ...
        send({"ready": False, "error": str(err)})
        return
    send({"ready": True, "model": size})

    while True:
        line = stdin.readline()
        if not line:
            return
        request = json.loads(line)
        pcm = stdin.read(request["bytes"])
        began = time.time()
        try:
            text, fast = transcribe(pcm, request.get("language"))
            send({"id": request["id"], "text": text, "fast": fast,
                  "ms": round((time.time() - began) * 1000)})
        except Exception as err:
            send({"id": request["id"], "error": str(err)})


if __name__ == "__main__":
    main()
